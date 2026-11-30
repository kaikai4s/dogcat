const { getOrderSessionPricing } = require('../utils/orderSessionPricing')
const { normalizeStaffGenderRequirement, matchesStaffGender, assertStaffGenderMatches } = require('../utils/staffGender')

module.exports = function createService({
  ORDER_STATUS,
  authorizeAdmin,
  db,
  expireUnacceptedOrder,
  getSystemSettings,
  getUser,
  isAdminDeletedOrder,
  isOpenOrder,
  normalizeStaffWorkflow,
  now,
  safeText,
  toPublicSitter,
  toTimeValue,
  validateStaffTakeOrderAbility,
  withSitterUserProfile
}) {
  async function getOrderForAccess(openid, orderId, { allowAdmin = true, allowHistorical = false } = {}) {
    const user = await getUser(openid)
    let adminAccess = false
    const res = await db.collection('orders').doc(orderId).get().catch(() => ({ data: null }))
    let order = res && res.data ? { ...res.data, _id: orderId } : null
    if (!order) throw new Error('订单不存在')
    order = await expireUnacceptedOrder(orderId, order)
    const isClient = order.clientOpenid === openid || (user._id && order.clientUserId === user._id)
    const isCurrentStaff = order.staffOpenid === openid || (user._id && order.staffUserId === user._id)
    const isPreviousStaff = allowHistorical && user.roles.includes('staff') && (order.serviceSessions || []).some(session => session.status === 'completed' && session.staffOpenid === openid)
    const isRequestedStaff = order.status === ORDER_STATUS.PAID && order.publishMode === 'direct' && !order.staffOpenid && order.requestedStaffOpenid === openid
    const canPreviewForStaff = user.roles.includes('staff') && order.status === ORDER_STATUS.PAID && (isOpenOrder(order) || isRequestedStaff)
    let participantAccess = isClient || isCurrentStaff || canPreviewForStaff || isPreviousStaff
    if (participantAccess && !isClient && !isCurrentStaff && !isPreviousStaff && user.roles.includes('staff')) {
      const profiles = await db.collection('staff_profiles').where({ openid }).limit(1).get()
      participantAccess = matchesStaffGender(order, profiles.data[0] || {})
    }
    if ((!participantAccess || isAdminDeletedOrder(order)) && allowAdmin && user.roles.includes('admin')) {
      await authorizeAdmin(user, 'admin.getOrderDetail')
      adminAccess = true
    }
    if (isAdminDeletedOrder(order) && !adminAccess) throw new Error('订单不存在')
    if (!participantAccess && !adminAccess) throw new Error('无权访问订单')
    if (isPreviousStaff && !isClient && !isCurrentStaff && !adminAccess) {
      const sessions = order.serviceSessions.filter(session => session.status === 'completed' && session.staffOpenid === openid)
      order = { _id: order._id, orderNo: order.orderNo || '', status: order.status,
        serviceType: order.serviceType, serviceTypes: order.serviceTypes || [], serviceSummary: order.serviceSummary || '',
        serviceSessions: sessions, isReassignedToOther: true, historicalStaffView: true,
        reassignNotice: '后续场次已由平台重新调度，仅可查看本人已完成场次的履约证据及收益' }
    }
    return { user, order }
  }

  async function requireClientOrder(openid, orderId, message = '无权操作该订单') {
    const { user, order } = await getOrderForAccess(openid, orderId)
    if (order.clientOpenid !== openid) throw new Error(message)
    return { user, order }
  }

  async function requireStaffOrder(openid, orderId, message = '仅订单员工可操作') {
    const { user, order } = await getOrderForAccess(openid, orderId, { allowAdmin: false })
    const isStaffMatch = order.staffOpenid === openid || (user._id && order.staffUserId === user._id)
    if (!user.roles.includes('staff') || !isStaffMatch) throw new Error(message)
    if (user.status && user.status !== 'active') throw new Error('宠托师账号异常，已被禁用')
    const profileRes = await db.collection('staff_profiles').where({ openid }).limit(1).get()
    const profile = profileRes && profileRes.data && profileRes.data[0]
    if (profile && ['revoked', 'suspended', 'rejected', 'banned'].includes(profile.auditStatus)) {
      throw new Error('宠托师资质已被平台暂停或撤销，不可操作订单')
    }
    return { user, order, profile }
  }

  async function requireServiceReportAccess(openid, orderId) {
    const { user, order } = await getOrderForAccess(openid, orderId, { allowHistorical: true })
    const allowed = order.historicalStaffView || order.clientOpenid === openid || user.roles.includes('admin') || (user.roles.includes('staff') && order.staffOpenid === openid)
    if (!allowed) throw new Error('无权查看服务报告')
    return { user, order }
  }

  async function getRequestedStaff(data) {
    const staffGenderRequirement = normalizeStaffGenderRequirement(data.staffGenderRequirement)
    const publishMode = data.publishMode === 'direct' ? 'direct' : 'open'
    if (publishMode === 'open') {
      return {
        publishMode,
        staffGenderRequirement,
        requestedStaffProfileId: '',
        requestedStaffUserId: '',
        requestedStaffOpenid: '',
        requestedStaffName: '',
        requestedStaffSnapshot: null
      }
    }
    const staffProfileId = safeText(data.staffProfileId || data.requestedStaffProfileId).trim()
    if (!staffProfileId) throw new Error('请选择指定宠托师')
    const profileRes = await db.collection('staff_profiles').doc(staffProfileId).get().catch(() => ({ data: null }))
    if (!profileRes || !profileRes.data) throw new Error('指定宠托师档案不存在')
    const profile = normalizeStaffWorkflow(profileRes.data)
    assertStaffGenderMatches({ staffGenderRequirement }, profile)
    const settings = await getSystemSettings()
    const ability = validateStaffTakeOrderAbility(profile, settings.staffDeposit)
    if (!ability.can) {
      if (ability.reason === 'deposit_unpaid') {
        throw new Error('指定宠托师尚未缴纳履约保证金，暂不可指定接单')
      }
      throw new Error('指定宠托师未审核通过')
    }
    const userRes = await db.collection('users').where({ openid: profile.openid }).limit(1).get()
    const staffUser = userRes.data[0]
    if (!staffUser) throw new Error('指定宠托师账号不存在')
    const publicSitter = toPublicSitter(await withSitterUserProfile(profile))
    return {
      publishMode,
      staffGenderRequirement,
      requestedStaffProfileId: profile._id,
      requestedStaffUserId: staffUser._id,
      requestedStaffOpenid: profile.openid,
      requestedStaffName: publicSitter.displayName,
      requestedStaffSnapshot: {
        profileId: profile._id,
        displayName: publicSitter.displayName,
        serviceCity: publicSitter.serviceCity,
        serviceAreas: publicSitter.serviceAreas
      }
    }
  }

  function getCancelQuoteForOrder(order) {
    const quote = calculateCancelQuoteForOrder(order)
    if (!quote.canCancel || quote.refundAmount <= 0) return quote
    const total = Math.round(Number(order.payAmount || 0) * 100)
    const reserved = Math.round(Math.max(Number(order.refundAmount || 0), Number(order.refundedAmount || 0)) * 100)
    if (![total, reserved].every(value => Number.isSafeInteger(value) && value >= 0) || reserved > total) {
      throw new Error('订单退款金额异常，请联系平台核对')
    }
    const remaining = total - reserved
    if (Math.round(quote.refundAmount * 100) <= remaining) return quote
    const refundAmount = remaining / 100
    return { ...quote, refundAmount, refundStatus: refundAmount > 0 ? 'processing' : 'not_required',
      ruleText: `此前已退款或占用退款额度 ¥${(reserved / 100).toFixed(2)}，按取消规则，本次可退 ¥${refundAmount.toFixed(2)}` }
  }

  function calculateCancelQuoteForOrder(order) {
    if ((order.groupBuyId || order.source === 'community_groupbuy') && (order.groupBuyStatus === 'formed' || order.groupBuyFormed === true)) {
      return {
        canCancel: false,
        refundAmount: 0,
        refundStatus: 'not_allowed',
        ruleText: '同小区特惠拼单已全员成团锁定，暂不支持单方面自主取消，如遇紧急情况请联系官方客服处理'
      }
    }
    if (order.status === 'pending_pay') return { canCancel: true, refundAmount: 0, refundStatus: 'not_required', ruleText: '待支付订单可直接取消' }
    if (order.status === 'paid') return { canCancel: true, refundAmount: Number(order.payAmount || 0), refundStatus: 'processing', ruleText: '已支付未接单订单可全额退款' }
    if (order.status === 'expired') return { canCancel: true, refundAmount: Number(order.payAmount || 0), refundStatus: 'processing', ruleText: '过期未接单订单可全额退款' }
    if (['day_completed', 'assigned', 'on_the_way'].includes(order.status) && (order.status === 'day_completed' || (order.serviceSessions || []).some(s => s.status === 'completed'))) {
      const sessions = Array.isArray(order.serviceSessions) && order.serviceSessions.length > 0
        ? order.serviceSessions
        : [{ index: 1, status: 'completed' }]
      const completedSessions = sessions.filter(s => s.status === 'completed')
      const unservedSessions = sessions.filter(s => s.status !== 'completed' && s.status !== 'cancelled').sort((a, b) => toTimeValue(a.startTime) - toTimeValue(b.startTime))

      if (unservedSessions.length === 0) {
        return { canCancel: false, refundAmount: 0, refundStatus: 'not_required', ruleText: '所有服务场次均已完成，不可取消' }
      }

      const sessionPricing = getOrderSessionPricing(order, sessions)

      // 计算未履约场次的退款金额
      let refundTotal = 0
      let nextSessionDeducted = false
      const sessionRefunds = []
      const currentTime = now().getTime()

      unservedSessions.forEach((session, idx) => {
        const perSessionCents = Math.round(sessionPricing[sessions.indexOf(session)].payAmount * 100)
        const sessionStart = toTimeValue(session.startTime)
        const hoursBefore = sessionStart ? (sessionStart - currentTime) / 36e5 : 0
        sessionRefunds.push({ index: session.index, amount: (idx === 0 && hoursBefore < 24 ? Math.round(perSessionCents * 0.8) : perSessionCents) / 100 })
        if (idx === 0) {
          // 下一场次服务
          if (hoursBefore >= 24) {
            refundTotal += perSessionCents
          } else {
            // 不足24小时扣除20%违约金，退80%
            refundTotal += Math.round(perSessionCents * 0.8)
            nextSessionDeducted = true
          }
        } else {
          // 更后面的场次，距离时间充分，全额退还
          refundTotal += perSessionCents
        }
      })

      const finalRefundAmount = Math.max(0, refundTotal / 100)
      const ruleText = nextSessionDeducted
        ? `已完成${completedSessions.length}天服务不予退还；距下次服务不足24小时扣除20%，剩余${unservedSessions.length}天退款 ¥${finalRefundAmount.toFixed(2)}`
        : `已完成${completedSessions.length}天服务不予退还，剩余${unservedSessions.length}天未履约服务退款 ¥${finalRefundAmount.toFixed(2)}`

      return {
        canCancel: true,
        refundAmount: finalRefundAmount,
        refundStatus: finalRefundAmount > 0 ? 'processing' : 'not_required',
        ruleText,
        needsNegotiation: (order.publishMode === 'direct' || order.assignmentSource === 'direct_accept') &&
          toTimeValue(unservedSessions[0].startTime) - now().getTime() < 24 * 36e5,
        sessionRefunds,
        isMultiDayPartialCancel: true,
        completedSessionsCount: completedSessions.length,
        unservedSessionsCount: unservedSessions.length
      }
    }
    if (order.status === 'assigned' || order.status === 'on_the_way') {
      const start = toTimeValue(order.startTime)
      const hoursBeforeStart = start ? (start - now().getTime()) / 36e5 : 0

      // 【新增】指定订单免责取消机制
      // 如果是指定订单（direct模式），检查是否在免责取消时间窗口内（接单后2小时）
      const isDirectOrder = order.publishMode === 'direct' || order.assignmentSource === 'direct_accept'
      if (isDirectOrder && order.assignedAt) {
        const assignedAt = toTimeValue(order.assignedAt)
        const hoursAfterAccept = assignedAt ? (now().getTime() - assignedAt) / 36e5 : Infinity
        const freeGracePeriodHours = 2 // 免责取消时间窗口：2小时

        if (order.status === 'assigned' && !order.travelDeparted && !order.travelDepartedAt &&
            hoursBeforeStart >= 24 && hoursAfterAccept >= 0 && hoursAfterAccept <= freeGracePeriodHours) {
          // 在免责时间窗口内，指定订单可免费取消
          return {
            canCancel: true,
            refundAmount: Number(order.payAmount || 0),
            refundStatus: 'processing',
            ruleText: `指定订单接单后${freeGracePeriodHours}小时内可免责取消并全额退款`,
            isFreeGracePeriod: true
          }
        }
      }

      // 普通取消规则
      const rate = hoursBeforeStart >= 24 ? 1 : 0.8
      return {
        canCancel: true,
        refundAmount: Math.round(Number(order.payAmount || 0) * rate * 100) / 100,
        refundStatus: 'processing',
        ruleText: hoursBeforeStart >= 24 ? '距服务开始超过24小时，可全额退款' : '距服务开始不足24小时，可退80%',
        needsNegotiation: isDirectOrder && hoursBeforeStart < 24 // 指定订单超时取消需要协商
      }
    }
    return { canCancel: false, refundAmount: 0, refundStatus: 'pending_manual', ruleText: '服务中或已完成订单需申请平台介入' }
  }

  return {
    getOrderForAccess,
    requireClientOrder,
    requireStaffOrder,
    requireServiceReportAccess,
    getRequestedStaff,
    getCancelQuoteForOrder
  }
}
