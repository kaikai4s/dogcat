const { beijingDateText } = require('../utils/time')
const crypto = require('crypto')
const { normalizeStaffGenderRequirement, assertStaffGenderMatches } = require('../utils/staffGender')
const { filterTrackPoints } = require('../utils/trackQuality')
const { getOrderRefundState } = require('../utils/orderRefundState')
const { assertModuleAvailable } = require('../services/moduleMaintenance')
const { readDocuments, readOptionalDocument } = require('../utils/documentPages')
const { checkinMatchesVisit, matchesHistoricalSession } = require('../utils/checkinVisit')
const { assertServiceCompletionTime } = require('../services/orderSessions')

module.exports = function createHandler(context) {
  const {
    ORDER_STATUS,
    addPoints,
    appendOrderClientMessage,
    appendOrderStaffMessage,
    appendOrderTimeline,
    assertOrderTransition,
    attachClientSnapshot,
    attachOrderDisplayData,
    beijingDateKey,
    calcDistanceKm,
    calcOrderPricing,
    canStartOrderSession,
    canTakeOrders,
    checkImageSecurity,
    checkRateLimit,
    checkTextSecurity,
    checkinEventText,
    completeOrderService,
    ensureStaffEarning,
    ensureOrderCompletionRewards,
    createClientSnapshot,
    createOrderWithCouponLock,
    createOrderVaccineSummary,
    createPetSnapshot,
    createRefundForOrder,
    cancelUnpaidOrder,
    db,
    destroyOrderHomeSecuritySecrets,
    detectRiskContactBypass,
    enrichUserMemberLevel,
    evaluateCheckinCompletion,
    expireDueUnacceptedOrders,
    findActiveStaffService,
    formatDistance,
    formatPetSummary,
    getActiveServiceSession,
    getApprovedEarlyStart,
    getEarlyStartScope,
    getCancelQuoteForOrder,
    getClientPetsByIds,
    getClientRequestId,
    getLatestEarlyStart,
    getMemberLevels,
    getNextPendingServiceSession,
    getOrderForAccess,
    getPendingEarlyStart,
    getRequestedStaff,
    getSystemSettings,
    getTodayServiceSession,
    getUser,
    groupCheckinsByEventType,
    hasCoordinate,
    isActiveCheckin,
    isAdminDeletedOrder,
    isBeforeServiceStart,
    isValidSanitization,
    listServicePrices,
    makeIdempotencyKey,
    markServiceSession,
    maskOrderClientContact,
    maskOrderForStaffPreview,
    normalizeHomeSecurityInput,
    normalizePetIds,
    normalizeServiceSessions,
    notifyOrder,
    enqueueOrderNotification,
    now,
    restoreOrderCoupon,
    paginateList,
    processOverdueUnfinishedOrders,
    processOverdueUnstartedOrders,
    readScopedDocuments,
    refreshOrderRefunds,
    requireAdmin,
    requireClientOrder,
    requireSanitizationEvidence,
    requireServiceReportAccess,
    requireStaffOrder,
    requiredCheckins,
    requiresSanitization,
    resolveCheckinRequirements,
    safeCollectionData,
    safeText,
    saveUserAddress,
    shouldHidePublicCheckinPhotos,
    toEarlyStartView,
    toHomeOrderActivity,
    toPublicHomeSecuritySnapshot,
    toPublicOrderHomeSecurity,
    toServiceReportOrder,
    toTimeValue,
    updateOrderWhenStatus,
    updateStaffRatingStats,
    assertStaffCanServeOrderVaccines,
    validateDirectStaffServiceRange,
    validateOrderTime,
    validateStaffAvailabilityForSessions
  } = context

  const sessionMessageTimestamps = new Map()
  function checkSessionMessageRateLimit(userOpenid, maxPerMinute = 30) {
    const nowTs = Date.now()
    const oneMinuteAgo = nowTs - 60 * 1000
    let userTs = sessionMessageTimestamps.get(userOpenid) || []
    userTs = userTs.filter((t) => t >= oneMinuteAgo)
    if (userTs.length >= maxPerMinute) throw new Error('会话消息发送过于频繁，请稍后再试')
    userTs.push(nowTs)
    sessionMessageTimestamps.set(userOpenid, userTs)
  }

  function sanitizeOrderSecurityFields(order) {
    if (!order) return order
    const { groupBuyIntent, groupBuyHouseholdKey, ...publicOrder } = order
    const security = order.orderHomeSecurity || order.homeSecuritySnapshot
    const publicSecurity = toPublicOrderHomeSecurity(security, order)
    return { ...publicOrder, orderHomeSecurity: publicSecurity, homeSecuritySnapshot: publicSecurity ? toPublicHomeSecuritySnapshot(publicSecurity) : null }
  }

  // Transit coordinates are useful only while the sitter is travelling. Keep
  // them in the database for audit, but never expose stale precise locations
  // after the service has started or the order has reached a terminal state.
  function sanitizeClientTransitFields(order) {
    if (!order || order.status === ORDER_STATUS.ON_THE_WAY) return order
    return {
      ...order,
      travelLocation: null,
      travelDeparted: false,
      travelDepartedAt: null,
      currentLocation: null,
      departureLocation: null,
      distanceFromDestinationKm: null,
      travelDistanceKm: null,
      estimatedTravelMinutes: null,
      travelEtaMinutes: null,
      estimatedArrivalTime: null,
      radarProximityNotifiedAt: null,
      radarProximityNotified: false,
      radarApproachingNotifiedAt: null,
      radarApproachingNotified: false
    }
  }
  return async function order(openid, action, data) {
    const groupBuy = require('../services/playground-group-buy')(context)
    const groupRequested = require('../services/playground-group-buy').isGroup(data || {})
    if (groupRequested) data = { ...data, autoApplyCoupon: false }
    if (action === 'listServiceOptions') {
      await getUser(openid)
      return listServicePrices(false)
    }

    if (action === 'quoteOrder') {
      await assertModuleAvailable(getSystemSettings, 'booking')
      const staffGenderRequirement = normalizeStaffGenderRequirement(data.staffGenderRequirement)
      await getUser(openid)
      let pets = []
      const petIds = normalizePetIds(data)
      if (petIds.length) pets = await getClientPetsByIds(openid, petIds)
      const pricing = await calcOrderPricing(data, pets, { openid })
      if (data.startTime || data.endTime) validateOrderTime({ ...data, durationMinutes: pricing.durationMinutes, endTime: pricing.sessions[pricing.sessions.length - 1].endTime })
      const publishMode = data.publishMode === 'direct' ? 'direct' : 'open'
      const staffProfileId = safeText(data.staffProfileId || data.requestedStaffProfileId).trim()
      if (publishMode === 'direct' && staffProfileId) {
        const staffProfileRes = await db.collection('staff_profiles').doc(staffProfileId).get().catch(() => ({ data: null }))
        const staffProfile = staffProfileRes && staffProfileRes.data
        if (!staffProfile) throw new Error('指定的宠托师不可用')
        if (staffProfile.acceptDirectOrders === false) {
          throw new Error('该宠托师当前暂不接受指定预约')
        }
        assertStaffGenderMatches({ staffGenderRequirement }, staffProfile)
        if (pets.length) assertStaffCanServeOrderVaccines(staffProfile, pets)
        validateDirectStaffServiceRange(staffProfile, data, { isQuote: true })
        if (data.startTime && data.endTime) {
          await validateStaffAvailabilityForSessions(staffProfile, pricing.sessions)
        }
      }
      const group = await groupBuy.prepare(openid, data, pricing)
      return group ? { ...pricing, groupBuy: { rules: group.rules, estimatedPayAmount: group.estimated.payAmount, estimatedDiscountAmount: group.estimated.discountAmount, status: group.group && group.group.formedAt ? 'formed' : 'recruiting' } } : pricing
    }

    if (action === 'createOrder') {
      const user = await getUser(openid)
      const clientRequestId = getClientRequestId(data)
      if (clientRequestId) {
        const existingOrder = (await db.collection('orders').where({ clientOpenid: openid, clientRequestId }).limit(1).get()).data[0]
        if (existingOrder) return { ...sanitizeOrderSecurityFields(existingOrder), savedAddress: null }
      }
      await assertModuleAvailable(getSystemSettings, 'booking')
      if (!safeText(user.phone).trim()) throw new Error('请先绑定手机号')
      const petIds = normalizePetIds(data)
      if (!petIds.length) throw new Error('请选择宠物')
      if (!data.serviceAddress) throw new Error('请选择服务地址')
      if (!data.addressDetail) throw new Error('请填写详细地址')
      if (!data.doorplate) throw new Error('请填写门牌号或入户说明')
      const clientNote = safeText(data.clientNote).trim()
      if (clientNote.length > 300) throw new Error('服务备注最多填写300字')
      if (clientNote && typeof checkTextSecurity === 'function') {
        await checkTextSecurity(openid, clientNote, { scene: 2, label: '服务备注' })
      }
      const addressTextToCheck = [
        data.serviceAddress,
        data.addressDetail,
        data.doorplate,
        data.entryNotes,
        data.orderHomeSecurity && data.orderHomeSecurity.entryNotes,
        data.homeSecurity && data.homeSecurity.entryNotes
      ].filter(Boolean).join(' ').trim()
      if (addressTextToCheck && typeof checkTextSecurity === 'function') {
        await checkTextSecurity(openid, addressTextToCheck, { scene: 1, label: '服务地址及入户说明' })
      }
      const pets = await getClientPetsByIds(openid, petIds)
      const pricing = await calcOrderPricing(data, pets, { openid })
      validateOrderTime({ ...data, durationMinutes: pricing.durationMinutes, endTime: pricing.sessions[pricing.sessions.length - 1].endTime })
      const groupPrepared = await groupBuy.prepare(openid, data, pricing)
      if(groupPrepared)data={...data,city:groupPrepared.community.city||'',serviceAddress:groupPrepared.community.name,addressLatitude:Number(groupPrepared.community.latitude)||0,addressLongitude:Number(groupPrepared.community.longitude)||0}
      const serviceSessions = pricing.sessions
      const primaryPet = pets[0]
      const petSnapshots = pets.map(createPetSnapshot)
      const orderVaccineSummary = createOrderVaccineSummary(petSnapshots)
      const petNames = pets.map((pet) => pet.name || '宠物')
      const petSummary = formatPetSummary(pets)
      const requestedStaff = await getRequestedStaff(data)
      let directDistanceKm = null
      if (requestedStaff && requestedStaff.requestedStaffProfileId) {
        const staffProfileRes = await db.collection('staff_profiles').doc(requestedStaff.requestedStaffProfileId).get().catch(() => ({ data: null }))
        const staffProfile = staffProfileRes && staffProfileRes.data
        if (!staffProfile) throw new Error('指定的宠托师不可用')
        if (staffProfile.acceptDirectOrders === false) {
          throw new Error('该宠托师当前暂不接受指定预约')
        }
        assertStaffCanServeOrderVaccines(staffProfile, pets)
        const rangeCheck = validateDirectStaffServiceRange(staffProfile, data, { isQuote: false })
        directDistanceKm = rangeCheck.dist
        await validateStaffAvailabilityForSessions(staffProfile, serviceSessions)
        const firstSessionStartTs = toTimeValue(serviceSessions[0] && serviceSessions[0].startTime)
        const currentMoment = now()
        const currentTs = (currentMoment instanceof Date ? currentMoment.getTime() : new Date(currentMoment || 0).getTime()) || Date.now()
        if (firstSessionStartTs && firstSessionStartTs < currentTs + 2 * 60 * 60 * 1000 - 60000) {
          throw new Error('指定预约宠托师的订单，服务开始时间至少需在当前时间的2小时后')
        }
      }
      const rawOrderLat = data.addressLatitude !== undefined ? data.addressLatitude : data.latitude
      const rawOrderLng = data.addressLongitude !== undefined ? data.addressLongitude : data.longitude
      let addressLatitude = 0
      let addressLongitude = 0
      if (rawOrderLat !== undefined || rawOrderLng !== undefined) {
        const numLat = Number(rawOrderLat || 0)
        const numLng = Number(rawOrderLng || 0)
        if (!Number.isFinite(numLat) || !Number.isFinite(numLng) || numLat < -90 || numLat > 90 || numLng < -180 || numLng > 180) {
          throw new Error('服务地址经纬度坐标无效')
        }
        addressLatitude = numLat
        addressLongitude = numLng
      }
      const time = now()
      const homeSecurity = normalizeHomeSecurityInput({ ...data, startTime: serviceSessions[0].startTime, endTime: serviceSessions[serviceSessions.length - 1].endTime })
      const checkinRequirements = await resolveCheckinRequirements(pricing.serviceTypes)
      const memberLevels = await getMemberLevels()
      const order = { orderNo: `O${Date.now()}${Math.floor(Math.random() * 1000)}`, clientRequestId, idempotencyKey: clientRequestId || '', clientUserId: user._id, clientOpenid: openid, clientSnapshot: createClientSnapshot(user, memberLevels), contactPhone: safeText(user.phone).trim(), staffUserId: '', staffOpenid: '', staffProfileId: '', ...requestedStaff, distanceFromSitterKm: directDistanceKm, assignmentSource: '', sourceOrderId: data.sourceOrderId || '', petId: primaryPet._id || petIds[0], petIds, petName: petSummary, petNames, petSnapshot: petSnapshots[0], petSnapshots, petSummary, ...orderVaccineSummary, serviceType: pricing.primaryServiceType || pricing.businessServiceTypes[0], serviceTypes: pricing.serviceTypes, serviceLabels: pricing.serviceLabels, serviceSummary: pricing.serviceSummary, city: data.city || '', serviceAddress: data.serviceAddress || '', addressDetail: data.addressDetail || '', doorplate: data.doorplate || '', clientNote, addressLatitude, addressLongitude, orderType: pricing.orderType, serviceStartDate: serviceSessions[0].date, serviceEndDate: serviceSessions[serviceSessions.length - 1].date, sessionCount: serviceSessions.length, serviceSessions, startTime: serviceSessions[0].startTime, endTime: serviceSessions[serviceSessions.length - 1].endTime, durationMinutes: pricing.durationMinutes, petServiceDurations: pricing.petServiceDurations, amount: pricing.amount, discountAmount: pricing.discountAmount || 0, payAmount: pricing.payAmount, couponId: pricing.coupon ? pricing.coupon.couponId : '', couponTemplateId: pricing.coupon ? pricing.coupon.templateId : '', couponName: pricing.coupon ? pricing.coupon.name : '', couponSnapshot: pricing.coupon ? pricing.coupon.snapshot : null, priceSnapshot: pricing.priceSnapshot, paymentStatus: 'unpaid', status: 'pending_pay', isUrgent: false, checkinRequirements, requiredCheckins: checkinRequirements.filter((item) => item.required).map((item) => item.eventType), optionalCheckins: checkinRequirements.filter((item) => !item.required).map((item) => item.eventType), homeSecuritySnapshot: toPublicHomeSecuritySnapshot(homeSecurity), orderHomeSecurity: homeSecurity, lockMethod: homeSecurity.lockMethod, hasDoorLockCode: homeSecurity.hasDoorLockCode, insurancePolicyNo: '', cancelReason: '', refundStatus: '', refundAmount: 0, createdAt: time, updatedAt: time }
      Object.assign(order, await context.resolveOrderCommunity({ ...order,
        ...(!groupPrepared && order.publishMode === 'open' ? { serviceCommunityId: data.serviceCommunityId,
          serviceCommunityApplicationId: data.serviceCommunityApplicationId } : {}) }))
      let savedAddress = null
      if (data.saveAddress === true) {
        savedAddress = await saveUserAddress(openid, user, {
          label: data.addressLabel || '预约地址',
          city: order.city,
          serviceAddress: data.serviceAddress,
          addressDetail: data.addressDetail,
          doorplate: data.doorplate,
          latitude: data.addressLatitude,
          longitude: data.addressLongitude,
          isDefault: true
        })
      }
      const { order: createdOrder, created } = await createOrderWithCouponLock({
        collectionName: 'orders',
        order,
        couponId: order.couponId,
        openid,
        prepareOrder: groupPrepared ? (tx, current, id) => groupBuy.attach(tx, current, id, groupPrepared) : null,
        extraDocuments: [
          {
            collection: 'order_home_security',
            data: {
              clientOpenid: openid,
              ...homeSecurity,
              createdAt: time,
              updatedAt: time
            }
          }
        ]
      })
      if (!created) return { ...sanitizeOrderSecurityFields(createdOrder), savedAddress }
      await appendOrderTimeline(createdOrder._id, 'created', '订单已创建', order.serviceSummary, 'client')
      await appendOrderClientMessage(createdOrder, { eventType: 'created', title: '订单已创建', detail: order.serviceSummary, actorRole: 'client', unreadForClient: false })
      if (order.couponId) {
        await appendOrderTimeline(createdOrder._id, 'coupon_locked', '已使用优惠券', `优惠 ¥${order.discountAmount}`, 'client')
        await appendOrderClientMessage(createdOrder, { eventType: 'coupon_locked', title: '已使用优惠券', detail: `优惠 ¥${order.discountAmount}`, actorRole: 'client', unreadForClient: false })
      }
      return { ...sanitizeOrderSecurityFields(createdOrder), savedAddress }
    }

    async function readAllOrders(where = {}, maxLimit = 2000) {
      const rows = []
      let cursor = ''
      while (rows.length < maxLimit) {
        const condition = { ...where }
        if (cursor && db.command && typeof db.command.gt === 'function') {
          condition._id = db.command.gt(cursor)
        }
        const page = (await db.collection('orders').where(condition).orderBy('_id', 'asc').limit(100).get()).data || []
        rows.push(...page)
        if (page.length < 100) break
        cursor = page[page.length - 1]._id
      }
      return rows
    }

    if (action === 'listOrders') {
      const user = await getUser(openid)
      await expireDueUnacceptedOrders()
      const role = data.role || user.activeRole || 'client'
      const where = role === 'staff' ? { staffOpenid: openid } : { clientOpenid: openid }
      const refundFilter = ['refunding', 'refunded'].includes(data.status) ? data.status : ''

      if (data.status && data.status !== 'all' && !refundFilter) {
        where.status = data.status
      } else if (!refundFilter && data.statusGroup === 'waiting_service') {
        where.status = db.command.in(['assigned', 'on_the_way', 'in_service', 'day_completed'])
      }

      const orderKeyword = safeText(data.orderKeyword || data.keyword || data.orderNo).trim().toLowerCase()
      const startDate = safeText(data.startDate).trim()
      const endDate = safeText(data.endDate).trim()
      const wantsPage = data.page !== undefined || data.pageSize !== undefined

      let pagedOrders = []
      const page = Math.max(1, Number(data.page || 1))
      const pageSize = Math.min(100, Math.max(1, Number(data.pageSize || 10)))
      const offset = (page - 1) * pageSize

      const allCandidates = await readAllOrders(where, 2000)
      let list = allCandidates.filter((order) => !isAdminDeletedOrder(order))
      list.sort((a, b) => toTimeValue(b.createdAt || b.startTime) - toTimeValue(a.createdAt || a.startTime))

      if (orderKeyword) {
        list = list.filter((order) => [
          order._id,
          order.orderNo,
          order.petName,
          order.serviceSummary,
          order.serviceAddress,
          order.staffName,
          order.requestedStaffName
        ].some((val) => safeText(val).toLowerCase().includes(orderKeyword)))
      }

      if (startDate) {
        list = list.filter((order) => {
          const start = beijingDateText(order.serviceStartDate || order.startTime || order.createdAt || '')
          const end = beijingDateText(order.serviceEndDate || order.endTime || start)
          return end >= startDate
        })
      }

      if (endDate) {
        list = list.filter((order) => {
          const start = beijingDateText(order.serviceStartDate || order.startTime || order.createdAt || '')
          return start <= endDate
        })
      }

      if (role === 'client') list = await refreshOrderRefunds(list)
      if (refundFilter) list = list.filter(order => getOrderRefundState(order) === refundFilter)
      else if (data.status && data.status !== 'all') list = list.filter(order => order.status === data.status)

      const total = list.length
      pagedOrders = wantsPage ? list.slice(offset, offset + pageSize) : list

      const levels = await getMemberLevels()
      const userCache = new Map()
      const isStaffOnly = role === 'staff' && !user.roles.includes('admin')
      const enrichedList = (await Promise.all(pagedOrders.map((order) => attachOrderDisplayData(order, levels, userCache)))).map(sanitizeOrderSecurityFields)
      const finalEnriched = isStaffOnly ? enrichedList.map(maskOrderClientContact) : enrichedList

      if (wantsPage) {
        return {
          list: finalEnriched,
          total,
          page,
          pageSize,
          hasMore: offset + pagedOrders.length < total
        }
      }
      return finalEnriched
    }

    if (action === 'getOrderDetail') {
      const orderId = data.id || data.orderId
      const access = await getOrderForAccess(openid, orderId, { allowHistorical: true })
      if (access.order.historicalStaffView) return access.order
      const user = access.user
      const [order] = await refreshOrderRefunds([access.order])
      const levels = await getMemberLevels()
      const displayOrder = await attachOrderDisplayData(order, levels)
      const [earlyStart, securityRes, checkinsRes, tracksRes] = await Promise.all([
        getPendingEarlyStart(orderId).then(async pending => pending || await getApprovedEarlyStart(orderId) || await getLatestEarlyStart(orderId)),
        db.collection('order_home_security').where({ orderId }).limit(1).get(),
        readScopedDocuments('checkin_logs', { orderId }, 'createdAt', 'asc'),
        readScopedDocuments('track_logs', { orderId }, 'recordedAt', 'asc')
      ])
      const activeSession = getActiveServiceSession(order)
      const sessionStartedAt = toTimeValue(order.currentSessionStartedAt || (activeSession && activeSession.startedAt) || order.startedAt)
      const checkinGroups = groupCheckinsByEventType(checkinsRes.filter((item) => {
        if (item.eventType === 'sanitization') return isValidSanitization(item, order)
        if (order.status !== ORDER_STATUS.IN_SERVICE || !sessionStartedAt) return isActiveCheckin(item)
        return isActiveCheckin(item) && checkinMatchesVisit(item, order, sessionStartedAt)
      }))
      const baseCheckinRequirements = Array.isArray(displayOrder.checkinRequirements) && displayOrder.checkinRequirements.length
        ? displayOrder.checkinRequirements
        : (Array.isArray(displayOrder.requiredCheckins) ? displayOrder.requiredCheckins : requiredCheckins(displayOrder.serviceType, displayOrder.serviceTypes)).map((eventType, index) => ({ eventType, label: checkinEventText(eventType), required: true, serviceTypes: displayOrder.serviceTypes || [displayOrder.serviceType], sortOrder: (index + 1) * 10 }))
      const checkinRequirements = baseCheckinRequirements.some((item) => item.eventType === 'pet_beauty_photo')
        ? baseCheckinRequirements
        : baseCheckinRequirements.concat([{ eventType: 'pet_beauty_photo', label: checkinEventText('pet_beauty_photo'), required: false, optional: true, serviceTypes: displayOrder.serviceTypes || [displayOrder.serviceType], sortOrder: 999 }])
      const embeddedSecurity = displayOrder.orderHomeSecurity || displayOrder.homeSecuritySnapshot
      const orderSecurity = (embeddedSecurity?.type || embeddedSecurity?.lockMethod) === 'key'
        ? embeddedSecurity : securityRes.data[0] || embeddedSecurity
      const enrichedRequirements = checkinRequirements.map((item) => {
        const group = checkinGroups[item.eventType] || { count: 0, photos: [] }
        return { ...item, completed: group.count > 0, photoCount: group.count, photos: group.photos }
      })
      const publicSecurity = toPublicOrderHomeSecurity(orderSecurity, order)
      const resultOrder = { ...displayOrder, trackCount: filterTrackPoints(tracksRes).length, checkinPhotoCount: Object.values(checkinGroups).reduce((sum, group) => sum + group.count, 0), checkinRequirements: enrichedRequirements, earlyStartRequest: toEarlyStartView(earlyStart), orderHomeSecurity: publicSecurity, homeSecuritySnapshot: publicSecurity ? toPublicHomeSecuritySnapshot(publicSecurity) : null }
      const requestedRole = safeText(data.role).trim()
      const isStaffView = requestedRole === 'staff' || user.activeRole === 'staff' || (order.clientOpenid !== openid && user.roles.includes('staff'))
      const isPreviousStaff = (Array.isArray(order.previousStaffRecords) && order.previousStaffRecords.some((r) => r.staffOpenid === openid)) || order.originalStaffOpenid === openid
      const isReassignedToOther = Boolean(isPreviousStaff && order.staffOpenid !== openid)
      if (isReassignedToOther) {
        resultOrder.isReassignedToOther = true
        resultOrder.reassignedReason = order.isUrgent ? 'urgent_republish' : 'reassigned'
        resultOrder.reassignNotice = order.isUrgent ? '该订单因超时未履约已被平台转加急派单' : '该订单已被平台改派给其他宠托师'
      }
      const isStaffPreview = isStaffView && (order.status === ORDER_STATUS.PAID || order.staffOpenid !== openid)
      Object.assign(resultOrder, await require('../services/order-group-buy-view')(context).attach(resultOrder))
      delete resultOrder.groupBuyIntent
      delete resultOrder.groupBuyHouseholdKey
      if (isStaffPreview) return maskOrderForStaffPreview(resultOrder)
      if (isStaffView || (!user.roles.includes('admin') && order.clientOpenid !== openid)) return maskOrderClientContact(resultOrder)
      return sanitizeClientTransitFields(resultOrder)
    }

    if (action === 'getOrderProgress') {
      const orderId = data.id || data.orderId
      const access = await getOrderForAccess(openid, orderId)
      const order = access.order
      const isLive = [ORDER_STATUS.ON_THE_WAY, ORDER_STATUS.IN_SERVICE].includes(order.status)
      let liveCheckins = []
      if (isLive) {
        const checkinsRes = await db.collection('checkin_logs')
          .where({ orderId })
          .orderBy('recordedAt', 'desc')
          .limit(20)
          .get()
        liveCheckins = (checkinsRes.data || [])
          .filter(isActiveCheckin)
          .filter((item) => item.mediaFileId)
          .reverse()
      }
      const earlyStart = await getPendingEarlyStart(orderId)
        .then(async pending => pending || await getApprovedEarlyStart(orderId) || await getLatestEarlyStart(orderId))
      const latestCheckin = liveCheckins[liveCheckins.length - 1]
      return {
        id: orderId,
        status: order.status,
        earlyStartRequest: toEarlyStartView(earlyStart),
        trackRevision: Number(order.trackRevision || 0),
        checkinRevision: Number(order.checkinRevision || 0),
        latestCheckinAt: latestCheckin ? (latestCheckin.recordedAt || latestCheckin.createdAt || latestCheckin.serverTime || null) : null,
        liveCheckins,
        activeSessionIndex: Number(order.activeSessionIndex || 0),
        currentSessionStartedAt: order.currentSessionStartedAt || '',
        serviceStarted: order.status === ORDER_STATUS.IN_SERVICE
      }
    }

    if (action === 'prepareRebook') {
      const { order } = await requireClientOrder(openid, data.orderId, '无权再次预约')
      let publishMode = order.publishMode === 'direct' ? 'direct' : 'open'
      let staffProfileId = order.requestedStaffProfileId || order.staffProfileId || ''
      if (publishMode === 'direct' && staffProfileId) {
        try {
          const settings = await getSystemSettings().catch(() => ({}))
          const profileRes = await db.collection('staff_profiles').doc(staffProfileId).get()
          if (!profileRes.data || !canTakeOrders(profileRes.data, settings.staffDeposit)) {
            publishMode = 'open'
            staffProfileId = ''
          }
        } catch (error) {
          publishMode = 'open'
          staffProfileId = ''
        }
      }
      return {
        sourceOrderId: order._id,
        petId: order.petId,
        petIds: Array.isArray(order.petIds) && order.petIds.length ? order.petIds : [order.petId].filter(Boolean),
        serviceType: order.serviceType,
        serviceTypes: order.serviceTypes || [order.serviceType],
        serviceAddress: order.serviceAddress || '',
        city: order.city || '',
        addressDetail: order.addressDetail || '',
        doorplate: order.doorplate || '',
        addressLatitude: Number(order.addressLatitude || 0),
        addressLongitude: Number(order.addressLongitude || 0),
        durationMinutes: Number(order.durationMinutes || 60),
        petServiceDurations: Array.isArray(order.petServiceDurations) ? order.petServiceDurations : (order.priceSnapshot && Array.isArray(order.priceSnapshot.petServiceDurations) ? order.priceSnapshot.petServiceDurations : []),
        publishMode,
        staffGenderRequirement: normalizeStaffGenderRequirement(order.staffGenderRequirement),
        staffProfileId,
        ...(publishMode === 'open' ? await context.prepareRebookCommunity(order) : {})
      }
    }

    if (action === 'getOrderTimeline') {
      await getOrderForAccess(openid, data.orderId)
      return readScopedDocuments('order_timeline', { orderId: data.orderId }, 'createdAt', 'asc')
    }

    if (action === 'getOrderReview') {
      await getOrderForAccess(openid, data.orderId)
      const res = await db.collection('service_reviews').where({ orderId: data.orderId, status: 'visible' }).limit(1).get()
      return res.data[0] || null
    }

    if (action === 'createReview') {
      const { user, order } = await requireClientOrder(openid, data.orderId, '仅宠物主可评价')
      if (order.status !== 'completed') throw new Error('订单完成后才可评价')
      if (['refunding', 'refunded'].includes(order.paymentStatus) || order.completionRewardsRevokedAt || order.refundStatus === 'full_refunded') throw new Error('退款处理中或已全额退款的订单不可新增评价')
      if (order.reviewedAt) throw new Error('该订单已评价')
      const existing = await db.collection('service_reviews').where({ orderId: data.orderId }).limit(1).get()
      if (existing.data && existing.data[0]) throw new Error('该订单已评价')
      const rating = Math.min(Math.max(Number(data.rating || 5), 1), 5)
      const tags = Array.isArray(data.tags) ? data.tags.slice(0, 8) : []
      const content = safeText(data.content || '').trim()
      if (content.length > 500) throw new Error('评价内容不能超过 500 字')
      const reviewText = [content, ...tags].filter(Boolean).join(' ')
      if (reviewText) {
        await checkTextSecurity(openid, reviewText, { scene: 2, label: '评价内容' })
      }
      const time = now()
      const enrichedUser = await enrichUserMemberLevel(user)
      const reviewId = `review_${data.orderId}`
      const review = {
        _id: reviewId,
        orderId: data.orderId,
        clientUserId: user._id,
        clientOpenid: openid,
        clientName: user.nickname || '',
        clientAvatarUrl: user.avatarUrl || '',
        memberLevelName: enrichedUser.memberLevelName || '普通会员',
        badgeTag: enrichedUser.badgeTag || 'V1',
        badgeStyle: enrichedUser.badgeStyle || 'gold',
        nameColor: enrichedUser.nameColor || '',
        nameEffect: enrichedUser.nameEffect || '',
        staffUserId: order.staffUserId || '',
        staffOpenid: order.staffOpenid || '',
        staffProfileId: order.staffProfileId || '',
        rating,
        tags,
        content,
        status: 'visible',
        createdAt: time,
        updatedAt: time
      }
      await db.runTransaction(async (tx) => {
        const currentOrder = (await tx.collection('orders').doc(data.orderId).get().catch(() => ({ data: null }))).data
        if (!currentOrder || currentOrder.clientOpenid !== openid) throw new Error('仅宠物主可评价')
        if (currentOrder.status !== 'completed') throw new Error('订单完成后才可评价')
        if (['refunding', 'refunded'].includes(currentOrder.paymentStatus) || currentOrder.completionRewardsRevokedAt || currentOrder.refundStatus === 'full_refunded') throw new Error('退款处理中或已全额退款的订单不可新增评价')
        if (currentOrder.reviewedAt) throw new Error('该订单已评价')
        let docCheck = null
        try {
          docCheck = (await tx.collection('service_reviews').doc(reviewId).get()).data
        } catch (e) {
          docCheck = null
        }
        if (docCheck) throw new Error('该订单已评价')
        const { _id, ...reviewData } = review
        await tx.collection('service_reviews').doc(reviewId).set({ data: reviewData })
        await tx.collection('orders').doc(data.orderId).update({ data: { reviewedAt: time, updatedAt: time } })
        await addPoints(openid, user._id, 10, 'order_review', data.orderId, '评价订单 +10 积分', { applyMultiplier: true, baseDelta: 10, transaction: tx })
      })
      await updateStaffRatingStats(order.staffProfileId, time)
      await appendOrderTimeline(data.orderId, 'reviewed', '宠物主已评价', `${rating}星评价`, 'client')
      return review
    }

    if (action === 'getCancelQuote') {
      const { order } = await requireClientOrder(openid, data.orderId, '无权取消订单')
      return getCancelQuoteForOrder(order)
    }

    if (action === 'cancelOrder') {
      const clientRequestId = getClientRequestId(data)
      const { order } = await requireClientOrder(openid, data.orderId, '无权取消订单')
      if (order.status === 'cancelled' || (order.status === 'refunded' && order.cancelledAt)) {
        return { orderId: data.orderId, status: 'cancelled', refundStatus: order.refundStatus || '',
          refundAmount: Number(order.refundAmount || 0), refundNo: order.refundNo || '' }
      }
      const reason = safeText(data.reason).trim()
      if (reason.length > 200) throw new Error('取消原因不能超过 200 字')
      if (reason && typeof checkTextSecurity === 'function') {
        await checkTextSecurity(openid, reason, { scene: 2, label: '订单取消原因' })
      }
      if (order.status === 'pending_pay') {
        if ((order.groupBuyId || order.source === 'community_groupbuy') && (order.groupBuyStatus === 'formed' || order.groupBuyFormed === true)) {
          throw new Error('同小区特惠拼单已全员成团锁定，暂不支持单方面自主取消，如遇紧急情况请联系官方客服处理')
        }
        const cancelled = await cancelUnpaidOrder(order, { reason: reason || '宠物主取消', actorRole: 'client' })
        if (!cancelled) throw new Error('支付或订单状态已更新，请刷新后重新取消')
        return { orderId: data.orderId, status: 'cancelled', refundAmount: 0, refundStatus: '', refundNo: '' }
      }
      assertOrderTransition(order.status, ORDER_STATUS.CANCELLED, '订单状态不可取消')
      const quote = getCancelQuoteForOrder(order)
      if (!quote.canCancel || quote.needsNegotiation) throw new Error(quote.needsNegotiation ? '指定订单临期取消需平台协商，请联系客服或发起售后' : quote.ruleText)
      if (order.paymentStatus === 'refunding' || (quote.refundAmount > 0 && order.paymentStatus !== 'paid')) throw new Error('订单支付或退款状态已变化，请刷新后重试')
      const time = now()
      const update = { status: 'cancelled', homeSecurityCleanupPending: true, cancelReason: reason || '', refundStatus: quote.refundStatus, refundAmount: quote.refundAmount, canceledAt: time, updatedAt: time }
      // Recheck the quote and settle the ledger in the same transaction as
      // cancellation/refund reservation, before calling the payment gateway.
      const prepareCancellation = async (tx, current, metadata = {}) => {
        if (!current || current.status !== order.status || current.staffOpenid !== order.staffOpenid ||
            current.clientOpenid !== openid) throw new Error('订单状态已变化，请刷新后重新取消')
        if (current.paymentStatus !== order.paymentStatus || current.paymentStatus === 'refunding') {
          throw new Error('订单支付或退款状态已变化，请刷新后重试')
        }
        const latestQuote = getCancelQuoteForOrder(current)
        if (!latestQuote.canCancel || latestQuote.needsNegotiation || latestQuote.refundAmount !== quote.refundAmount ||
            JSON.stringify(current.serviceSessions || []) !== JSON.stringify(order.serviceSessions || [])) {
          throw new Error('服务场次或退款金额已变化，请刷新后重新取消')
        }
        const retainedCents = Math.round(Number(current.payAmount || 0) * 100) -
          Math.round(Number(current.refundedAmount || 0) * 100) - Math.round(latestQuote.refundAmount * 100)
        if (!latestQuote.isMultiDayPartialCancel && (!current.staffOpenid || retainedCents <= 0)) return {}
        // A terminal gateway failure still leaves the cancelled visits owed to
        // the client. Hold settlement until a replacement refund succeeds.
        const cancellationEarningHoldId = metadata.refundId ? `cancelled_service_${data.orderId}` : ''
        if (current.staffOpenid && typeof ensureStaffEarning === 'function') {
          const existing = (await tx.collection('staff_earnings').where({ orderId: data.orderId }).limit(1).get()).data?.[0]
          if (!existing || current.sessionSettlementVersion === 1) {
            await ensureStaffEarning({ ...current, _id: data.orderId }, time, {
              transaction: tx, includeUnservedSessions: current.sessionSettlementVersion === 1,
              pendingRefundIds: metadata.refundId ? [metadata.refundId, cancellationEarningHoldId] : [],
              reason: '订单取消，按退款流水结算已履约服务及违约金收益'
            })
          }
        }
        return {
          ...(current.sessionSettlementVersion === 1 && latestQuote.sessionRefunds ? { cancellationSessionRefunds: latestQuote.sessionRefunds } : {}),
          ...(cancellationEarningHoldId ? { cancellationEarningHoldId, cancellationRefundAmount: latestQuote.refundAmount,
            cancellationRefundTargetAmount: (Math.round(Number(current.refundedAmount || 0) * 100) + Math.round(latestQuote.refundAmount * 100)) / 100 } : {}),
          serviceSessions: (current.serviceSessions || []).map(session =>
            ['completed', 'cancelled'].includes(session.status) ? session : { ...session, status: 'cancelled', cancelledAt: time })
        }
      }
      let refund = null
      if (order.paymentStatus === 'paid' && quote.refundAmount > 0) {
        refund = await createRefundForOrder(order, quote.refundAmount, reason || '宠物主取消', 'client_cancel', openid, clientRequestId, {
          cancelStatus: 'cancelled', beforeReserve: prepareCancellation
        })
        update.paymentStatus = 'refunding'
        update.refundNo = refund.refundNo
      }
      if (!refund) {
        await db.runTransaction(async tx => {
          const current = (await tx.collection('orders').doc(data.orderId).get()).data
          const patch = await prepareCancellation(tx, current)
          await tx.collection('orders').doc(data.orderId).update({ data: { ...update, ...patch,
            ...(Number(current.refundAmount || current.refundedAmount || 0) > 0 ? {
              refundAmount: current.refundAmount ?? current.refundedAmount,
              refundStatus: current.refundStatus || quote.refundStatus
            } : {}), cancelledAt: time } })
          // A zero-cent refund does not mean the coupon was unused. Only an
          // entirely cancelled free order restores it, in this transaction.
          if (current.couponId && Number(current.payAmount || 0) === 0 && !quote.isMultiDayPartialCancel) {
            if (typeof restoreOrderCoupon === 'function') {
              await restoreOrderCoupon(current.couponId, data.orderId, tx)
            } else {
              const couponRes = await tx.collection('user_coupons').doc(current.couponId).get()
              const coupon = couponRes && couponRes.data
              if (coupon && ['locked', 'used'].includes(coupon.status) &&
                  (coupon.usedOrderId === data.orderId || coupon.lockedOrderId === data.orderId)) {
                await tx.collection('user_coupons').doc(current.couponId).update({
                  data: { status: 'available', lockedOrderId: '', lockedAt: null, usedOrderId: '', usedAt: null, updatedAt: time }
                })
              }
            }
          }
        })
      }
      const refundOrder = (await db.collection('orders').doc(data.orderId).get()).data
      const cancelledOrder = refundOrder || { ...order, _id: data.orderId, ...update }
      if (typeof destroyOrderHomeSecuritySecrets === 'function') {
        await destroyOrderHomeSecuritySecrets(data.orderId, {
          reason: 'order_cancelled',
          actor: 'client',
          time
        }).catch(() => {})
      }
      await appendOrderTimeline(data.orderId, 'cancelled', '订单已取消', `${quote.ruleText}，预计退款 ¥${quote.refundAmount}`, 'client')
      await appendOrderClientMessage(cancelledOrder, { eventType: 'cancelled', title: '订单已取消', detail: `${quote.ruleText}，预计退款 ¥${quote.refundAmount}`, actorRole: 'client', unreadForClient: false })
      if (order.staffOpenid && typeof appendOrderStaffMessage === 'function') {
        await appendOrderStaffMessage(cancelledOrder, {
          eventType: 'cancelled',
          title: quote.isMultiDayPartialCancel ? '客户已取消后续未履约服务' : '订单已取消',
          detail: quote.isMultiDayPartialCancel ? `客户取消了后续未履约服务。${quote.ruleText}` : '客户已取消预约。',
          actorRole: 'system'
        }).catch(() => {})
      }
      const cancellationDetail = {
        statusText: '已取消',
        cancelReason: reason || '宠物主取消订单',
        refundAmount: quote.refundAmount,
        cancelledAt: time
      }
      await notifyOrder(order.clientOpenid, 'orderCancelled', cancelledOrder, cancellationDetail, 'client', `order_cancelled:client:${data.orderId}:${clientRequestId}`).catch(error => console.error('[cancelOrder] client notification error:', error.message))
      if (order.staffOpenid) {
        await notifyOrder(order.staffOpenid, 'orderCancelled', cancelledOrder, cancellationDetail, 'staff', `order_cancelled:staff:${data.orderId}:${clientRequestId}`).catch(error => console.error('[cancelOrder] staff notification error:', error.message))
      }
      if (refund) {
        const refundTimeline = refund.status === 'success'
          ? { type: 'refund_success', title: '退款成功' }
          : refund.status === 'failed'
            ? { type: 'refund_failed', title: '退款失败' }
            : { type: 'refund_processing', title: '退款处理中' }
        await appendOrderTimeline(data.orderId, refundTimeline.type, refundTimeline.title, `退款金额 ¥${quote.refundAmount}`, 'system')
      }
      if (order.groupBuyId || order.source === 'community_groupbuy') {
        const groupBuy = require('../services/playground-group-buy')(context)
        if (typeof groupBuy.onOrderCancelled === 'function') {
          await groupBuy.onOrderCancelled(data.orderId, order.groupBuyId).catch((e) => console.error('[cancelOrder] sync group buy error:', e))
        }
      }
      return { orderId: data.orderId, status: 'cancelled', refundStatus: cancelledOrder.refundStatus,
        refundAmount: quote.refundAmount, refundNo: refund ? refund.refundNo : '' }
    }

    if (action === 'requestEarlyStart') {
      const { user, order } = await requireStaffOrder(openid, data.id || data.orderId, '不是该订单员工')
      if (!['assigned', 'on_the_way', 'in_service', 'day_completed'].includes(order.status)) throw new Error('当前订单不可申请提前开始')
      if (!isBeforeServiceStart(order)) throw new Error('已到预约时间，无需申请提前开始')
      const existing = await getPendingEarlyStart(order._id)
      if (existing) return toEarlyStartView(existing)
      const time = now()
      const reason = safeText(data.reason).trim() || '宠护师已到达，申请提前开始服务'
      if (reason && typeof checkTextSecurity === 'function') {
        await checkTextSecurity(openid, reason, { scene: 2, label: '提前开始申请原因' })
      }
      const request = {
        orderId: order._id,
        orderNo: order.orderNo || '',
        clientOpenid: order.clientOpenid,
        staffOpenid: openid,
        staffUserId: user._id,
        ...getEarlyStartScope(order),
        status: 'pending',
        reason,
        createdAt: time,
        updatedAt: time
      }
      const created = await db.collection('order_early_start_requests').add({ data: request })
      await appendOrderTimeline(order._id, 'early_start_requested', '宠护师申请提前开始', request.reason, 'staff')
      await appendOrderClientMessage(order, { eventType: 'early_start_requested', title: '宠护师申请提前开始', detail: request.reason, actorRole: 'staff' })
      await notifyOrder(order.clientOpenid, 'serviceProgress', order, {
        statusText: '待确认提前开始',
        tip: '宠护师已到达，申请提前开始服务，请点击确认'
      }, 'client')
      return toEarlyStartView({ _id: created._id, ...request })
    }

    if (action === 'approveEarlyStart' || action === 'rejectEarlyStart') {
      const { order } = await requireClientOrder(openid, data.id || data.orderId, '仅宠物主可处理提前开始申请')
      const request = await getPendingEarlyStart(order._id)
      if (!request) throw new Error('暂无待处理的提前开始申请')
      const approved = action === 'approveEarlyStart'
      const time = now()
      const clientRemark = safeText(data.remark).trim()
      if (clientRemark && typeof checkTextSecurity === 'function') {
        await checkTextSecurity(openid, clientRemark, { scene: 2, label: '提前开始审核备注' })
      }
      const update = { status: approved ? 'approved' : 'rejected', clientRemark, updatedAt: time }
      if (approved) update.approvedAt = time
      else update.rejectedAt = time
      await db.runTransaction(async tx => {
        const currentOrder = (await tx.collection('orders').doc(order._id).get()).data
        const current = (await tx.collection('order_early_start_requests').doc(request._id).get()).data
        const scope = getEarlyStartScope(currentOrder)
        if (!current || current.status !== 'pending' || !['assigned', 'on_the_way', 'day_completed', 'in_service'].includes(currentOrder.status) ||
            currentOrder.clientOpenid !== openid || Object.keys(scope).some(key => current[key] !== scope[key])) {
          throw new Error('服务场次或宠托师已变化，请刷新后重新申请')
        }
        await tx.collection('order_early_start_requests').doc(request._id).update({ data: update })
      })
      await appendOrderTimeline(order._id, approved ? 'early_start_approved' : 'early_start_rejected', approved ? '宠物主已同意提前开始' : '宠物主已拒绝提前开始', update.clientRemark, 'client')
      await appendOrderStaffMessage(order, {
        eventType: approved ? 'early_start_approved' : 'early_start_rejected',
        title: approved ? '宠物主已同意提前开始' : '宠物主已拒绝提前开始',
        detail: approved ? '宠物主已同意提前开始服务，现在可以开始服务。' : '宠物主已拒绝提前开始服务，请按预约时间开始。',
        actorRole: 'client',
        idempotencyKey: makeIdempotencyKey('order_staff_message', order._id, approved ? 'early_start_approved' : 'early_start_rejected', request._id)
      })
      await notifyOrder(order.staffOpenid, 'serviceProgress', order, {
        statusText: approved ? '已同意提前开始' : '已拒绝提前开始',
        tip: approved ? '宠物主已同意提前开始服务，可以开始服务' : '宠物主已拒绝提前开始服务，请按原约定时间开始'
      }, 'staff')
      return toEarlyStartView({ ...request, ...update })
    }

    if (action === 'getEarlyStartStatus') {
      await getOrderForAccess(openid, data.id || data.orderId)
      const request = await getPendingEarlyStart(data.id || data.orderId) || await getApprovedEarlyStart(data.id || data.orderId) || await getLatestEarlyStart(data.id || data.orderId)
      return toEarlyStartView(request)
    }

    if (action === 'getActiveService') {
      const user = await getUser(openid)
      if (!user.roles.includes('staff')) return null
      const active = await findActiveStaffService(openid)
      if (!active) return null
      return {
        orderId: active._id,
        orderNo: active.orderNo || '',
        petName: active.petName || '',
        serviceSummary: active.serviceSummary || '',
        currentSessionStartedAt: active.currentSessionStartedAt || active.startedAt || '',
        activeSessionIndex: active.activeSessionIndex || 1,
        sessionCount: active.sessionCount || normalizeServiceSessions(active).length || 1
      }
    }

    if (action === 'checkServiceTimeReadyForCheckin') {
      const { order } = await requireStaffOrder(openid, data.id || data.orderId, '不是该订单员工')
      if (![ORDER_STATUS.ASSIGNED, ORDER_STATUS.ON_THE_WAY, ORDER_STATUS.DAY_COMPLETED].includes(order.status)) throw new Error('当前订单状态不可进行服务前打卡')
      const time = now()
      const session = getNextPendingServiceSession({ ...order, _id: data.id || data.orderId }, time)
      if (!session) throw new Error('暂无可开始的当天服务任务')
      if (!(await canStartOrderSession({ ...order, _id: data.id || data.orderId }, session, time))) throw new Error('服务时间未到，可申请提前开始')
      return { canStart: true, session }
    }

    if (action === 'checkStartServiceReadiness') {
      const { order } = await requireStaffOrder(openid, data.id, '不是该订单员工')
      const time = now()
      const readiness = {
        canStart: true,
        issues: [],
        order: { id: data.id, status: order.status }
      }

      // 检查订单状态
      if (order.status === 'in_service') {
        readiness.canStart = false
        readiness.issues.push({ type: 'already_started', message: '服务已开始' })
        return readiness
      }

      if (![ORDER_STATUS.ASSIGNED, ORDER_STATUS.ON_THE_WAY, ORDER_STATUS.DAY_COMPLETED].includes(order.status)) {
        readiness.canStart = false
        readiness.issues.push({ type: 'wrong_status', message: '订单状态不可开始' })
        return readiness
      }

      const activeConflict = await findActiveStaffService(openid, data.id)
      if (activeConflict) {
        readiness.canStart = false
        readiness.issues.push({ type: 'active_service_conflict', message: '当前已有订单正在服务中，请先完成该订单后再开始新的服务', orderId: activeConflict._id, orderNo: activeConflict.orderNo || '', petName: activeConflict.petName || '' })
        return readiness
      }

      const currentSession = getNextPendingServiceSession({ ...order, _id: data.id }, time)
      if (!currentSession) {
        readiness.canStart = false
        readiness.issues.push({ type: 'no_session', message: '暂无可开始的当天服务任务' })
        return readiness
      }

      // 检查服务时间
      if (!(await canStartOrderSession({ ...order, _id: data.id }, currentSession, time))) {
        readiness.canStart = false
        readiness.issues.push({ type: 'time_not_ready', message: '服务时间未到，可申请提前开始' })
      }

      // 检查位置
      const currentLat = Number(data.currentLatitude)
      const currentLng = Number(data.currentLongitude)
      if (!hasCoordinate(currentLat, currentLng)) {
        readiness.canStart = false
        readiness.issues.push({ type: 'no_location', message: '请允许获取当前位置' })
      } else {
        const orderLat = Number(order.serviceLatitude || order.addressLatitude || 0)
        const orderLng = Number(order.serviceLongitude || order.addressLongitude || 0)
        if (hasCoordinate(orderLat, orderLng)) {
          const distanceToService = calcDistanceKm(currentLat, currentLng, orderLat, orderLng)
          const maxStartDistanceKm = 0.5
          if (distanceToService !== null && distanceToService > maxStartDistanceKm) {
            readiness.canStart = false
            readiness.issues.push({
              type: 'too_far',
              message: `请到达服务地址附近再开始服务（当前距离约 ${formatDistance(distanceToService)}）`,
              distance: distanceToService
            })
          }
        }
      }

      // 检查消毒打卡
      if (requiresSanitization(order)) {
        try {
          await requireSanitizationEvidence({ ...order, _id: data.id }, time)
        } catch (error) {
          readiness.canStart = false
          readiness.issues.push({
            type: 'missing_sanitization',
            message: error.message || '请先完成消毒拍照打卡'
          })
        }
      }

      return readiness
    }

    if (action === 'departForService') {
      const { user, order } = await requireStaffOrder(openid, data.id || data.orderId, '不是该订单员工')
      if (!['assigned', 'day_completed', 'on_the_way'].includes(order.status)) {
        throw new Error('当前订单状态不可出发前往')
      }
      const time = now()
      const currentLat = Number(data.currentLatitude || data.latitude || 0)
      const currentLng = Number(data.currentLongitude || data.longitude || 0)
      const orderLat = Number(order.serviceLatitude || order.addressLatitude || 0)
      const orderLng = Number(order.serviceLongitude || order.addressLongitude || 0)

      let distanceKm = null
      let estimatedTravelMinutes = 15
      if (hasCoordinate(currentLat, currentLng) && hasCoordinate(orderLat, orderLng)) {
        distanceKm = calcDistanceKm(currentLat, currentLng, orderLat, orderLng)
        if (distanceKm !== null && !isNaN(distanceKm)) {
          estimatedTravelMinutes = Math.max(Math.ceil(distanceKm * 2.4 + 3), 3)
        }
      }
      const estimatedArrivalTime = new Date(time.getTime() + estimatedTravelMinutes * 60 * 1000)
      const isProximity = (distanceKm !== null && distanceKm <= 1.0) || estimatedTravelMinutes <= 10

      const departureSession = getNextPendingServiceSession(order, time)
      if (!departureSession) throw new Error('所有服务场次均已完成或取消，不可再次出发')
      const departureKey = makeIdempotencyKey('staff_departure', order._id, order.staffOpenid, String(departureSession.index), departureSession.startTime)
      const departureDetail = { appointmentTime: departureSession.startTime, departedAt: time, staffName: order.staffName || user.realName || user.name || user.nickname || '宠托师' }
      const updateData = {
        status: ORDER_STATUS.ON_THE_WAY,
        departedAt: time,
        departureSessionIndex: departureSession.index,
        departureLocation: hasCoordinate(currentLat, currentLng) ? { latitude: currentLat, longitude: currentLng } : null,
        currentLocation: hasCoordinate(currentLat, currentLng) ? { latitude: currentLat, longitude: currentLng, updatedAt: time } : null,
        distanceFromDestinationKm: distanceKm !== null ? Number(distanceKm.toFixed(2)) : null,
        travelDistanceKm: distanceKm !== null ? Number(distanceKm.toFixed(2)) : null,
        estimatedTravelMinutes,
        travelEtaMinutes: estimatedTravelMinutes,
        estimatedArrivalTime,
        travelDeparted: true,
        radarProximityNotified: isProximity,
        updatedAt: time
      }

      let triggerRadar = false
      if (isProximity && !order.radarApproachingNotified) {
        updateData.radarApproachingNotified = true
        updateData.radarApproachingNotifiedAt = time
        triggerRadar = true
      }

      const departure = await db.runTransaction(async tx => {
        const latest = (await tx.collection('orders').doc(order._id).get()).data
        if (!latest || latest.staffOpenid !== openid) throw new Error('订单指派已变化，请刷新后重试')
        const latestSession = getNextPendingServiceSession(latest, time)
        if (!latestSession) throw new Error('所有服务场次均已完成或取消，不可再次出发')
        if (latest.status === ORDER_STATUS.ON_THE_WAY) return { repeated: true, order: latest }
        if (!['assigned', 'day_completed'].includes(latest.status)) throw new Error('当前订单状态不可出发前往')
        if (latestSession.index !== departureSession.index || latestSession.startTime !== departureSession.startTime) throw new Error('服务场次已变化，请刷新后重试')
        const nextOrder = { ...latest, ...updateData }
        await tx.collection('orders').doc(order._id).update({ data: updateData })
        await enqueueOrderNotification(tx, latest.clientOpenid, 'staffDeparture', nextOrder, departureDetail, 'client', departureKey)

        const updatedSiblings = []
        if (latest.groupBuyId) {
          const siblings = await readDocuments(tx, db.command, 'orders', {
            groupBuyId: latest.groupBuyId,
            staffOpenid: openid,
            status: db.command.in(['assigned', 'day_completed'])
          })
          const validSiblings = siblings.filter(s => s._id !== latest._id)
          for (const sib of validSiblings) {
            const sibSession = getNextPendingServiceSession(sib, time)
            if (!sibSession) continue
            const sibKey = makeIdempotencyKey('staff_departure', sib._id, sib.staffOpenid, String(sibSession.index), sibSession.startTime)
            const sibDetail = { appointmentTime: sibSession.startTime, departedAt: time, staffName: sib.staffName || user.realName || user.name || user.nickname || '宠托师' }
            const sibUpdate = {
              status: ORDER_STATUS.ON_THE_WAY,
              departedAt: time,
              departureSessionIndex: sibSession.index,
              departureLocation: hasCoordinate(currentLat, currentLng) ? { latitude: currentLat, longitude: currentLng } : null,
              currentLocation: hasCoordinate(currentLat, currentLng) ? { latitude: currentLat, longitude: currentLng, updatedAt: time } : null,
              distanceFromDestinationKm: distanceKm !== null ? Number(distanceKm.toFixed(2)) : null,
              travelDistanceKm: distanceKm !== null ? Number(distanceKm.toFixed(2)) : null,
              estimatedTravelMinutes,
              travelEtaMinutes: estimatedTravelMinutes,
              estimatedArrivalTime,
              travelDeparted: true,
              radarProximityNotified: isProximity,
              updatedAt: time
            }
            let sibTriggerRadar = false
            if (isProximity && !sib.radarApproachingNotified) {
              sibUpdate.radarApproachingNotified = true
              sibUpdate.radarApproachingNotifiedAt = time
              sibTriggerRadar = true
            }
            await tx.collection('orders').doc(sib._id).update({ data: sibUpdate })
            await enqueueOrderNotification(tx, sib.clientOpenid, 'staffDeparture', { ...sib, ...sibUpdate }, sibDetail, 'client', sibKey)
            updatedSiblings.push({
              order: { ...sib, ...sibUpdate },
              detail: sibDetail,
              key: sibKey,
              triggerRadar: sibTriggerRadar
            })
          }
        }

        return { repeated: false, order: nextOrder, updatedSiblings }
      })
      const updatedOrder = departure.order
      if (departure.repeated) return {
        orderId: order._id, status: updatedOrder.status,
        estimatedTravelMinutes: updatedOrder.estimatedTravelMinutes, travelEtaMinutes: updatedOrder.travelEtaMinutes,
        estimatedArrivalTime: updatedOrder.estimatedArrivalTime,
        distanceFromDestinationKm: updatedOrder.distanceFromDestinationKm, travelDistanceKm: updatedOrder.travelDistanceKm,
        triggerRadar: false, radarProximityNotified: updatedOrder.radarProximityNotified
      }
      await notifyOrder(updatedOrder.clientOpenid, 'staffDeparture', updatedOrder, departureDetail, 'client', departureKey)

      const distStr = distanceKm !== null ? `，距目的地约 ${distanceKm.toFixed(1)} km` : ''
      await appendOrderTimeline(order._id, 'on_the_way', '宠托师已出发前往服务地点', `预计 ${estimatedTravelMinutes} 分钟后到达${distStr}。`, 'staff')
      await appendOrderClientMessage(updatedOrder, {
        eventType: 'on_the_way',
        title: '宠托师已出发',
        detail: `宠托师已在前往服务地点的路上，预计 ${estimatedTravelMinutes} 分钟后到达您家。`,
        actorRole: 'staff'
      })

      if (triggerRadar) {
        await appendOrderTimeline(order._id, 'radar_approaching', '宠托师临近到家提醒', '时空雷达：宠托师距离您家约 1 公里内，预计 10 分钟内到达。', 'system')
        await appendOrderClientMessage(updatedOrder, {
          eventType: 'radar_proximity',
          title: '【时空雷达】宠托师即将到达',
          detail: '宠托师已在路上，预计10分钟后到达您家，请注意门铃/电话，提前安抚毛孩子。',
          actorRole: 'system',
          unreadForClient: true
        })
        await notifyOrder(order.clientOpenid, 'serviceProgress', updatedOrder, {
          statusText: '宠托师即将到达',
          tip: '宠托师已在路上，预计10分钟后到达您家'
        }, 'client').catch(() => {})
      }

      if (Array.isArray(departure.updatedSiblings)) {
        for (const sibItem of departure.updatedSiblings) {
          const sibOrder = sibItem.order
          await notifyOrder(sibOrder.clientOpenid, 'staffDeparture', sibOrder, sibItem.detail, 'client', sibItem.key).catch(() => {})
          await appendOrderTimeline(sibOrder._id, 'on_the_way', '宠托师已出发前往服务地点', `预计 ${estimatedTravelMinutes} 分钟后到达${distStr}。`, 'staff').catch(() => {})
          await appendOrderClientMessage(sibOrder, {
            eventType: 'on_the_way',
            title: '宠托师已出发',
            detail: `宠托师已在前往服务地点的路上，预计 ${estimatedTravelMinutes} 分钟后到达您家。`,
            actorRole: 'staff'
          }).catch(() => {})

          if (sibItem.triggerRadar) {
            await appendOrderTimeline(sibOrder._id, 'radar_approaching', '宠托师临近到家提醒', '时空雷达：宠托师距离您家约 1 公里内，预计 10 分钟内到达。', 'system').catch(() => {})
            await appendOrderClientMessage(sibOrder, {
              eventType: 'radar_proximity',
              title: '【时空雷达】宠托师即将到达',
              detail: '宠托师已在路上，预计10分钟后到达您家，请注意门铃/电话，提前安抚毛孩子。',
              actorRole: 'system',
              unreadForClient: true
            }).catch(() => {})
            await notifyOrder(sibOrder.clientOpenid, 'serviceProgress', sibOrder, {
              statusText: '宠托师即将到达',
              tip: '宠托师已在路上，预计10分钟后到达您家'
            }, 'client').catch(() => {})
          }
        }
      }

      return {
        orderId: order._id,
        status: ORDER_STATUS.ON_THE_WAY,
        estimatedTravelMinutes,
        travelEtaMinutes: estimatedTravelMinutes,
        estimatedArrivalTime,
        distanceFromDestinationKm: distanceKm !== null ? Number(distanceKm.toFixed(2)) : null,
        travelDistanceKm: distanceKm !== null ? Number(distanceKm.toFixed(2)) : null,
        triggerRadar,
        radarProximityNotified: isProximity
      }
    }

    if (action === 'updateTravelLocation') {
      const { user, order } = await requireStaffOrder(openid, data.id || data.orderId, '不是该订单员工')
      if (order.status !== ORDER_STATUS.ON_THE_WAY) {
        return { updated: false, reason: '订单非前往中状态' }
      }
      const time = now()
      const currentLat = Number(data.currentLatitude || data.latitude || 0)
      const currentLng = Number(data.currentLongitude || data.longitude || 0)
      const orderLat = Number(order.serviceLatitude || order.addressLatitude || 0)
      const orderLng = Number(order.serviceLongitude || order.addressLongitude || 0)

      if (!hasCoordinate(currentLat, currentLng)) return { updated: false }
      let distanceKm = null
      let estimatedTravelMinutes = order.estimatedTravelMinutes || 10
      if (hasCoordinate(orderLat, orderLng)) {
        distanceKm = calcDistanceKm(currentLat, currentLng, orderLat, orderLng)
        if (distanceKm !== null && !isNaN(distanceKm)) {
          estimatedTravelMinutes = Math.max(Math.ceil(distanceKm * 2.4 + 2), 2)
        }
      }
      const estimatedArrivalTime = new Date(time.getTime() + estimatedTravelMinutes * 60 * 1000)
      const isProximity = (distanceKm !== null && distanceKm <= 1.0) || estimatedTravelMinutes <= 10

      const updateData = {
        currentLocation: { latitude: currentLat, longitude: currentLng, updatedAt: time },
        distanceFromDestinationKm: distanceKm !== null ? Number(distanceKm.toFixed(2)) : null,
        estimatedTravelMinutes,
        estimatedArrivalTime,
        updatedAt: time
      }

      let triggerRadar = false
      if (isProximity && !order.radarApproachingNotified) {
        updateData.radarApproachingNotified = true
        updateData.radarApproachingNotifiedAt = time
        triggerRadar = true
      }

      await db.collection('orders').doc(order._id).update({ data: updateData })
      const updatedOrder = { ...order, ...updateData }

      if (triggerRadar) {
        await appendOrderTimeline(order._id, 'radar_approaching', '宠托师临近到家提醒', '时空雷达：宠托师距离您家约 1 公里内，预计 10 分钟内到达。', 'system')
        await appendOrderClientMessage(updatedOrder, {
          eventType: 'radar_proximity',
          title: '【时空雷达】宠托师即将到达',
          detail: '宠托师已在路上，预计10分钟后到达您家，请注意门铃/电话，提前安抚毛孩子。',
          actorRole: 'system',
          unreadForClient: true
        })
        await notifyOrder(order.clientOpenid, 'serviceProgress', updatedOrder, {
          statusText: '宠托师即将到达',
          tip: '宠托师已在路上，预计10分钟后到达您家'
        }, 'client').catch(() => {})
      }

      if (order.groupBuyId) {
        const siblingsRes = await db.collection('orders').where({
          groupBuyId: order.groupBuyId,
          staffOpenid: openid,
          status: ORDER_STATUS.ON_THE_WAY
        }).limit(100).get().catch(() => ({ data: [] }))
        const siblings = (siblingsRes.data || []).filter(s => s._id !== order._id)
        for (const sib of siblings) {
          const sibLat = Number(sib.serviceLatitude || sib.addressLatitude || orderLat || 0)
          const sibLng = Number(sib.serviceLongitude || sib.addressLongitude || orderLng || 0)
          let sibDist = distanceKm
          let sibEta = estimatedTravelMinutes
          if (hasCoordinate(currentLat, currentLng) && hasCoordinate(sibLat, sibLng)) {
            const d = calcDistanceKm(currentLat, currentLng, sibLat, sibLng)
            if (d !== null && !isNaN(d)) {
              sibDist = d
              sibEta = Math.max(Math.ceil(d * 2.4 + 2), 2)
            }
          }
          const sibEtaTime = new Date(time.getTime() + sibEta * 60 * 1000)
          const sibProximity = (sibDist !== null && sibDist <= 1.0) || sibEta <= 10
          const sibUpdate = {
            currentLocation: { latitude: currentLat, longitude: currentLng, updatedAt: time },
            distanceFromDestinationKm: sibDist !== null ? Number(sibDist.toFixed(2)) : null,
            estimatedTravelMinutes: sibEta,
            estimatedArrivalTime: sibEtaTime,
            updatedAt: time
          }
          let sibTriggerRadar = false
          if (sibProximity && !sib.radarApproachingNotified) {
            sibUpdate.radarApproachingNotified = true
            sibUpdate.radarApproachingNotifiedAt = time
            sibTriggerRadar = true
          }
          await db.collection('orders').doc(sib._id).update({ data: sibUpdate }).catch(() => {})
          if (sibTriggerRadar) {
            const nextSib = { ...sib, ...sibUpdate }
            await appendOrderTimeline(sib._id, 'radar_approaching', '宠托师临近到家提醒', '时空雷达：宠托师距离您家约 1 公里内，预计 10 分钟内到达。', 'system').catch(() => {})
            await appendOrderClientMessage(nextSib, {
              eventType: 'radar_proximity',
              title: '【时空雷达】宠托师即将到达',
              detail: '宠托师已在路上，预计10分钟后到达您家，请注意门铃/电话，提前安抚毛孩子。',
              actorRole: 'system',
              unreadForClient: true
            }).catch(() => {})
            await notifyOrder(sib.clientOpenid, 'serviceProgress', nextSib, {
              statusText: '宠托师即将到达',
              tip: '宠托师已在路上，预计10分钟后到达您家'
            }, 'client').catch(() => {})
          }
        }
      }

      return {
        orderId: order._id,
        distanceFromDestinationKm: distanceKm !== null ? Number(distanceKm.toFixed(2)) : null,
        estimatedTravelMinutes,
        estimatedArrivalTime,
        triggerRadar
      }
    }

    if (action === 'getPrivacyCallInfo') {
      const orderId = safeText(data.id || data.orderId).trim()
      if (!orderId) throw new Error('缺少订单ID')
      const orderRes = await db.collection('orders').doc(orderId).get().catch(() => ({ data: null }))
      const order = orderRes && orderRes.data
      if (!order || isAdminDeletedOrder(order)) throw new Error('订单不存在')
      const isClient = order.clientOpenid === openid
      const isStaff = order.staffOpenid === openid
      if (!isClient && !isStaff) throw new Error('无权访问该订单呼叫信息')

      const settings = await getSystemSettings().catch(() => ({}))
      const virtualNumber = (settings && settings.customerService && settings.customerService.phone) || '400-800-8820'
      const extensionCode = String(Math.abs(orderId.split('').reduce((a, c) => a + c.charCodeAt(0), 0) % 9000 + 1000))

      const targetRole = isStaff ? 'client' : 'staff'
      let targetPhone = isStaff
        ? (order.contactPhone || (order.clientSnapshot && order.clientSnapshot.phone) || '')
        : (order.staffPhone || '')
      if (!targetPhone) {
        const targetOpenid = isStaff ? order.clientOpenid : order.staffOpenid
        const targetUser = await getUser(targetOpenid).catch(() => null)
        targetPhone = targetUser && targetUser.phone || ''
      }
      const maskedPhone = targetPhone && targetPhone.length >= 7
        ? `${targetPhone.slice(0, 3)}****${targetPhone.slice(-4)}`
        : '双向隐私保护号'

      const targetName = isStaff
        ? ((order.clientSnapshot && order.clientSnapshot.nickName) || '客户')
        : (order.staffName || '宠托师')

      return {
        orderId,
        targetRole,
        targetName,
        maskedPhone,
        maskedTargetPhone: maskedPhone,
        virtualNumber,
        privacyNumber: virtualNumber,
        extensionCode,
        complianceNotice: '为保障双方人身、财产与履约安全，本次通话由平台双向隐私虚拟号保护并开启全程录音质检。严禁在通话中私下索取联系方式或脱单私下交易。',
        warningNotice: '为保障双方人身、财产与履约安全，本次通话由平台双向隐私虚拟号保护并开启全程录音质检。严禁在通话中私下索取联系方式或脱单私下交易。'
      }
    }

    if (action === 'sendOrderSessionMessage') {
      checkSessionMessageRateLimit(openid, 30)
      if (typeof checkRateLimit === 'function') await checkRateLimit(openid, 'order.sendOrderSessionMessage', { max: 30, windowMs: 60 * 1000, message: '会话消息发送过于频繁，请稍后再试' })
      const orderId = safeText(data.id || data.orderId).trim()
      if (!orderId) throw new Error('缺少订单ID')
      const { user, order } = await getOrderForAccess(openid, orderId, { allowAdmin: false }).catch(() => {
        throw new Error('无权参与该订单会话')
      })

      const isClient = order.clientOpenid === openid || (user._id && order.clientUserId === user._id)
      const isStaff = user.roles.includes('staff') && (order.staffOpenid === openid || (user._id && order.staffUserId === user._id))
      if (!isClient && !isStaff) throw new Error('无权参与该订单会话')

      const content = safeText(data.content || data.message || data.text).trim()
      if (content.length > 500) throw new Error('会话内容不能超过 500 字')
      const mediaUrl = safeText(data.mediaUrl || data.imageUrl || '').trim()
      if (!content && !mediaUrl) throw new Error('请输入会话内容或上传图片')

      const senderRole = isClient ? 'client' : 'staff'

      const saveToCollection = async (colName, docData) => {
        try {
          return await db.collection(colName).add({ data: docData })
        } catch (addErr) {
          const errMsg = String(addErr.message || addErr.errMsg || '')
          if (errMsg.includes('not exist') || errMsg.includes('-502001')) {
            if (typeof db.createCollection === 'function') {
              await db.createCollection(colName).catch(() => {})
              return await db.collection(colName).add({ data: docData })
            }
          }
          throw addErr
        }
      }

      // 1. 微信内容安全风控审查
      if (content && typeof checkTextSecurity === 'function') {
        await checkTextSecurity(openid, content, { scene: 2, label: '会话内容' })
      }
      if (mediaUrl && typeof checkImageSecurity === 'function') {
        await checkImageSecurity(openid, mediaUrl, { scene: 2, label: '会话图片' })
      }

      // 2. 智能防跳单风控引擎检测
      if (content) {
        const riskCheck = detectRiskContactBypass(content)
        if (riskCheck.isRisk) {
          // 记录违规拦截日志
          await saveToCollection('risk_bypass_logs', {
            orderId,
            orderNo: order.orderNo || '',
            senderOpenid: openid,
            senderRole,
            content,
            riskReason: riskCheck.reason,
            hitKeyword: riskCheck.keyword,
            action: 'blocked',
            createdAt: now()
          }).catch(() => {})

          throw new Error('【平台安全拦截】消息包含疑似微信号、手机号或私下交易引流词汇。为保障您的财产安全与服务履约保障，严禁脱单私聊，所有服务沟通请直接在平台内完成。')
        }
      }

      const time = now()
      const sessionMsg = {
        orderId,
        orderNo: order.orderNo || '',
        senderOpenid: openid,
        senderRole,
        content,
        mediaUrl,
        createdAt: time
      }
      const created = await saveToCollection('order_session_messages', sessionMsg)

      // 异步尝试写入订单消息通知流，即使通知流异常也不阻塞即时消息发送
      try {
        if (senderRole === 'staff') {
          await appendOrderClientMessage(order, {
            eventType: 'order_chat_message',
            title: '宠托师发来即时消息',
            detail: content || '[现场图片]',
            actorRole: 'staff'
          })
        } else {
          await appendOrderStaffMessage(order, {
            eventType: 'order_chat_message',
            title: '宠物主发来即时消息',
            detail: content || '[图片消息]',
            actorRole: 'client'
          })
        }
      } catch (notifyErr) {
        console.warn('appendOrderMessage notification failed, ignored:', notifyErr)
      }

      // 异步尝试向对方推送微信服务通知（未读消息提醒），防刷节流
      try {
        const receiverOpenid = senderRole === 'staff' ? order.clientOpenid : order.staffOpenid
        const receiverRole = senderRole === 'staff' ? 'client' : 'staff'
        const senderName = senderRole === 'staff'
          ? (user.realName || user.nickName || order.staffName || '宠托师')
          : (user.nickName || user.realName || order.clientName || '宠物主')
        if (receiverOpenid && receiverOpenid !== openid && typeof notifyOrder === 'function') {
          // 2 分钟窗口聚合，避免短时间内连续发多条消息快速耗尽一次性订阅配额
          const windowKey = Math.floor(new Date(time).getTime() / 120000)
          const deliveryKey = `chat:${orderId}:${receiverRole}:${windowKey}`
          await notifyOrder(receiverOpenid, 'orderChat', order, {
            senderName,
            content: content || (mediaUrl ? '[图片消息]' : '发来一条新消息'),
            time,
            senderRole
          }, receiverRole, deliveryKey)
        }
      } catch (chatSubErr) {
        console.warn('notifyOrder orderChat failed, ignored:', chatSubErr)
      }

      return {
        _id: created._id,
        ...sessionMsg
      }
    }

    if (action === 'listOrderSessionMessages') {
      const orderId = safeText(data.id || data.orderId).trim()
      if (!orderId) throw new Error('缺少订单ID')
      const { user, order } = await getOrderForAccess(openid, orderId, { allowAdmin: false }).catch(() => {
        throw new Error('无权查看该订单会话')
      })
      const isClient = order.clientOpenid === openid || (user._id && order.clientUserId === user._id)
      const isStaff = user.roles.includes('staff') && (order.staffOpenid === openid || (user._id && order.staffUserId === user._id))
      const isAuthorized = isClient || isStaff
      if (!isAuthorized) {
        throw new Error('无权查看该订单会话')
      }
      const res = await db.collection('order_session_messages')
        .where({ orderId })
        .orderBy('createdAt', 'desc')
        .orderBy('_id', 'desc')
        .limit(100)
        .get()
      // 返回最新消息，避免会话超过100条后永远看不到新消息。
      return (res.data || []).reverse()
    }

    if (action === 'startService') {
      const { user, order } = await requireStaffOrder(openid, data.id, '不是该订单员工')
      if (order.status === 'in_service') return { id: data.id, status: order.status }
      assertOrderTransition(order.status, ORDER_STATUS.IN_SERVICE, '订单状态不可开始')
      const time = now()
      const currentSession = getNextPendingServiceSession({ ...order, _id: data.id }, time)
      if (!currentSession) throw new Error('暂无可开始的当天服务任务')
      if (!(await canStartOrderSession({ ...order, _id: data.id }, currentSession, time))) throw new Error('服务时间未到，可申请提前开始')

      const sanitizationEvidence = await requireSanitizationEvidence({ ...order, _id: data.id }, time)

      const currentLat = Number(data.currentLatitude)
      const currentLng = Number(data.currentLongitude)
      const orderLat = Number(order.serviceLatitude || order.addressLatitude || 0)
      const orderLng = Number(order.serviceLongitude || order.addressLongitude || 0)
      if (!hasCoordinate(currentLat, currentLng)) throw new Error('请允许获取有效当前位置后再开始服务')
      let distanceToService = null
      if (hasCoordinate(currentLat, currentLng) && hasCoordinate(orderLat, orderLng)) {
        distanceToService = calcDistanceKm(currentLat, currentLng, orderLat, orderLng)
        const maxStartDistanceKm = 0.5 // 500米
        if (distanceToService !== null && distanceToService > maxStartDistanceKm) {
          throw new Error(`请到达服务地址附近再开始服务（当前距离约 ${formatDistance(distanceToService)}）`)
        }
      }

      const startServiceUpdate = {
        status: ORDER_STATUS.IN_SERVICE,
        startedAt: order.startedAt || time,
        currentSessionStartedAt: time,
        activeSessionIndex: currentSession.index,
        activeSessionDate: currentSession.date,
        isStartOverdue: false,
        isFinishOverdue: false,
        updatedAt: time
      }
      if (hasCoordinate(currentLat, currentLng)) {
        startServiceUpdate.startLocationLatitude = currentLat
        startServiceUpdate.startLocationLongitude = currentLng
      }
      if (distanceToService !== null && !isNaN(distanceToService)) {
        startServiceUpdate.startDistanceKm = distanceToService
      }

      const startNotificationKey = makeIdempotencyKey('service_start', data.id, String(currentSession.index), currentSession.startTime)
      const startedOrder = await db.runTransaction(async tx => {
        // All starts for one staff write the same document to prevent cross-order write skew.
        const staff = (await tx.collection('users').doc(user._id).get()).data
        if (!staff || staff.openid !== openid || staff.status !== 'active' || !staff.roles.includes('staff')) throw new Error('宠托师账号异常，无法开始服务')
        const latest = (await tx.collection('orders').doc(data.id).get()).data
        if (!latest || latest.status !== order.status || latest.staffOpenid !== openid) throw new Error('订单状态不可开始服务')
        const latestSession = getNextPendingServiceSession(latest, time)
        if (!latestSession || latestSession.index !== currentSession.index || latestSession.startTime !== currentSession.startTime) throw new Error('服务场次已变化，请刷新后重试')
        if (requiresSanitization(latest)) {
          const proof = sanitizationEvidence && await readOptionalDocument(tx, 'checkin_logs', sanitizationEvidence._id)
          if (!proof || proof.mediaFileId !== sanitizationEvidence.mediaFileId || !isValidSanitization(proof, latest, time)) throw new Error('消毒凭证已变化，请重新拍照并开始服务')
        }
        const activeConflict = await findActiveStaffService(openid, data.id, tx)
        if (activeConflict) throw new Error(`当前已有订单正在服务中，请先完成${activeConflict.petName ? activeConflict.petName + '的' : ''}订单后再开始新的服务`)
        const patch = {
          ...startServiceUpdate,
          startedAt: latest.startedAt || time,
          serviceSessions: markServiceSession(normalizeServiceSessions(latest), latestSession.index, { status: 'in_service', startedAt: time, finishedAt: '' })
        }
        const nextOrder = { ...latest, ...patch, _id: data.id }
        await tx.collection('users').doc(user._id).update({ data: { staffAssignmentRevision: crypto.randomBytes(16).toString('hex') } })
        await tx.collection('orders').doc(data.id).update({ data: patch })
        await enqueueOrderNotification(tx, latest.clientOpenid, 'serviceStart', nextOrder, {}, 'client', startNotificationKey)
        return nextOrder
      })
      await notifyOrder(startedOrder.clientOpenid, 'serviceStart', startedOrder, {}, 'client', startNotificationKey)
      await appendOrderTimeline(data.id, 'started', currentSession.index > 1 ? `第${currentSession.index}天服务已开始` : '服务已开始', '', 'staff')
      await appendOrderClientMessage(startedOrder, { eventType: 'started', title: currentSession.index > 1 ? `第${currentSession.index}天服务已开始` : '服务已开始', detail: '宠护师已开始服务', actorRole: 'staff' })
      return { id: data.id, status: ORDER_STATUS.IN_SERVICE, activeSessionIndex: currentSession.index, currentSessionStartedAt: time }
    }

    if (action === 'finishService') {
      const { order } = await requireStaffOrder(openid, data.id, '不是该订单员工')
      if (order.groupBuyId && (order.status === 'completed' || (order.status === 'day_completed' && normalizeServiceSessions(order).every(session => session.status === 'completed')))) {
        const session = order.groupCompletionSession || normalizeServiceSessions(order).slice(-1)[0] || { index: 1 }
        return completeOrderService({ ...order, _id: data.id }, session, now(), { isAuto: false, actor: 'staff' })
      }
      if (order.status === 'completed') {
        await ensureStaffEarning(order, order.completedAt || order.updatedAt || now())
        const rewardResult = await ensureOrderCompletionRewards(order, now())
        return { id: data.id, completedOrderCount: rewardResult.completedOrderCount }
      }
      assertOrderTransition(order.status, ORDER_STATUS.COMPLETED, '订单状态不可完成')
      const activeSession = getActiveServiceSession(order) || getTodayServiceSession(order, order.currentSessionStartedAt || order.startedAt || now()) || normalizeServiceSessions(order)[0] || { index: 1, date: beijingDateKey(order.startedAt || now()), startedAt: order.currentSessionStartedAt || order.startedAt || '' }
      const sessionStartedAt = toTimeValue(order.currentSessionStartedAt || (activeSession && activeSession.startedAt) || order.startedAt)
      assertServiceCompletionTime(order, activeSession, now())
      const checkinResult = await evaluateCheckinCompletion({ ...order, _id: data.id }, sessionStartedAt)
      if (!checkinResult.isComplete) {
        throw new Error(`缺少必打卡照片：${checkinResult.missing.join('、')}`)
      }
      return completeOrderService({ ...order, _id: data.id }, activeSession, now(), { isAuto: false, actor: 'staff' })
    }

    if (action === 'checkOverdueOrders') {
      await requireAdmin(openid)
      const unstarted = await processOverdueUnstartedOrders()
      const unfinished = await processOverdueUnfinishedOrders()
      return { unstartedCount: unstarted.length, unfinishedCount: unfinished.length, unstarted, unfinished }
    }

    if (action === 'getServiceReport') {
      const { order } = await requireServiceReportAccess(openid, data.id)
      const [tracks, checkins] = await Promise.all([
        readScopedDocuments('track_logs', { orderId: data.id }, 'recordedAt', 'asc'),
        readScopedDocuments('checkin_logs', { orderId: data.id }, 'createdAt', 'asc')
      ])
      return { order: toServiceReportOrder(order),
        tracks: filterTrackPoints(order.historicalStaffView ? tracks.filter(item => matchesHistoricalSession(item, order, openid)) : tracks),
        checkins: checkins.filter(item => isActiveCheckin(item) && (!order.historicalStaffView || matchesHistoricalSession(item, order, openid))) }
    }
    if (action === 'listPublicCompletedOrders') {
      const serviceType = safeText(data.serviceType).trim()
      const wantsPage = data.page !== undefined
      const page = Math.max(Math.floor(Number(data.page) || 1), 1)
      const pageSize = Math.min(Math.max(Math.floor(Number(data.pageSize || 20)), 1), wantsPage ? 100 : 50)
      const start = wantsPage ? (page - 1) * pageSize : 0
      const targetCount = start + pageSize + 1
      const chunkSize = Math.max(pageSize + 1, 50)
      let offset = 0
      let candidates = []
      let hasMoreSource = true
      while (candidates.length < targetCount && hasMoreSource) {
        const batch = (await db.collection('orders').where({ status: ORDER_STATUS.COMPLETED }).orderBy('completedAt', 'desc').skip(offset).limit(chunkSize).get()).data || []
        hasMoreSource = batch.length === chunkSize
        offset += batch.length
        candidates = candidates.concat(batch.filter((order) => !isAdminDeletedOrder(order) && (!serviceType || order.serviceType === serviceType || (Array.isArray(order.serviceTypes) && order.serviceTypes.includes(serviceType)))))
        if (!batch.length) break
      }
      const pageList = candidates.slice(start, start + pageSize)
      const hasMore = candidates.length > start + pageSize || hasMoreSource
      const pageData = wantsPage ? { list: pageList, total: hasMore ? start + pageList.length + 1 : start + pageList.length, page, pageSize, hasMore } : { list: pageList }
      const orderIds = pageData.list.map((order) => order._id).filter(Boolean)
      const staffProfileIds = [...new Set(pageData.list.map((order) => order.staffProfileId || order.requestedStaffProfileId).filter(Boolean))]
      const clientOpenids = [...new Set(pageData.list.map((order) => order.clientOpenid).filter(Boolean))]
      const inCommand = db.command && typeof db.command.in === 'function' ? db.command.in.bind(db.command) : null
      const [reviews, checkins, staffProfiles, users] = await Promise.all([
        orderIds.length ? safeCollectionData('service_reviews', (col) => inCommand ? col.where({ status: 'visible', orderId: inCommand(orderIds) }) : col.where({ status: 'visible' })) : Promise.resolve([]),
        orderIds.length ? safeCollectionData('checkin_logs', (col) => inCommand ? col.where({ orderId: inCommand(orderIds) }) : col) : Promise.resolve([]),
        staffProfileIds.length ? safeCollectionData('staff_profiles', (col) => inCommand ? col.where({ _id: inCommand(staffProfileIds) }) : col) : Promise.resolve([]),
        clientOpenids.length ? safeCollectionData('users', (col) => inCommand ? col.where({ openid: inCommand(clientOpenids) }) : col) : Promise.resolve([])
      ])
      const reviewMap = reviews
        .filter((review) => orderIds.includes(review.orderId))
        .reduce((map, review) => ({ ...map, [review.orderId]: review }), {})
      const checkinMap = checkins
        .filter((checkin) => orderIds.includes(checkin.orderId))
        .reduce((map, checkin) => ({ ...map, [checkin.orderId]: [...(map[checkin.orderId] || []), checkin] }), {})
      const staffProfileMap = staffProfiles.reduce((map, profile) => ({ ...map, [profile._id]: profile }), {})
      const userMap = users.reduce((map, user) => ({ ...map, [user.openid]: user }), {})
      const list = await Promise.all(pageData.list.map(async (order) => {
        const displayOrder = await attachClientSnapshot(order)
        return toHomeOrderActivity(displayOrder, {
          review: reviewMap[order._id] || null,
          checkins: (checkinMap[order._id] || []).filter(isActiveCheckin).sort((a, b) => toTimeValue(a.createdAt || a.recordedAt) - toTimeValue(b.createdAt || b.recordedAt)),
          staffProfile: staffProfileMap[order.staffProfileId || order.requestedStaffProfileId] || {},
          hideCheckinPhotos: shouldHidePublicCheckinPhotos(userMap[order.clientOpenid])
        })
      }))
      return wantsPage ? { ...pageData, list } : list
    }
    if (action === 'getPublicCompletedOrderDetail') {
      const orderId = safeText(data.id || data.orderId).trim()
      if (!orderId) throw new Error('订单不可查看')
      const orderRes = await db.collection('orders').doc(orderId).get().catch(() => ({ data: null }))
      const order = orderRes && orderRes.data
      if (!order || isAdminDeletedOrder(order) || order.status !== ORDER_STATUS.COMPLETED) throw new Error('订单不可查看')
      const [reviewRes, checkinsRes, clientRes] = await Promise.all([
        db.collection('service_reviews').where({ orderId, status: 'visible' }).limit(1).get(),
        readScopedDocuments('checkin_logs', { orderId }, 'createdAt', 'asc'),
        order.clientOpenid ? db.collection('users').where({ openid: order.clientOpenid }).limit(1).get() : Promise.resolve({ data: [] })
      ])
      const staffProfileId = order.staffProfileId || order.requestedStaffProfileId || ''
      let staffProfile = {}
      if (staffProfileId) {
        const staffRes = await db.collection('staff_profiles').doc(staffProfileId).get().catch(() => ({ data: null }))
        staffProfile = (staffRes && staffRes.data) || {}
      }
      const displayOrder = await attachClientSnapshot(order)
      const publicDetail = toHomeOrderActivity(displayOrder, {
        review: reviewRes.data[0] || null,
        checkins: checkinsRes.filter(isActiveCheckin),
        staffProfile,
        hideCheckinPhotos: shouldHidePublicCheckinPhotos(clientRes.data[0])
      })
      return require('../services/order-group-buy-view')(context).attach({ ...publicDetail, groupBuyId: order.groupBuyId || '' }, { publicView: true })
    }
    throw new Error('未知 order 操作')
  }
}
