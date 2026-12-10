const { callFunction, showError, requirePrivacyAuthorize, requestSubscribeTemplates, loadSystemSettings, showLoading, hideLoading } = require('../../../utils/cloud')
const { getSelectedLocation } = require('../../../utils/cloud')
const { applyTheme, getThemeState } = require('../../../utils/theme')
const { loadMessageUnread } = require('../../../utils/client-nav')

function hasCoordinate(latitude, longitude) {
  return Number.isFinite(Number(latitude)) && Number.isFinite(Number(longitude)) && Math.abs(Number(latitude)) > 0.000001 && Math.abs(Number(longitude)) > 0.000001 && Math.abs(Number(latitude)) <= 85 && Math.abs(Number(longitude)) <= 180
}

function calcDistanceKm(lat1, lng1, lat2, lng2) {
  const toRad = (degree) => degree * Math.PI / 180
  const radius = 6371
  const radLat1 = toRad(Number(lat1))
  const radLat2 = toRad(Number(lat2))
  const dLat = toRad(Number(lat2) - Number(lat1))
  const dLng = toRad(Number(lng2) - Number(lng1))
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(radLat1) * Math.cos(radLat2) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2)
  return radius * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

function formatDistance(distanceKm) {
  if (distanceKm === null) return '未定位'
  return distanceKm < 1 ? `${Math.round(distanceKm * 1000)}m` : `${distanceKm.toFixed(2)}km`
}

function normalizeCityName(city) {
  return String(city || '').trim().replace(/^(.*省|.*自治区)/, '').replace(/(市|特别行政区|地区|盟|自治州)$/, '')
}

function extractCityFromText(text) {
  const value = String(text || '')
  const directCity = value.match(/(北京市|上海市|天津市|重庆市|香港特别行政区|澳门特别行政区)/)
  if (directCity) return directCity[1]
  const city = value.match(/(?:.*省|.*自治区)?([^省自治区特别行政区]{2,20}市|[^省自治区特别行政区]{2,20}自治州|[^省自治区特别行政区]{2,20}地区|[^省自治区特别行政区]{2,20}盟)/)
  return city ? city[1] : ''
}

function getLocationCity(location) {
  return location && (location.city || extractCityFromText(`${location.address || ''}${location.name || ''}`)) || ''
}

function orderMatchesCity(order, selectedCity) {
  const filterCity = normalizeCityName(selectedCity)
  if (!filterCity) return true
  const orderCity = normalizeCityName(order.city || extractCityFromText(`${order.serviceAddress || ''}${order.addressDetail || ''}`))
  if (!orderCity) return true
  return orderCity.includes(filterCity) || filterCity.includes(orderCity)
}

function formatWorkbenchLocationText(locationText, location) {
  const name = location ? (location.name || location.address || '已选择位置') : ''
  return `${locationText}：${name}`
}

function applyCityFilter(orders, selectedCity) {
  return (orders || []).filter((order) => orderMatchesCity(order, selectedCity))
}

function applyWorkbenchDistances(orders, location) {
  if (!hasCoordinate(location && location.latitude, location && location.longitude)) return orders || []
  return (orders || []).map((order) => {
    if (order.locationIsApproximate || !hasCoordinate(order.addressLatitude, order.addressLongitude)) {
      // 区域导航坐标不能用于精确测距；保留服务端脱敏前计算的距离。
      return order
    }
    const distanceKm = calcDistanceKm(location.latitude, location.longitude, order.addressLatitude, order.addressLongitude)
    return { ...order, distanceKm, distanceText: formatDistance(distanceKm) }
  })
}

function pageList(result) {
  return Array.isArray(result) ? { list: result, hasMore: false, page: 1, total: result.length } : (result || { list: [], hasMore: false, page: 1, total: 0 })
}

function applyOrderFlags(orders, radiusKm) {
  // 服务端使用未脱敏的地址判断范围与排班，前端不能用隐藏后的坐标覆盖结果。
  return orders.map((order) => ({
    ...order,
    inRange: typeof order.inRange === 'boolean' ? order.inRange
      : (typeof order.distanceKm === 'number' && Number.isFinite(order.distanceKm)
        ? order.distanceKm <= radiusKm : null)
  }))
}

Page({
  subscribeGrabNotification() {
    requestSubscribeTemplates(['staffPublicOrderGrab'], 'staff_grab_reminder')
      .then((res) => {
        if (!res || !res.requested) return
        const values = Object.values(res.results || {})
        if (values.includes('accept')) {
          wx.showToast({ title: '已开启新单提醒', icon: 'success' })
        } else if (values.includes('reject')) {
          wx.showToast({ title: '已取消订阅', icon: 'none' })
        }
      })
      .catch(() => null)
  },

  openCommunityMap() {
    const location = this.data.currentWorkbenchLocation || this.data.customLocation
    wx.navigateTo({ url: '/pages/common/community-map/index?mode=orders&city=' + encodeURIComponent(this.data.selectedCity || '') + '&date=' + (this.data.filterDate || '') + '&kind=' + (this.data.grabTab === 'urgent' ? 'urgent' : 'normal')
      + '&inServiceRange=' + (this.data.inServiceRange ? '1' : '0') + '&inServiceTime=' + (this.data.inServiceTime ? '1' : '0'),
    events: {
      communityMapReferenceChanged: context => {
        if (this._closed) return
        const point = context?.reference
        if (!hasCoordinate(point?.latitude, point?.longitude)) return
        const location = { latitude: Number(point.latitude), longitude: Number(point.longitude), name: '地图选定位置', city: context.city || this.data.selectedCity }
        this.cityManuallySelected = true
        this.invalidateNearby()
        this.lastWorkbenchLocationUpdatedAt = 0
        this.setData({ customLocation: location, currentWorkbenchLocation: location, selectedCity: location.city,
          locationText: formatWorkbenchLocationText('工作台位置', location), loadingNearby: false })
      }
    },
    success: res => {
      if (hasCoordinate(location?.latitude, location?.longitude)) res.eventChannel?.emit('communityMapContext', {
        reference: { latitude: Number(location.latitude), longitude: Number(location.longitude) }
      })
    } })
  },
  data: {
    themeClass: 'theme-day',
    directOrders: [],
    nearbyOrders: [],
    urgentOrders: [],
    grabTab: 'normal',
    nearbyPage: 1,
    nearbyPageSize: 10,
    nearbyHasMore: true,
    locationReady: false,
    locationText: '尚未设置参考位置',
    loadingNearby: false,
    contentLoaded: false,
    missingAddressNotice: false,
    // 筛选状态
    selectedCity: '深圳市',
    inServiceRange: false,
    inServiceTime: false,
    filterDate: '',
    showFilterPanel: false,
    customLocation: null,
    currentWorkbenchLocation: null,
    staffRadiusKm: 5,
    staffSchedule: null,
    messageUnreadCount: 0,
    messageHasUnread: false,
    depositNotice: null,
    canTakeOrders: true,
    acceptRisk: null,
    acceptRiskStep: 1,
    acceptRiskAgreed: false,
    pendingAcceptOrderId: '',
    acceptingRiskOrder: false,
    acceptingOrderId: '',
    rejectingOrderId: ''
  },

  onLoad(query = {}) {
    const targetOrderId = query.orderId || query.id
    if (targetOrderId && (query.from === 'grab_notification' || query.source === 'subscription')) {
      wx.navigateTo({
        url: `/pages/staff/orders/detail/index?id=${targetOrderId}`
      })
    }
  },

    onPullDownRefresh() {
    Promise.resolve(this.initStaffHome()).finally(() => {
      loadMessageUnread(this, "staff")
      wx.stopPullDownRefresh()
    })
  },

  onShow() {
    loadSystemSettings().catch(() => null)
    this.applyCurrentTheme()
    loadMessageUnread(this, 'staff')
    const justUpdatedWorkbenchLocation = this.lastWorkbenchLocationUpdatedAt && Date.now() - this.lastWorkbenchLocationUpdatedAt < 10000
    if (this.choosingWorkbenchLocation || justUpdatedWorkbenchLocation) return
    // 从地图或详情返回时保留本次工作台选址。
    this.initStaffHome()
  },

  onReachBottom() {
    this.loadMoreNearby()
  },

  onUnload() {
    this._closed = true
    this._workbenchChoice = null
    this._homeSeq = (this._homeSeq || 0) + 1
    this.invalidateNearby()
  },

  invalidateNearby() {
    this._nearbySeq = (this._nearbySeq || 0) + 1
    this._nearbyRequestKey = null
    this._nearbyPromise = null
    this.setData({ loadingNearby: false })
  },

  applyCurrentTheme() {
    const theme = applyTheme()
    this.setData(getThemeState(theme.value))
  },

  initStaffHome() {
    const seq = this._homeSeq = (this._homeSeq || 0) + 1
    this.invalidateNearby()
    return callFunction('staff', 'getStaffProfile')
      .then((profile) => {
        if (this._closed || seq !== this._homeSeq) return
        if (!profile || profile.auditStatus !== 'approved') {
          wx.showToast({ title: '未通过宠托师认证，不可进入宠托师端', icon: 'none' })
          setTimeout(() => {
            wx.reLaunch({ url: '/pages/client/home/index' })
          }, 1200)
          return
        }
        let location = this.data.customLocation
        let locationTag = '已选择位置'

        if (profile) {
          this.setData({
            staffRadiusKm: Math.max(Number(profile.serviceRadiusKm || 5), 1),
            staffSchedule: profile.weeklySchedule || null,
            depositNotice: profile.depositNotice || null,
            canTakeOrders: profile.canTakeOrders !== false
          })
          if (!this.data.customLocation && !this.cityManuallySelected && profile.serviceCity && profile.serviceCity !== '服务城市待完善') {
            this.setData({ selectedCity: profile.serviceCity })
          }
          if (profile.auditStatus === 'approved') {
            const hasAddr = Boolean(profile.serviceAddress && profile.serviceLatitude && profile.serviceLongitude)
            this.setData({ missingAddressNotice: !hasAddr })
          } else {
            this.setData({ missingAddressNotice: false })
          }

          if (!location && profile.serviceLatitude && profile.serviceLongitude) {
            location = {
              latitude: Number(profile.serviceLatitude),
              longitude: Number(profile.serviceLongitude),
              name: profile.serviceAddress || '常驻服务地址',
              address: profile.serviceAddress || ''
            }
            locationTag = '常驻服务位置'
          }
        }

        if (!location) {
          location = getSelectedLocation()
          locationTag = '选定位置'
        }

        if (location) {
          return this.loadNearby(location, locationTag)
        } else {
          return this.loadNearby({ latitude: 0, longitude: 0, name: '当前城市' }, '城市推荐')
        }
      })
      .catch(() => {
        if (this._closed || seq !== this._homeSeq) return
        const location = this.data.customLocation || getSelectedLocation()
        if (location) {
          return this.loadNearby(location, '选定位置')
        } else {
          return this.loadNearby({ latitude: 0, longitude: 0, name: '默认位置' }, '城市推荐')
        }
      })
  },

  goDeposit() {
    wx.navigateTo({ url: '/pages/staff/training/index' })
  },

  go(e) {
    const url = e.currentTarget.dataset.url
    if (!url) return
    const pages = getCurrentPages()
    const current = pages[pages.length - 1]
    const currentRoute = current && current.route ? '/' + current.route : ''
    if (currentRoute === url) return
    const mainNavUrls = ['/pages/staff/home/index', '/pages/staff/orders/list/index', '/pages/staff/messages/index', '/pages/staff/certification/index', '/pages/staff/profile/index']
    const method = mainNavUrls.includes(url) ? 'redirectTo' : 'navigateTo'
    wx[method]({ url })
  },

  detail(e) { wx.navigateTo({ url: '/pages/staff/orders/detail/index?id=' + e.currentTarget.dataset.id }) },

  previewOrderPetPhotos(e) {
    const raw = e.currentTarget.dataset.urls
    const single = e.currentTarget.dataset.url
    const urls = Array.isArray(raw) && raw.length ? raw.filter(Boolean) : (single ? [single] : [])
    if (!urls.length) return
    wx.previewImage({ current: single || urls[0], urls })
  },

  backProfile() { wx.redirectTo({ url: '/pages/staff/profile/index' }) },

  // 城市筛选
  onCityPickerChange(e) {
    const val = e.detail.value || []
    let city = ''
    if (Array.isArray(val) && val.length >= 2) {
      // 直辖市处理：如 ["北京市", "市辖区", "朝阳区"] -> "北京市"
      if (val[1] === '市辖区' || val[1] === '县' || !val[1]) {
        city = val[0]
      } else {
        city = val[1]
      }
    } else if (typeof val === 'string') {
      city = val
    }
    if (city) {
      this.cityManuallySelected = true
      this.setData({ selectedCity: city }, () => {
        this.reFetchOrders()
      })
    }
  },

  // 开关下拉面板
  toggleFilterPanel() {
    this.setData({ showFilterPanel: !this.data.showFilterPanel })
  },

  // 切换“服务范围内”
  toggleInServiceRange() {
    this.setData({ inServiceRange: !this.data.inServiceRange }, () => {
      this.reFetchOrders()
    })
  },

  // 切换“服务时间内”
  toggleInServiceTime() {
    this.setData({ inServiceTime: !this.data.inServiceTime }, () => {
      this.reFetchOrders()
    })
  },

  // 日期筛选变化
  onDateChange(e) {
    this.setData({ filterDate: e.detail.value }, () => {
      this.reFetchOrders()
    })
  },

  // 清除日期筛选
  clearDate() {
    this.setData({ filterDate: '' }, () => {
      this.reFetchOrders()
    })
  },

  // 重置下拉筛选条件
  resetFilters() {
    this.setData({
      inServiceRange: false,
      inServiceTime: false,
      filterDate: ''
    }, () => {
      this.reFetchOrders()
    })
  },

  reFetchOrders() {
    this._homeSeq = (this._homeSeq || 0) + 1
    this.invalidateNearby()
    // 重新获取订单：如果有手动更新的工作台位置，保持当前工作台位置；否则重新初始化
    if (this.data.customLocation) {
      return this.loadNearby(this.data.customLocation, '工作台位置')
    } else {
      return this.initStaffHome()
    }
  },

  loadNearbyWithSavedLocation() {
    const location = getSelectedLocation()
    if (!location) {
      this.invalidateNearby()
      this.setData({ directOrders: [], nearbyOrders: [], urgentOrders: [], currentWorkbenchLocation: null, nearbyHasMore: false, locationReady: false, locationText: '请先选择服务位置' })
      return
    }
    this.loadNearby(location, '已推荐订单')
  },

  refreshNearby() {
    if (this._closed || this.choosingWorkbenchLocation) return
    const choice = this._workbenchChoice = {}
    this.choosingWorkbenchLocation = true
    const initial = this.data.currentWorkbenchLocation || this.data.customLocation
    return requirePrivacyAuthorize()
      .then(() => {
        if (this._closed || this._workbenchChoice !== choice) return null
        return new Promise((resolve, reject) => {
          wx.chooseLocation({
            ...(hasCoordinate(initial?.latitude, initial?.longitude) ? { latitude: Number(initial.latitude), longitude: Number(initial.longitude) } : {}),
            success: resolve,
            fail: reject
          })
        })
      })
      .then((rawLocation) => {
        if (this._closed || this._workbenchChoice !== choice || !rawLocation) return
        this.choosingWorkbenchLocation = false
        const location = {
          name: rawLocation.name || rawLocation.address || '工作台位置',
          address: rawLocation.address || rawLocation.name || '',
          city: rawLocation.city || '',
          latitude: Number(rawLocation.latitude || 0),
          longitude: Number(rawLocation.longitude || 0),
          accuracy: Number(rawLocation.accuracy || 0),
          updatedAt: Date.now()
        }
        if (!hasCoordinate(location.latitude, location.longitude)) throw new Error('位置信息无效')
        this.lastWorkbenchLocationUpdatedAt = Date.now()
        const locationCity = getLocationCity(location)
        const updates = {
          customLocation: location,
          currentWorkbenchLocation: location,
          locationText: formatWorkbenchLocationText('更新后位置', location)
        }
        if (locationCity) {
          updates.selectedCity = locationCity
          this.cityManuallySelected = true
        }
        this.setData(updates)
        return this.loadNearby(location, '更新后位置', true)
      })
      .catch((error) => {
        if (this._closed || this._workbenchChoice !== choice) return
        if (!/cancel/i.test(error?.errMsg || error?.message || '')) showError(error)
      })
      .finally(() => {
        if (this._workbenchChoice === choice) { this._workbenchChoice = null; this.choosingWorkbenchLocation = false }
      })
  },


  normalizeNearbyOrders(orders, location) {
    let recalculatedNearbyOrders = applyWorkbenchDistances(applyCityFilter(orders, this.data.selectedCity), location)
    recalculatedNearbyOrders = applyOrderFlags(recalculatedNearbyOrders, this.data.staffRadiusKm)
    if (this.data.inServiceRange) recalculatedNearbyOrders = recalculatedNearbyOrders.filter((o) => o.inRange)
    if (this.data.inServiceTime) recalculatedNearbyOrders = recalculatedNearbyOrders.filter((o) => o.inTime)
    return recalculatedNearbyOrders.sort((a, b) => (a.distanceKm === null ? 999999 : a.distanceKm) - (b.distanceKm === null ? 999999 : b.distanceKm))
  },

  getNearbyRequestData(location, page) {
    return {
      latitude: Number(location ? location.latitude : 0),
      longitude: Number(location ? location.longitude : 0),
      accuracy: Number(location ? location.accuracy : 0),
      city: this.data.selectedCity,
      inServiceRange: this.data.inServiceRange,
      inServiceTime: this.data.inServiceTime,
      filterDate: this.data.filterDate,
      page,
      pageSize: this.data.nearbyPageSize
    }
  },

  loadNearby(location, locationText, force = false) {
    if (this._closed) return
    const data = this.getNearbyRequestData(location, 1)
    const requestKey = JSON.stringify(data)
    if (!force && this._nearbyPromise && requestKey === this._nearbyRequestKey) return this._nearbyPromise
    this._homeSeq = (this._homeSeq || 0) + 1
    const seq = this._nearbySeq = (this._nearbySeq || 0) + 1
    this._nearbyRequestKey = requestKey
    this.setData({ loadingNearby: true, nearbyPage: 1, nearbyHasMore: true })

    this._nearbyPromise = Promise.all([
      callFunction('staff', 'listDirectOrders', data),
      callFunction('staff', 'listNearbyOrders', data),
      callFunction('staff', 'listUrgentOrders', data).catch(() => [])
    ])
      .then(([directResult, nearbyResult, urgentResult]) => {
        if (this._closed || seq !== this._nearbySeq) return
        const directPage = pageList(directResult)
        const nearbyPage = pageList(nearbyResult)
        const urgentPage = pageList(urgentResult)
        const recalculatedDirectOrders = applyWorkbenchDistances(directPage.list, location)
        const recalculatedNearbyOrders = this.normalizeNearbyOrders(nearbyPage.list, location)
        const recalculatedUrgentOrders = applyWorkbenchDistances(urgentPage.list, location)
        this.setData({
          directOrders: recalculatedDirectOrders,
          nearbyOrders: recalculatedNearbyOrders,
          urgentOrders: recalculatedUrgentOrders,
          nearbyPage: nearbyPage.page,
          nearbyHasMore: nearbyPage.hasMore,
          locationReady: true,
          currentWorkbenchLocation: location || null,
          locationText: formatWorkbenchLocationText(locationText, location),
          loadingNearby: false,
          contentLoaded: true
        })
      })
      .catch((error) => {
        if (this._closed || seq !== this._nearbySeq) return
        this.setData({ loadingNearby: false })
        const msg = (error && error.message) || String(error || '')
        if (msg.includes('保证金')) {
          const notice = this.data.depositNotice
          const amountTip = notice && notice.amount ? `（需缴纳 ¥${notice.amount}）` : ''
          wx.showModal({
            title: notice && notice.title ? notice.title : '履约保证金提醒',
            content: `${msg}${msg.includes('¥') ? '' : amountTip}。是否立即前往缴纳？`,
            confirmText: '去缴纳',
            cancelText: '知道了',
            success: (res) => {
              if (res.confirm) {
                this.goDeposit()
              }
            }
          })
          return
        }
        showError(error)
      }).finally(() => {
        if (seq === this._nearbySeq) { this._nearbyPromise = null; this._nearbyRequestKey = null }
      })
    return this._nearbyPromise
  },

  switchGrabTab(e) {
    const tab = e.currentTarget.dataset.tab || 'normal'
    this.setData({ grabTab: tab })
  },

  loadMoreNearby() {
    if (this._closed || !this.data.nearbyHasMore || this.data.loadingNearby) return
    const location = this.data.currentWorkbenchLocation || this.data.customLocation
    if (!location) return
    const page = this.data.nearbyPage + 1
    const data = this.getNearbyRequestData(location, page)
    const seq = this._nearbySeq
    this.setData({ loadingNearby: true })
    return callFunction('staff', 'listNearbyOrders', data)
      .then((result) => {
        if (seq !== this._nearbySeq) return
        const nearbyPage = pageList(result)
        const recalculatedNearbyOrders = this.normalizeNearbyOrders(nearbyPage.list, location)
        this.setData({
          nearbyOrders: [...new Map(this.data.nearbyOrders.concat(recalculatedNearbyOrders).map(order => [order._id, order])).values()],
          nearbyPage: nearbyPage.page,
          nearbyHasMore: nearbyPage.hasMore,
          loadingNearby: false
        })
      })
      .catch((error) => {
        if (seq !== this._nearbySeq) return
        this.setData({ loadingNearby: false })
        showError(error)
      })
  },

  openNavigation(e) {
    const { latitude, longitude, name, address, approximate } = e.currentTarget.dataset
    const lat = Number(latitude)
    const lng = Number(longitude)
    if (latitude == null || longitude == null || String(latitude).trim() === '' || String(longitude).trim() === '' || !Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180 || (lat === 0 && lng === 0)) {
      wx.showToast({ title: '订单缺少定位，无法导航', icon: 'none' })
      return
    }
    const isApproximate = approximate === true || approximate === 'true'
    const cleanAddress = isApproximate ? '约 1 公里范围的参考位置，非实际上门地点；接单后可见精确位置' : (address && !address.includes('接单后可见') ? address : (name || '服务地址'))
    wx.openLocation({
      latitude: lat,
      longitude: lng,
      name: isApproximate ? '服务区域（模糊位置）' : (name || '服务地址'),
      address: cleanAddress,
      scale: isApproximate ? 14 : 16,
      fail: () => wx.showToast({ title: '地图打开失败，请稍后重试', icon: 'none' })
    })
  },

  accept(e) {
    const orderId = e.currentTarget.dataset.id
    if (!orderId) return
    if (this._isAccepting || this.data.acceptingOrderId) return
    this.prepareAcceptOrder(orderId)
  },

  rejectDirect(e) {
    const orderId = e.currentTarget.dataset.id
    if (!orderId || this.data.rejectingOrderId) return
    const order = (this.data.directOrders || []).find(item => item._id === orderId)
    if (!order) return
    const zeroPay = Number(order.payAmount) === 0
    wx.showModal({
      title: '婉拒指定预约？',
      content: zeroPay
        ? '婉拒后订单将关闭，使用的优惠券会按有效期退回客户。确认婉拒吗？'
        : '婉拒后订单将关闭，并按可退金额原路退款给客户。确认婉拒吗？',
      confirmText: '确认婉拒',
      confirmColor: '#dc2626',
      cancelText: '继续考虑',
      success: result => {
        if (!result.confirm || this.data.rejectingOrderId) return
        this.setData({ rejectingOrderId: orderId })
        showLoading({ title: '正在婉拒预约...', mask: true })
        const requestId = `direct_reject_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
        callFunction('staff', 'rejectDirectOrder', { orderId, requestId })
          .then(() => {
            hideLoading()
            this.setData({
              rejectingOrderId: '',
              directOrders: (this.data.directOrders || []).filter(item => item._id !== orderId)
            })
            wx.showToast({ title: zeroPay ? '已婉拒，优惠券已退回' : '已婉拒，退款处理中', icon: 'success' })
          })
          .catch(error => {
            hideLoading()
            this.setData({ rejectingOrderId: '' })
            showError(error)
          })
      }
    })
  },

  prepareAcceptOrder(orderId) {
    if (!orderId) return
    if (this._isAccepting || this.data.acceptingOrderId) return

    if (this.data.depositNotice && this.data.depositNotice.needDeposit) {
      const notice = this.data.depositNotice
      const isRepay = notice.isRepay || Boolean(notice.reason)
      const modalTitle = notice.title || (isRepay ? '要求重新足额缴纳保证金' : '未缴纳履约保证金')
      const amountText = (notice.amount != null && notice.amount !== '') ? `需缴纳 ¥${notice.amount}` : '需足额缴纳保证金'
      const modalContent = isRepay
        ? `平台要求重新足额缴纳履约保证金（${amountText}）。\n原因：${notice.reason || '存在服务违规出险或保证金过低'}。\n足额缴纳后即可恢复接单与抢单资格，是否立即前往缴纳？`
        : `根据平台规定，抢单/接单前需缴纳宠托师履约保证金（¥${notice.amount || 500}），以保障服务履约质量与宠物安全。是否立即前往缴纳？`

      wx.showModal({
        title: modalTitle,
        content: modalContent,
        confirmText: '去缴纳',
        cancelText: '暂不接单',
        success: (res) => {
          if (res.confirm) {
            this.goDeposit()
          }
        }
      })
      return
    }

    // 立即加锁并展示全局加载特效与防触控穿透遮罩，防止连续点击
    this._isAccepting = true
    this.setData({ acceptingOrderId: orderId })
    showLoading({ title: '正在抢单...', mask: true })

    requestSubscribeTemplates(['staffDirectOrder', 'upcomingServiceReminder', 'serviceProgress'], 'staff_grab_order')
      .catch(() => null)
      .then(() => callFunction('staff', 'checkAcceptOrderRisk', { orderId }))
      .then((risk) => {
        if (risk && risk.requiresConfirmation) {
          hideLoading()
          this._isAccepting = false
          this.setData({
            acceptingOrderId: '',
            acceptRisk: risk,
            acceptRiskStep: 1,
            acceptRiskAgreed: false,
            pendingAcceptOrderId: orderId
          })
          return
        }
        this.submitAcceptOrder(orderId, false)
      })
      .catch((error) => {
        hideLoading()
        this._isAccepting = false
        this.setData({ acceptingOrderId: '' })
        const msg = (error && error.message) || String(error || '')
        if (msg.includes('保证金')) {
          wx.showModal({
            title: '履约保证金提醒',
            content: msg + '。是否立即前往缴纳？',
            confirmText: '去缴纳',
            cancelText: '稍后再说',
            success: (res) => {
              if (res.confirm) {
                this.goDeposit()
              }
            }
          })
          return
        }
        showError(error)
      })
  },

  submitAcceptOrder(orderId, riskConfirmed) {
    this._isAccepting = true
    this.setData({ acceptingRiskOrder: true, acceptingOrderId: orderId })
    showLoading({ title: riskConfirmed ? '正在接单...' : '正在抢单...', mask: true })

    const doAccept = () => callFunction('staff', 'acceptOrder', {
          orderId,
          riskConfirmed: riskConfirmed === true
        })
          .then(() => {
            hideLoading()
            this._isAccepting = false
            this.setData({ acceptingRiskOrder: false, acceptingOrderId: '' })
            wx.showToast({ title: '接单成功', icon: 'success' })
            this.closeAcceptRiskModal()
            const location = this.data.customLocation || this.data.currentWorkbenchLocation
            if (location) this.loadNearby(location, '已按工作台位置推荐订单')
            else this.loadNearbyWithSavedLocation()
          })
          .catch((error) => {
            hideLoading()
            this._isAccepting = false
            this.setData({ acceptingRiskOrder: false, acceptingOrderId: '' })
            const msg = (error && error.message) || String(error || '')
            if (msg.includes('保证金')) {
              wx.showModal({
                title: '履约保证金提醒',
                content: msg + '。是否立即前往缴纳？',
                confirmText: '去缴纳',
                cancelText: '稍后再说',
                success: (modalRes) => {
                  if (modalRes.confirm) {
                    this.goDeposit()
                  }
                }
              })
              return
            }
            showError(error)
          })

    doAccept()
  },

  continueAcceptRisk() {
    this.setData({ acceptRiskStep: 2, acceptRiskAgreed: false })
  },

  toggleAcceptRiskAgreed() {
    this.setData({ acceptRiskAgreed: !this.data.acceptRiskAgreed })
  },

  confirmRiskAccept() {
    if (this._isAccepting || this.data.acceptingRiskOrder) return
    if (!this.data.acceptRiskAgreed) {
      wx.showToast({ title: '请先确认已阅读并会遵守规定', icon: 'none' })
      return
    }
    this.submitAcceptOrder(this.data.pendingAcceptOrderId, true)
  },

  closeAcceptRiskModal() {
    if (this._isAccepting || this.data.acceptingRiskOrder) return
    this.setData({ acceptRisk: null, acceptRiskStep: 1, acceptRiskAgreed: false, pendingAcceptOrderId: '', acceptingOrderId: '' })
  }
})
