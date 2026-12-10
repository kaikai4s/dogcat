const { uploadImage } = require('../../../../utils/image-upload')
const { sessionChatMethods } = require('../../utils/sessionChat')
const { callFunction, showError, requirePrivacyAuthorize, requestSubscribeTemplates, loadSystemSettings, showLoading, hideLoading } = require('../../../../utils/cloud')
const trackingManager = require('../../../../utils/serviceTrackingManager')
const { flushServiceOfflineTasks } = require('../../../../utils/serviceOfflineSync')
const { createPageNav, navMethods } = require('../../../../utils/nav')
const { createClientRequestId, enqueueOfflineTask, getOfflineTaskCount, retryOfflineTasks } = require('../../../../utils/offlineQueue')
const { applyTheme, getThemeState } = require('../../../../utils/theme')
const { formatDateTime, parseBeijingDate, buildOrderCareCards, formatCheckinEvent } = require('../../../../utils/format')
const { copyText } = require('../../../../utils/clipboard')
function toTimeValue(value) {
  const date = parseBeijingDate(value)
  return date ? date.getTime() : 0
}

function isNetworkError(error) {
  const message = error && (error.message || error.errMsg) || ''
  return /network|timeout|fail/i.test(message)
}

function formatElapsed(ms) {
  const total = Math.max(Math.floor(Number(ms || 0) / 1000), 0)
  const hours = String(Math.floor(total / 3600)).padStart(2, '0')
  const minutes = String(Math.floor((total % 3600) / 60)).padStart(2, '0')
  const seconds = String(total % 60).padStart(2, '0')
  return `${hours}:${minutes}:${seconds}`
}

function formatServiceTime(startTime, endTime) {
  const startText = formatDateTime(startTime)
  const endText = formatDateTime(endTime)
  if (startText && endText) return `${startText} 至 ${endText}`
  return startText || endText || '待确认'
}

function buildDurationRows(order, serviceKey) {
  return (order.petServiceDurations || [])
    .filter((item) => item.serviceKey === serviceKey)
    .map((item) => ({
      petName: item.petName || '宠物',
      durationMinutes: Number(item.durationMinutes || 0),
      text: `${item.petName || '宠物'} · ${Number(item.durationMinutes || 0)}分钟`
    }))
}

function buildPetNoticeRows(order) {
  return buildOrderCareCards(order)
}

function serviceFinishTiming(order, current = Date.now()) {
  const durations = order.priceSnapshot?.petServiceDurations || order.petServiceDurations || []
  const timedDurations = durations.filter(item => ['walk', 'play'].includes(item.serviceKey))
  const types = Array.isArray(order.serviceTypes) ? order.serviceTypes : [order.serviceType]
  const timed = timedDurations.length > 0 || types.some(type => ['walk', 'play'].includes(type))
  const minutes = timedDurations.length ? timedDurations.reduce((sum, item) => sum + Number(item.durationMinutes), 0) : Number(order.durationMinutes || 0)
  const session = (order.serviceSessions || []).find(item => Number(item.index) === Number(order.activeSessionIndex) || item.status === 'in_service')
  const startedAt = toTimeValue(session?.startedAt || order.currentSessionStartedAt || (Number(session?.index || order.activeSessionIndex || 1) === 1 ? order.startedAt : ''))
  const valid = startedAt > 0 && Number.isFinite(minutes) && minutes > 0
  const remaining = valid ? Math.max(startedAt + minutes * 60000 - current, 0) : 0
  return { earliestFinishAt: timed && valid ? startedAt + minutes * 60000 : 0,
    finishTimeBlocked: timed && (!valid || remaining > 0),
    finishTimeTip: timed && !valid ? '服务计时异常，请联系平台核实' : remaining > 0 ? `约定服务时长尚未完成，还需 ${formatElapsed(remaining)}` : '' }
}

function withServiceActionState(order) {
  if (!order) return order
  const serviceStarted = order.status === 'in_service'
  const sessions = Array.isArray(order.serviceSessions) ? order.serviceSessions : []
  const activeSession = sessions.find((item) => item.status === 'in_service' || Number(item.index) === Number(order.activeSessionIndex || 0)) || null
  const nextSession = sessions.find((item) => !['completed', 'cancelled'].includes(item.status)) || null
  const startTime = toTimeValue((nextSession && nextSession.startTime) || order.startTime)
  const hasPendingSession = sessions.length === 0 || Boolean(nextSession)
  const canDepart = hasPendingSession && ['assigned', 'day_completed'].includes(order.status)
  const isOnTheWay = order.status === 'on_the_way'
  const canStartService = hasPendingSession && ['assigned', 'on_the_way', 'day_completed'].includes(order.status)
  const canRequestEarlyStart = hasPendingSession && ['assigned', 'on_the_way', 'day_completed'].includes(order.status) && startTime > Date.now()
  const sanitization = (order.checkinRequirements || []).find((item) => item.eventType === 'sanitization')
  const sanitizationRequired = Boolean((sanitization && sanitization.required) || (order.requiredCheckins || []).includes('sanitization'))
  const sanitizationCompleted = Boolean(sanitization && sanitization.completed)
  const currentSession = activeSession || nextSession || null
  const walkDurationRows = buildDurationRows(order, 'walk')
  const playDurationRows = buildDurationRows(order, 'play')
  const customerRemarkText = order.clientNote || order.clientRemark || order.customerRemark || order.orderRemark || order.remark || (order.orderHomeSecurity && order.orderHomeSecurity.entryNotes) || (order.homeSecuritySnapshot && order.homeSecuritySnapshot.entryNotes) || ''
  const petNoticeRows = buildPetNoticeRows(order)
  const highRiskCareCards = petNoticeRows.filter((card) => card.isHighRisk)
  const nowTs = Date.now()
  const isStartOverdue = canStartService && startTime > 0 && nowTs > startTime
  const startOverdueMinutes = isStartOverdue ? Math.floor((nowTs - startTime) / 60000) : 0
  const timing = serviceFinishTiming(order)
  const endTimeVal = Math.max(toTimeValue((currentSession && currentSession.endTime) || order.endTime), timing.earliestFinishAt)
  const isFinishOverdue = serviceStarted && endTimeVal > 0 && nowTs > endTimeVal
  const finishOverdueMinutes = isFinishOverdue ? Math.floor((nowTs - endTimeVal) / 60000) : 0
  const allCheckinsDone = sanitizationCompleted && (order.checkinRequirements || []).every((req) => !req.required || req.completed)
  const wechatNotifyMap = {
    pending: '发送中',
    sent: '已发送',
    success: '发送成功',
    skipped: '无需发送',
    failed: '发送失败'
  }
  let orderHomeSecurity = order.orderHomeSecurity
  if (orderHomeSecurity && orderHomeSecurity.remoteUnlock && orderHomeSecurity.remoteUnlock.lastNotifyStatus) {
    const rawWechat = String(orderHomeSecurity.remoteUnlock.lastNotifyStatus.wechat || '').toLowerCase()
    orderHomeSecurity = {
      ...orderHomeSecurity,
      remoteUnlock: {
        ...orderHomeSecurity.remoteUnlock,
        lastNotifyStatusText: wechatNotifyMap[rawWechat] || (rawWechat ? '已处理' : '未知')
      }
    }
  }

  return {
    ...order,
    orderHomeSecurity,
    serviceStarted,
    ...timing,
    canDepart,
    isOnTheWay,
    canStartService,
    canRequestEarlyStart,
    isWaitingForGroupCompletion: Boolean(order.groupBuyId) && order.status === 'day_completed' && !hasPendingSession,
    isStartOverdue,
    startOverdueMinutes,
    isFinishOverdue,
    finishOverdueMinutes,
    allCheckinsDone,
    sanitizationRequired,
    sanitizationCompleted,
    activeSession,
    nextSession,
    currentSession,
    isMultiDay: Number(order.sessionCount || sessions.length || 1) > 1,
    serviceRequirementText: order.serviceSummary || (order.serviceType === 'walk' ? '遛狗服务' : '上门宠护服务'),
    serviceTimeText: formatServiceTime((currentSession && currentSession.startTime) || order.startTime, (currentSession && currentSession.endTime) || order.endTime),
    fullServiceTimeText: formatServiceTime(order.startTime, order.endTime),
    customerRemarkText,
    petNoticeRows,
    hasHighRiskCare: highRiskCareCards.length > 0,
    highRiskCareCards,
    walkDurationRows,
    playDurationRows,
    hasServiceRequirementInfo: Boolean(customerRemarkText || walkDurationRows.length || playDurationRows.length || order.serviceSummary || order.startTime || order.endTime)
  }
}

Page({
  data: {
    themeClass: 'theme-day',
    id: '',
    order: null,
    unlock: null,
    pointCount: 0,
    autoTracking: false,
    backgroundTracking: false,
    trackingState: 'idle',
    trackingErrorText: '',
    trackingWarningText: '',
    trackStatusText: '服务开始后自动记录轨迹',
    latestTrackText: '',
    offlineTaskCount: 0,
    earlyStartRequest: null,
    requestingEarlyStart: false,
    requestingRemoteUnlock: false,
    returningKey: false,
    keyReturnImageFileIds: [],
    customerService: null,
    cancelling: false,
    starting: false,
    finishing: false,
    departing: false,
    updatingTravelLocation: false,
    openingCheckinType: '',
    sessionMessages: [],
    sessionScrollTarget: '',
    sessionUnreadCount: 0,
    sessionChatError: '',
    sessionInputText: '',
    showChatModal: false,
    sendingChatMessage: false,
    privacyCallInfo: null,
    showCallModal: false,
    showCareCard: true,
    showCareRiskModal: false,
    careRiskStartConfirmed: false,
    serviceElapsedText: '00:00:00',
    sectionHomeUrl: '',
    canGoBack: false,
    supplyItems: [
      { name: '一次性手套', description: '佩戴防接触感染', purchaseUrl: '' },
      { name: '一次性口罩', description: '规范防护', purchaseUrl: '' },
      { name: '一次性鞋套', description: '进门即穿戴，保护家庭卫生', purchaseUrl: '' },
      { name: '安全宠物消毒用品', description: '进门及工具消毒', purchaseUrl: '' }
    ]
  },

  onLoad(q) {
    this._unloaded = false
    this._pageHidden = false
    this.applyCurrentTheme()
    this.setData({ ...createPageNav(q), id: q.id })
    this._unsubscribeTracking = trackingManager.subscribe(snapshot => this.applyTrackingSnapshot(snapshot))
    if (q.openChat === '1' || q.openChat === 'true' || q.openChat === true) {
      setTimeout(() => {
        if (typeof this.openSessionChat === 'function') this.openSessionChat({ silent: true })
      }, 500)
    }
    this.loadCustomerService()
    this.loadOrder()
    this.loadSupplies()
  },

  onShow() {
    this._pageHidden = false
    loadSystemSettings().catch(() => null)
    this._chatPageVisible = true
    this.applyCurrentTheme()
    if (this.data.id) this.loadOrder()
    if (this.data.showChatModal) this.startSessionChatRefresh()
    this.showPendingTrackingNotice()
  },

  onHide() {
    this._pageHidden = true
    this._chatPageVisible = false
    this._checkinNavigationSeq = (this._checkinNavigationSeq || 0) + 1
    if (this.data.openingCheckinType) this.setData({ openingCheckinType: '' })
    this.stopSessionChatRefresh()
    this.stopEarlyStartPolling()
  },

  applyCurrentTheme() {
    const theme = applyTheme()
    this.setData(getThemeState(theme.value))
  },

  onUnload() {
    this._unloaded = true
    this._pageHidden = true
    this._orderRequestSeq = (this._orderRequestSeq || 0) + 1
    if (this._unsubscribeTracking) this._unsubscribeTracking()
    this._unsubscribeTracking = null
    this._chatPageVisible = false
    this._checkinNavigationSeq = (this._checkinNavigationSeq || 0) + 1
    this.stopSessionChatRefresh()
    this.stopEarlyStartPolling()
    this.stopServiceElapsedTimer()
  },

  startEarlyStartPolling() {
    this.stopEarlyStartPolling()
    if (!this.data.id) return
    this.earlyStartPollTimer = setInterval(() => {
      if (!this.data.id || this.data.starting || this.data.requestingEarlyStart) return
      const orderId = this.data.id
      callFunction('order', 'getEarlyStartStatus', { id: orderId })
        .then((earlyStart) => {
          if (!earlyStart || this._unloaded || orderId !== this.data.id) return
          const currentStatus = this.data.earlyStartRequest && this.data.earlyStartRequest.status
          if (currentStatus === 'pending' && earlyStart.status !== 'pending') {
            this.stopEarlyStartPolling()
            this.setData({ earlyStartRequest: earlyStart })
            if (earlyStart.status === 'approved') {
              wx.showModal({
                title: '宠物主已同意',
                content: '宠物主已同意提前开始服务，现在可以开始服务。',
                showCancel: false,
                confirmText: '立即处理',
                success: () => {
                  this.loadOrder()
                }
              })
            } else if (earlyStart.status === 'rejected') {
              wx.showModal({
                title: '申请未通过',
                content: '宠物主已拒绝提前开始服务，请按原约定时间开始服务。',
                showCancel: false,
                confirmText: '知道了',
                success: () => {
                  this.loadOrder()
                }
              })
            }
          }
        })
        .catch(() => {})
    }, 4000)
  },

  stopEarlyStartPolling() {
    if (this.earlyStartPollTimer) {
      clearInterval(this.earlyStartPollTimer)
      this.earlyStartPollTimer = null
    }
  },

  startServiceElapsedTimer(order) {
    this.stopServiceElapsedTimer()
    const session = order && ((order.serviceSessions || []).find(item => Number(item.index) === Number(order.activeSessionIndex) || item.status === 'in_service') || order.activeSession)
    const startedAt = toTimeValue(order && (session?.startedAt || order.currentSessionStartedAt || (Number(session?.index || order.activeSessionIndex || 1) === 1 ? order.startedAt : '')))
    if (!startedAt) {
      this.setData({ serviceElapsedText: '00:00:00' })
      return
    }
    const updateElapsed = () => {
      const timing = serviceFinishTiming(this.data.order || order)
      this.setData({ serviceElapsedText: formatElapsed(Date.now() - startedAt),
        'order.finishTimeBlocked': timing.finishTimeBlocked, 'order.finishTimeTip': timing.finishTimeTip })
    }
    updateElapsed()
    this.serviceElapsedTimer = setInterval(updateElapsed, 1000)
  },

  stopServiceElapsedTimer() {
    if (this.serviceElapsedTimer) clearInterval(this.serviceElapsedTimer)
    this.serviceElapsedTimer = null
  },

  handleOrderReassigned(notice) {
    if (this._reassignModalShown) return
    this._reassignModalShown = true
    this.stopServiceElapsedTimer()
    this.stopEarlyStartPolling()
    this._orderRequestSeq = (this._orderRequestSeq || 0) + 1
    this.stopAutoTracking('reassigned')
    wx.showModal({
      title: '订单已被改派',
      content: notice || '该订单因超时未履约已被平台转加急派单',
      showCancel: false,
      confirmText: '返回工作台',
      confirmColor: '#ea580c',
      success: () => {
        wx.reLaunch({
          url: '/pages/staff/home/index',
          fail: () => {
            wx.redirectTo({ url: '/pages/staff/home/index' })
          }
        })
      }
    })
  },

  loadOrder() {
    if (this._unloaded || this._startingLock || this._finishingLock) return Promise.resolve()
    const requestSeq = this._orderRequestSeq = (this._orderRequestSeq || 0) + 1
    const isCurrent = () => !this._unloaded && requestSeq === this._orderRequestSeq
    return callFunction('order', 'getOrderDetail', { id: this.data.id, role: 'staff' })
      .then((order) => {
        if (!isCurrent() || !order) return
        const app = typeof getApp === 'function' ? getApp() : null
        const currentUser = (app && app.globalData && app.globalData.user) || {}
        const myOpenid = currentUser.openid || ''

        const isReassigned = Boolean(
          order.isReassignedToOther ||
          (order.isUrgent && order.status === 'paid' && !order.staffOpenid) ||
          (order.isUrgent && order.assignmentSource === 'admin_urgent_republish' && !order.staffOpenid) ||
          (myOpenid && order.staffOpenid && order.staffOpenid !== myOpenid && (order.originalStaffOpenid === myOpenid || (Array.isArray(order.previousStaffRecords) && order.previousStaffRecords.some((r) => r.staffOpenid === myOpenid))))
        )
        if (isReassigned) {
          const notice = order.reassignNotice || (order.isUrgent ? '该订单因超时未履约已被平台转加急派单' : '该订单已被平台改派给其他宠托师')
          this.handleOrderReassigned(notice)
          return
        }

        // The detail response evaluates photo ownership, visit and Beijing-date
        // validity together. History from a separate request cannot replace it.
        const displayOrder = withServiceActionState(order)
        const earlyStart = (order && order.earlyStartRequest) || null
        this.setData({
          order: displayOrder,
          pointCount: Number((order && order.trackCount) || 0),
          earlyStartRequest: earlyStart,
          offlineTaskCount: getOfflineTaskCount(this.data.id)
        })
        if (earlyStart && earlyStart.status === 'pending') {
          this.startEarlyStartPolling()
        } else {
          this.stopEarlyStartPolling()
        }
        if (order && order.status === 'in_service') {
          this.startServiceElapsedTimer(displayOrder)
          this.flushOfflineTasks().catch(() => null)
        } else {
          this.stopServiceElapsedTimer()
          this.setData({ serviceElapsedText: '00:00:00' })
        }
        const active = trackingManager.getSnapshot()
        // Merely viewing another order must not replace the global service.
        // For this order, the manager also checks the session before stopping
        // a server-confirmed inactive session.
        if (active.orderId === this.data.id || (!active.orderId && order.status === 'in_service')) {
          trackingManager.ensureTracking({ ...order, _id: this.data.id }, { interactive: false })
            .then(snapshot => this.applyTrackingSnapshot(snapshot)).catch(() => null)
        }
      })
      .catch((err) => {
        if (!isCurrent()) return
        const msg = (err && (err.message || err.errMsg)) || ''
        if (/无权访问|不是该订单员工/.test(msg)) {
          this.handleOrderReassigned('该订单因超时未履约已被平台转加急派单')
        }
      })
  },

  loadCustomerService() {
    callFunction('system', 'getCustomerServiceInfo')
      .then((customerService) => this.setData({ customerService }))
      .catch(() => {})
  },

  loadSupplies() {
    callFunction('system', 'getSettings')
      .then((settings) => {
        const supplies = (settings && settings.staffSupplies) || {}
        if (Array.isArray(supplies.items) && supplies.items.length) {
          this.setData({ supplyItems: supplies.items.filter((i) => i.enabled !== false) })
        }
      })
      .catch(() => {})
  },

  openPurchaseUrl(e) {
    const url = (e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.url) || ''
    const name = (e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.name) || '物品'
    if (!url) {
      wx.showToast({ title: '暂未配置购买链接', icon: 'none' })
      return
    }
    if (url.startsWith('/')) {
      wx.navigateTo({ url })
      return
    }
    copyText(url, {
      successModal: true,
      successTitle: `${name} 购买链接已复制`,
      successModalContent: `购买链接已成功复制到剪贴板！\n\n地址：${url}\n\n可在微信对话框或手机浏览器中长按粘贴打开完成购买。`,
      failTitle: `${name} 购买链接`,
      failContent: `购买地址：\n${url}\n\n检测到剪贴板权限受限，您可长按上方地址复制，并在浏览器中打开完成购买。`
    })
  },

  callCustomerService() {
    const phone = this.data.customerService && this.data.customerService.phone
    if (!phone) {
      wx.showToast({ title: '暂未配置客服电话', icon: 'none' })
      return
    }
    wx.makePhoneCall({ phoneNumber: phone })
  },

  copyOrderNo() {
    const orderNo = String((this.data.order && this.data.order.orderNo) || '').trim()
    if (!orderNo) {
      wx.showToast({ title: '暂无订单号', icon: 'none' })
      return
    }
    copyText(orderNo, { successTitle: '订单号已复制', emptyTitle: '暂无订单号' })
  },

  previewPetPhoto() {
    const photo = this.data.order && this.data.order.petSnapshot && this.data.order.petSnapshot.avatarFileId
    if (photo) wx.previewImage({ urls: [photo] })
  },

  toggleCareCard() {
    this.setData({ showCareCard: !this.data.showCareCard })
  },

  closeCareRiskModal() {
    this.setData({ showCareRiskModal: false })
  },

  confirmCareRiskStart() {
    this.setData({ showCareRiskModal: false, careRiskStartConfirmed: true })
    this.start()
  },

  start() {
    if (!this.data.order || !this.data.order.canStartService) return
    if (this.data.order.hasHighRiskCare && !this.data.careRiskStartConfirmed) {
      this.setData({ showCareRiskModal: true, showCareCard: true })
      return
    }
    if (this.data.order.sanitizationRequired && !this.data.order.sanitizationCompleted) {
      wx.showToast({ title: '请先完成服务前消毒拍照打卡', icon: 'none', duration: 3000 })
      return
    }
    if (this._startingLock || this.data.starting) return
    this._startingLock = true
    this._orderRequestSeq = (this._orderRequestSeq || 0) + 1
    this.setData({ starting: true })
    showLoading({ title: '正在准备开始服务...', mask: true })

    const checkLocation = () => wx.getLocation({
      type: 'gcj02',
      success: (locationRes) => {
        // 先检查开始服务的准备情况
        callFunction('order', 'checkStartServiceReadiness', {
          id: this.data.id,
          currentLatitude: locationRes.latitude,
          currentLongitude: locationRes.longitude
        })
          .then((readiness) => {
            if (!readiness.canStart) {
              hideLoading()
              this._startingLock = false
              this.setData({ starting: false })
              // 找到最重要的问题并提示
              const issue = readiness.issues[0]
              if (issue.type === 'missing_sanitization') {
                wx.showModal({
                  title: '请先完成消毒打卡',
                  content: '开始服务前需要先完成消毒拍照打卡，确保服务质量和安全。',
                  showCancel: false
                })
              } else if (issue.type === 'too_far') {
                wx.showModal({
                  title: '距离服务地址较远',
                  content: issue.message,
                  showCancel: false
                })
              } else if (issue.type === 'active_service_conflict') {
                wx.showModal({
                  title: '已有订单服务中',
                  content: issue.message || '当前已有订单正在服务中，请先完成该订单后再开始新的服务。',
                  confirmText: '前往服务',
                  cancelText: '知道了',
                  success: (res) => {
                    if (res.confirm && issue.orderId) wx.redirectTo({ url: '/pages/staff/orders/service/index?id=' + issue.orderId })
                  }
                })
              } else if (issue.type === 'time_not_ready') {
                wx.showModal({
                  title: '服务时间未到',
                  content: '现在还没到预约开始时间，可向宠物主申请提前开始服务。',
                  confirmText: '申请提前',
                  cancelText: '稍后再说',
                  success: (res) => {
                    if (res.confirm) this.requestEarlyStart()
                  }
                })
              } else {
                wx.showModal({
                  title: '暂时无法开始服务',
                  content: issue.message,
                  showCancel: false
                })
              }
              return Promise.reject(new Error('前置条件未满足'))
            }
            // 所有条件都满足，开始服务
          })
          .then(() => callFunction('order', 'startService', {
            id: this.data.id,
            currentLatitude: locationRes.latitude,
            currentLongitude: locationRes.longitude,
            clientRequestId: createClientRequestId('start_service')
          }))
          .then(async (result) => {
            hideLoading()
            this._orderRequestSeq = (this._orderRequestSeq || 0) + 1
            this._pendingTrackingNotice = true
            // The idempotent response has no session: read the confirmed one,
            // never manufacture a timestamp used by the manager's session key.
            let confirmed = result
            try {
              if (!confirmed || !confirmed.currentSessionStartedAt || !confirmed.activeSessionIndex) {
                confirmed = await callFunction('order', 'getActiveService')
                if (!confirmed || confirmed.orderId !== this.data.id || !confirmed.currentSessionStartedAt || !confirmed.activeSessionIndex) {
                  throw new Error('未读取到当前服务场次')
                }
              }
              const order = { ...this.data.order, ...confirmed, _id: this.data.id, status: 'in_service' }
              if (!this._unloaded) {
                this.setData({ order: withServiceActionState(order) })
                this.startServiceElapsedTimer(order)
              }
              const snapshot = await trackingManager.ensureTracking(order, { interactive: !this._unloaded && !this._pageHidden })
              this.applyTrackingSnapshot(snapshot)
            } catch (error) {
              if (!this._unloaded) {
                this.setData({ trackingState: 'error', trackingErrorText: '服务已开始，但场次或轨迹读取失败，请刷新页面后重试。' })
                this.showPendingTrackingNotice()
              }
            }
            this._startingLock = false
            if (this._unloaded) return
            wx.showToast({ title: '已开始服务', icon: 'success' })
            this.setData({ starting: false })
            this.loadOrder()
          })
          .catch((error) => {
            hideLoading()
            this._startingLock = false
            if (this._unloaded) return
            this.setData({ starting: false })
            if (error && error.message === '前置条件未满足') return // 已经显示了具体的错误提示
            showError(error)
          })
      },
      fail: (err) => {
        hideLoading()
        this._startingLock = false
        if (this._unloaded) return
        this.setData({ starting: false })
        wx.showModal({
          title: '需要位置权限',
          content: '开始服务需要验证服务地址附近的位置。请在小程序设置允许位置信息；在手机系统设置开启定位服务，并允许微信访问位置。',
          confirmText: '去设置',
          cancelText: '稍后重试',
          success: result => { if (result.confirm) this.openTrackingSettings() }
        })
      }
    })
    // Ask within the tap, before location and readiness network callbacks.
    return requestSubscribeTemplates(['serviceProgress', 'serviceFinish'], 'staff_service').catch(() => null)
      .then(checkLocation)
      .catch(error => {
        hideLoading()
        this._startingLock = false
        this.setData({ starting: false })
        showError(error)
      })
  },

  requestEarlyStart() {
    if (this._requestingEarlyStartLock || this.data.requestingEarlyStart) return
    this._requestingEarlyStartLock = true
    this.setData({ requestingEarlyStart: true })
    showLoading({ title: '正在申请提前开始...', mask: true })
    requestSubscribeTemplates(['serviceProgress'], 'staff_early_start')
      .then(() => callFunction('order', 'requestEarlyStart', { id: this.data.id, reason: '宠护师已到达，申请提前开始服务' }))
      .then((earlyStartRequest) => {
        hideLoading()
        this._requestingEarlyStartLock = false
        wx.showToast({ title: '已发送申请', icon: 'none' })
        this.setData({ requestingEarlyStart: false, earlyStartRequest })
        if (earlyStartRequest && earlyStartRequest.status === 'pending') {
          this.startEarlyStartPolling()
        }
      })
      .catch((err) => {
        hideLoading()
        this._requestingEarlyStartLock = false
        this.setData({ requestingEarlyStart: false })
        showError(err)
      })
  },

  unlock() {
    if (!this.data.order || !this.data.order.serviceStarted) return
    const orderId = this.data.id
    return callFunction('homeSecurity', 'getUnlockCode', { orderId })
      .then((unlock) => {
        if (!this._unloaded && orderId === this.data.id && this.data.order && this.data.order.serviceStarted) this.setData({ unlock })
      })
      .catch((error) => {
        if (this._unloaded || orderId !== this.data.id) return
        const message = (error && error.message) || ''
        if (message.includes('尚未生效') || message.includes('已过期')) {
          wx.showModal({ title: '密码暂不可用', content: message, showCancel: false })
          return
        }
        showError(error)
      })
  },

  requestRemoteUnlock() {
    if (!this.data.order || !this.data.order.serviceStarted) return
    if (this.data.requestingRemoteUnlock) return
    this.setData({ requestingRemoteUnlock: true })
    callFunction('homeSecurity', 'requestRemoteUnlock', { orderId: this.data.id })
      .then((security) => {
        wx.showToast({ title: '已请求开门', icon: 'none' })
        this.setData({ requestingRemoteUnlock: false, order: { ...(this.data.order || {}), orderHomeSecurity: security } })
      })
      .catch((error) => {
        this.setData({ requestingRemoteUnlock: false })
        showError(error)
      })
  },

  chooseKeyReturnImage() {
    if (this.data.returningKey) return
    wx.chooseMedia({
      count: 3,
      mediaType: ['image'],
      sourceType: ['camera', 'album'],
      success: (res) => {
        const files = res.tempFiles || []
        if (!files.length) return
        this.setData({ returningKey: true })
        Promise.all(files.map((file) => new Promise((resolve, reject) => {
          const tempFilePath = file.tempFilePath
          const ext = tempFilePath.includes('.') ? tempFilePath.slice(tempFilePath.lastIndexOf('.')) : '.jpg'
          uploadImage({ cloudPath: `key_returns/${this.data.id}/${Date.now()}_${Math.random().toString(16).slice(2)}${ext}`, filePath: tempFilePath, success: resolve, fail: reject })
        }))).then((uploads) => {
          this.setData({ keyReturnImageFileIds: [...this.data.keyReturnImageFileIds, ...uploads.map((item) => item.fileID).filter(Boolean)], returningKey: false })
        }).catch((error) => {
          this.setData({ returningKey: false })
          showError(error)
        })
      },
      fail: showError
    })
  },

  recordKeyReturned() {
    const order = this.data.order || {}
    if (order.status !== 'in_service') {
      wx.showToast({ title: '请开始本次服务后登记', icon: 'none' })
      return
    }
    if (!this.data.keyReturnImageFileIds.length) {
      wx.showToast({ title: '请上传放回钥匙图片', icon: 'none' })
      return
    }
    const visitScope = (current) => {
      const active = current.activeSession || {}
      return { sessionIndex: Number(current.activeSessionIndex || active.index || 1),
        sessionStartedAt: current.currentSessionStartedAt || active.startedAt || current.startedAt || '' }
    }
    const payload = { orderId: this.data.id, ...visitScope(order), imageFileIds: this.data.keyReturnImageFileIds.slice() }
    const isCurrentVisit = () => {
      const current = this.data.order || {}
      const scope = visitScope(current)
      return this.data.id === payload.orderId && current.status === 'in_service' &&
        scope.sessionIndex === payload.sessionIndex && toTimeValue(scope.sessionStartedAt) === toTimeValue(payload.sessionStartedAt)
    }
    this.setData({ returningKey: true })
    callFunction('homeSecurity', 'recordKeyReturned', payload)
      .then((security) => {
        if (this._unloaded) return
        this.setData({ returningKey: false })
        if (!isCurrentVisit()) return
        wx.showToast({ title: '已记录放回' })
        this.setData({ keyReturnImageFileIds: [], order: { ...(this.data.order || {}), orderHomeSecurity: security } })
      })
      .catch((error) => {
        if (isNetworkError(error)) {
          enqueueOfflineTask('key_return', { ...payload, clientRequestId: createClientRequestId('key_return') })
          if (this._unloaded) return
          this.setData({ returningKey: false, offlineTaskCount: getOfflineTaskCount(this.data.id),
            ...(isCurrentVisit() ? { keyReturnImageFileIds: [] } : {}) })
          wx.showToast({ title: '网络异常，已加入待补传', icon: 'none' })
          return
        }
        if (this._unloaded) return
        this.setData({ returningKey: false })
        showError(error)
      })
  },

  applyTrackingSnapshot(snapshot) {
    if (this._unloaded || !snapshot) return
    if (snapshot.orderId !== this.data.id) {
      if (this.data.trackingState !== 'idle') {
        const interrupted = this.data.order && this.data.order.status === 'in_service' && !this.data.finishing
        this.setData({ autoTracking: false, backgroundTracking: false,
          trackingState: interrupted ? 'error' : 'idle',
          trackingErrorText: interrupted ? '当前服务定位已停止，请刷新订单确认服务状态后重试。' : '',
          trackingWarningText: '', trackStatusText: '轨迹记录已停止' })
      }
      return
    }
    const { orderId, ...updates } = snapshot
    this.setData(updates)
    this.showPendingTrackingNotice()
  },

  startAutoTracking() {
    if (this._unloaded || !this.data.id) return Promise.resolve(null)
    return trackingManager.ensureTracking({ ...this.data.order, _id: this.data.id }, { interactive: true })
      .then(snapshot => { this.applyTrackingSnapshot(snapshot); return snapshot })
  },

  onTrackingSettingsOpened(event) {
    if (/fail/i.test(event.detail && event.detail.errMsg || '')) return showError(new Error(event.detail.errMsg))
    return this.retryBackgroundTracking()
  },

  openTrackingSettings() {
    wx.openSetting({ success: event => this.onTrackingSettingsOpened({ detail: event }), fail: showError })
  },

  showPendingTrackingNotice() {
    if (!this._pendingTrackingNotice || this._unloaded || this._pageHidden || ['starting', 'idle'].includes(this.data.trackingState)) return
    this._pendingTrackingNotice = false
    const background = this.data.trackingState === 'background'
    const content = background
      ? '后台轨迹已开启，可切换小程序页面、返回微信或桌面。请保持微信运行及系统定位开启；进程被终止后轨迹可能中断。'
      : (this.data.trackingState === 'foreground'
        ? '当前仅前台定位，可在小程序内切换页面；返回微信或桌面将暂停。请在定位授权设置允许离开小程序后获取位置，并检查系统定位与微信位置权限。'
        : '服务已开始，但自动轨迹未开启或场次读取失败。请刷新页面后重试；检查小程序位置授权、手机系统定位服务及微信位置权限，也可手动补记。')
    wx.showModal({ title: '服务轨迹记录', content, showCancel: !background,
      confirmText: background ? '知道了' : '去设置', cancelText: '稍后处理',
      success: result => { if (!background && result.confirm && !this._unloaded && !this._pageHidden) this.openTrackingSettings() } })
  },

  retryBackgroundTracking() {
    if (this._unloaded || !this.data.order || this.data.order.status !== 'in_service') return Promise.resolve(null)
    this._pendingTrackingNotice = true
    const request = trackingManager.getSnapshot().orderId === this.data.id
      ? trackingManager.retryBackgroundTracking() : this.startAutoTracking()
    return request.then(snapshot => { this.applyTrackingSnapshot(snapshot); return snapshot })
  },

  stopAutoTracking(reason = 'stopped') {
    return trackingManager.stop({ orderId: this.data.id, reason })
  },

  getRealtimeLocation() {
    return requirePrivacyAuthorize().then(() => new Promise((resolve, reject) => {
      wx.getLocation({
        type: 'gcj02',
        isHighAccuracy: true,
        highAccuracyExpireTime: 6000,
        success: resolve,
        fail: reject
      })
    }))
  },

  flushOfflineTasks() {
    const id = this.data.id
    return flushServiceOfflineTasks(id).then(result => {
      if (this._unloaded || this.data.id !== id) return result
      const { flushed, ...counts } = result
      this.setData(counts)
      if (flushed) return this.loadOrder().then(() => result)
      return result
    })
  },

  retryOfflineUploads() {
    wx.showModal({ title: '重试补传', content: '重新上传当前订单的待补传数据？', success: result => {
      if (!result.confirm) return
      retryOfflineTasks(this.data.id)
      this.flushOfflineTasks()
    } })
  },

  uploadPoint(options = {}) {
    if (this._unloaded || !this.data.order || !this.data.order.serviceStarted) return Promise.resolve(null)
    if (trackingManager.getSnapshot().orderId !== this.data.id) {
      if (!options.silent) showError(new Error('当前订单轨迹尚未就绪，请刷新页面后重试'))
      return Promise.resolve(null)
    }
    return trackingManager.captureNow({ force: true })
      .then((res) => {
        if (res && !options.silent) wx.showToast({ title: '已记录位置' })
      })
      .catch((error) => {
        if (!options.silent) showError(error)
      })
  },

  async checkin(e) {
    if (this.data.openingCheckinType) return
    const order = this.data.order
    const eventType = e.currentTarget.dataset.type
    if (!order || !this.data.id || !eventType) {
      wx.showToast({ title: '订单信息未就绪，请刷新后重试', icon: 'none' })
      return
    }
    const isSanitization = eventType === 'sanitization'
    if (isSanitization ? !['assigned', 'on_the_way', 'day_completed', 'in_service'].includes(order.status) : !order.serviceStarted) {
      wx.showToast({ title: isSanitization ? '当前订单状态不可进行消毒打卡' : '请先开始服务再进行打卡', icon: 'none' })
      return
    }
    const requestSeq = this._checkinNavigationSeq = (this._checkinNavigationSeq || 0) + 1
    const isActive = () => requestSeq === this._checkinNavigationSeq
    const orderId = this.data.id
    this.setData({ openingCheckinType: eventType })
    try {
      if (isSanitization && order.status !== 'in_service') {
        await callFunction('order', 'checkServiceTimeReadyForCheckin', { id: orderId })
      }
      if (!isActive()) return
      const readOnlySuffix = isSanitization && order.status === 'in_service' ? '&readOnly=1' : ''
      await new Promise((resolve, reject) => {
        wx.navigateTo({
          url: '/pages/staff/checkin/camera/index?id=' + encodeURIComponent(orderId) + '&eventType=' + encodeURIComponent(eventType) + readOnlySuffix,
          success: resolve,
          fail: reject
        })
      })
    } catch (error) {
      if (isActive()) showError(error)
    } finally {
      if (isActive()) this.setData({ openingCheckinType: '' })
    }
  },

  validateRequiredCheckins() {
    const requirements = (this.data.order && this.data.order.checkinRequirements) || []
    const missing = requirements.filter((item) => item.required && !item.completed)
    if (!missing.length) return ''
    return `还缺少必打卡：${missing.map((item) => item.label || formatCheckinEvent(item.eventType) || '照护打卡').join('、')}`
  },

  finish() {
    if (!this.data.order || !this.data.order.serviceStarted) return
    const timing = serviceFinishTiming(this.data.order)
    if (timing.finishTimeBlocked) {
      wx.showToast({ title: timing.finishTimeTip, icon: 'none' })
      return
    }
    const missingTip = this.validateRequiredCheckins()
    if (missingTip) {
      wx.showToast({ title: missingTip, icon: 'none' })
      return
    }
    wx.showModal({
      title: '确认离开并完成服务？',
      content: '请确认已妥善关好门窗并离开客户家中。确认后系统将对门锁密码进行自动脱敏销毁，您将无法再次查看门锁密码。',
      confirmText: '确认离开',
      cancelText: '再检查下',
      success: (modalRes) => {
        if (!modalRes.confirm) return
        this._doFinish()
      }
    })
  },

  _doFinish() {
    if (this._finishingLock || this.data.finishing) return
    this._finishingLock = true
    this._orderRequestSeq = (this._orderRequestSeq || 0) + 1
    const order = { ...this.data.order, _id: this.data.id }
    this.setData({ finishing: true })
    showLoading({ title: '正在完成服务...', mask: true })
    return trackingManager.prepareFinish(this.data.id)
      .then(() => {
        if (getOfflineTaskCount(this.data.id) > 0) wx.showToast({ title: '仍有数据待补传，网络恢复后会继续上传', icon: 'none' })
      })
      .then(() => callFunction('order', 'finishService', { id: this.data.id, clientRequestId: createClientRequestId('finish_service') }))
      .then((res) => {
        hideLoading()
        this._finishingLock = false
        this._orderRequestSeq = (this._orderRequestSeq || 0) + 1
        this.stopServiceElapsedTimer()
        this.stopAutoTracking('completed')
        if (this._unloaded) return
        this.setData({ finishing: false, unlock: null, order: withServiceActionState({ ...order, status: res && res.status || 'completed' }) })

        if (res && res.partialGroupCompleted) {
          wx.showModal({
            title: '该住户打卡已完成',
            content: res.message || '当前住户打卡已完成，请切换至下一个住户继续服务。全部住户打卡完成后统一结算本次拼单收益。',
            showCancel: false,
            confirmText: '切换下一户',
            success: () => {
              this.loadOrder().then(() => {
                const bundle = this.data.order && this.data.order.groupBuyBundle
                if (bundle && bundle.members) {
                  const nextMember = bundle.members.find(m => !m.isCompleted && !['cancelled', 'closed', 'refunded', 'expired'].includes(m.status) && m.orderId !== this.data.id)
                  if (nextMember) {
                    this.switchHousehold({ detail: { orderId: nextMember.orderId } })
                  }
                }
              })
            }
          })
          return
        }

        if (res && res.allGroupCompleted) {
          wx.showModal({
            title: '拼单全部完成',
            content: res.message || '同小区拼单各户服务打卡已全部完成！各户收益已统一结算到您的账户。',
            showCancel: false,
            confirmText: '确定',
            success: () => {
              wx.navigateBack()
            }
          })
          return
        }

        wx.showToast({ title: '服务已完成，密码已销毁', icon: 'success' })
        this.loadOrder()
      })
      .catch((error) => {
        hideLoading()
        this._finishingLock = false
        trackingManager.resumeAfterFinishFailure(order).then(snapshot => this.applyTrackingSnapshot(snapshot)).catch(() => null)
        if (this._unloaded) return
        this.setData({ finishing: false })
        showError(error)
      })
  },

  departForService() {
    if (this.data.departing || !this.data.id) return
    wx.showModal({
      title: '出发前往服务地点',
      content: '点击出发后，系统将开启“时空雷达”，向宠物主实时同步您的预计到达时间。请确保准时出行。',
      confirmText: '现在出发',
      cancelText: '稍后再去',
      success: (modalRes) => {
        if (!modalRes.confirm) return
        this.setData({ departing: true })
        showLoading({ title: '获取当前定位中...', mask: true })

        const doDepart = (loc) => {
          showLoading({ title: '正在开启行程雷达...', mask: true })
          return callFunction('order', 'departForService', {
            orderId: this.data.id,
            latitude: loc && loc.latitude,
            longitude: loc && loc.longitude
          })
            .then(() => {
              wx.showToast({ title: '已出发前往，雷达已启动', icon: 'success' })
              this.loadOrder()
            })
            .catch((err) => {
              showError(err)
            })
            .finally(() => {
              hideLoading()
              this.setData({ departing: false })
            })
        }

        // 优先使用页面内置的 getRealtimeLocation，带 4 秒超时防护
        const locationTimeout = new Promise((resolve) => setTimeout(() => resolve(null), 4000))
        Promise.race([
          this.getRealtimeLocation().catch(() => null),
          locationTimeout
        ])
          .then((loc) => {
            if (loc && loc.latitude && loc.longitude) {
              return doDepart(loc)
            }
            // 降级尝试普通的 wx.getLocation
            return new Promise((resolve) => {
              wx.getLocation({
                type: 'gcj02',
                success: (fallbackLoc) => resolve(fallbackLoc),
                fail: () => resolve(null)
              })
            }).then((fallbackLoc) => {
              if (fallbackLoc && fallbackLoc.latitude && fallbackLoc.longitude) {
                return doDepart(fallbackLoc)
              }
              // 定位不可用时（模拟器或未开GPS），允许免定位直接出发（后端雷达会自动默认估算时间）
              return doDepart(null)
            })
          })
          .catch(() => {
            return doDepart(null)
          })
      }
    })
  },

  updateTravelLocation() {
    if (this.data.updatingTravelLocation || !this.data.id) return
    this.setData({ updatingTravelLocation: true })
    showLoading({ title: '正在更新行程位置...', mask: true })

    const locationTimeout = new Promise((resolve) => setTimeout(() => resolve(null), 4000))
    Promise.race([
      this.getRealtimeLocation().catch(() => null),
      locationTimeout
    ])
      .then((loc) => {
        if (!loc || !loc.latitude) {
          return new Promise((resolve) => {
            wx.getLocation({
              type: 'gcj02',
              success: resolve,
              fail: () => resolve(null)
            })
          })
        }
        return loc
      })
      .then((loc) => {
        if (!loc || !loc.latitude) {
          hideLoading()
          this.setData({ updatingTravelLocation: false })
          wx.showToast({ title: '无法获取当前位置', icon: 'none' })
          return
        }
        return callFunction('order', 'updateTravelLocation', {
          orderId: this.data.id,
          latitude: loc.latitude,
          longitude: loc.longitude
        })
          .then(() => {
            wx.showToast({ title: '位置与ETA已更新', icon: 'none' })
            this.loadOrder()
          })
          .catch(showError)
          .finally(() => {
            hideLoading()
            this.setData({ updatingTravelLocation: false })
          })
      })
      .catch(() => {
        hideLoading()
        this.setData({ updatingTravelLocation: false })
      })
  },

  openPrivacyCall() {
    if (!this.data.id) return
    const orderId = this.data.id
    showLoading('获取虚拟隐私通话...')
    callFunction('order', 'getPrivacyCallInfo', { orderId })
      .then((info) => {
        hideLoading()
        if (this._unloaded || orderId !== this.data.id) return
        this.setData({ privacyCallInfo: info, showCallModal: true })
      })
      .catch((err) => {
        hideLoading()
        showError(err)
      })
  },

  confirmPrivacyCall() {
    const info = this.data.privacyCallInfo
    if (!info || !info.privacyNumber) return
    wx.makePhoneCall({
      phoneNumber: info.privacyNumber,
      complete: () => {
        this.setData({ showCallModal: false })
      }
    })
  },

  closePrivacyCallModal() {
    this.setData({ showCallModal: false })
  },

  ...sessionChatMethods(callFunction, requestSubscribeTemplates),

  onChatInput(e) {
    this.setData({ sessionInputText: e.detail.value })
  },

  sendChatMessage() {
    if (this.data.sendingChatMessage) return
    const content = (this.data.sessionInputText || '').trim()
    if (!content) {
      wx.showToast({ title: '请输入消息内容', icon: 'none' })
      return
    }
    this.setData({ sendingChatMessage: true })
    callFunction('order', 'sendOrderSessionMessage', {
      orderId: this.data.id,
      content
    })
      .then(() => {
        this._chatForceScroll = true
        this.setData({ sendingChatMessage: false, sessionInputText: '' })
        this.loadSessionMessages()
      })
      .catch((err) => {
        this.setData({ sendingChatMessage: false })
        const msg = (err && (err.message || err.errMsg)) || '发送失败，请稍后重试'
        const isRisk = msg.includes('平台安全拦截') || msg.includes('风控')
        wx.showModal({
          title: isRisk ? '风控合规拦截' : '发送失败',
          content: msg,
          showCancel: false
        })
      })
  },

  cancelAcceptedOrder() {
    if (this.data.cancelling) return
    const orderId = this.data.id
    if (!orderId) return
    showLoading('正在获取取消规则...')
    callFunction('staff', 'getStaffCancellationQuote', { orderId })
      .then((quote) => {
        hideLoading()
        if (!quote.canCancel) {
          wx.showModal({
            title: '不可取消',
            content: quote.ruleText || '当前订单不可取消，请联系平台客服协助处理',
            showCancel: false
          })
          return
        }

        const isDirect = quote.publishMode === 'direct'
        const title = isDirect ? '确认取消指定订单？' : '确认取消接单？'
        const freeMinutes = Math.max(0, Number(quote.freeCancelMinutes ?? 10))
        const freeWindowText = freeMinutes === 60 ? '1小时' : `${freeMinutes}分钟`
        const content = isDirect
          ? `这是客户指定预约您的订单。接单${freeWindowText}内可免责取消；取消后订单将关闭并按可退金额原路退款，不会进入公共抢单池。\n\n确认取消该订单吗？`
          : (quote.amountPendingReview
            ? `${freeMinutes > 0 ? `接单已超过${freeMinutes}分钟` : '该订单取消'}，取消后订单将返回接单大厅供其他宠托师接单，您将无法再次抢该订单，且可能扣除保证金（需平台审核）。\n\n确认取消接单吗？`
            : '取消后订单将返回接单大厅供其他宠托师接单，您将无法再次抢该订单。\n\n确认取消接单吗？')

        wx.showModal({
          title,
          content,
          confirmText: '确认取消',
          confirmColor: '#ef4444',
          cancelText: '再想想',
          success: (res) => {
            if (res.confirm) {
              this.setData({ cancelling: true })
              showLoading('正在处理取消...')
              const requestId = `cancel_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
              callFunction('staff', 'cancelStaffAcceptedOrder', {
                orderId,
                assignmentToken: quote.assignmentToken,
                reason: '宠托师主动取消',
                requestId
              })
                .then(() => {
                  hideLoading()
                  this.setData({ cancelling: false })
                  wx.showToast({ title: isDirect ? '已取消并全额退款' : '已取消并返回抢单池', icon: 'success' })
                  setTimeout(() => {
                    wx.navigateBack({
                      fail: () => {
                        wx.redirectTo({ url: '/pages/staff/orders/list/index' })
                      }
                    })
                  }, 1200)
                })
                .catch((err) => {
                  hideLoading()
                  this.setData({ cancelling: false })
                  showError(err)
                })
            }
          }
        })
      })
      .catch((err) => {
        hideLoading()
        showError(err)
      })
  },

  switchHousehold(e) {
    const nextId = e.detail && e.detail.orderId || e.currentTarget && e.currentTarget.dataset.id
    if (this._unloaded || !nextId || nextId === this.data.id) return
    const members = this.data.order && this.data.order.groupBuyBundle && this.data.order.groupBuyBundle.members || []
    if (!members.some(member => member.orderId === nextId && !['cancelled', 'closed', 'refunded', 'expired'].includes(member.status))) return
    if (this._startingLock || this._finishingLock || this._requestingEarlyStartLock ||
        ['starting', 'finishing', 'departing', 'requestingEarlyStart', 'requestingRemoteUnlock', 'returningKey', 'cancelling', 'sendingChatMessage', 'updatingTravelLocation', 'openingCheckinType'].some(key => this.data[key])) {
      wx.showToast({ title: '请等待当前操作完成', icon: 'none' })
      return
    }
    this._orderRequestSeq = (this._orderRequestSeq || 0) + 1
    this.stopEarlyStartPolling()
    this.stopServiceElapsedTimer()
    this.stopSessionChatRefresh()
    this.setData({ id: nextId, order: null, unlock: null, earlyStartRequest: null, keyReturnImageFileIds: [],
      showChatModal: false, sessionMessages: [], sessionInputText: '', sessionScrollTarget: '', sessionUnreadCount: 0, sessionChatError: '',
      showCallModal: false, privacyCallInfo: null, showCareRiskModal: false, careRiskStartConfirmed: false,
      pointCount: 0, autoTracking: false, backgroundTracking: false, trackingState: 'idle', trackingErrorText: '', trackingWarningText: '',
      trackStatusText: '服务开始后自动记录轨迹', latestTrackText: '', serviceElapsedText: '00:00:00', offlineTaskCount: getOfflineTaskCount(nextId) })
    return this.loadOrder()
  },

  ...navMethods()
})
