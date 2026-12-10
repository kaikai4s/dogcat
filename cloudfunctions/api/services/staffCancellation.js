const { readDocuments } = require('../utils/documentPages')
const { isParticipatingGroupOrder } = require('../utils/groupBuyMembership')

module.exports = function createService(context) {
  const { db, crypto, now, toTimeValue, createRefundForOrder, appendOrderClientMessage, notifyOrder, getSystemSettings } = context
  const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex')
  const tokenFor = order => hash(['staff_assignment', order._id, order.staffOpenid, toTimeValue(order.assignedAt)])
  const eventIdFor = (openid, data) => `staff_cancel_${hash([data.orderId, openid, data.assignmentToken]).slice(0, 32)}`
  // One durable rejection operation per designated staff/order pair makes a
  // retry with a new client request id safe after a lost response.
  const rejectEventIdFor = (openid, data) => `staff_reject_${hash([data.orderId, openid]).slice(0, 32)}`
  function normalizeCancelMinutes(raw, fallback = 10) {
    const num = raw == null || raw === '' ? fallback : Number(raw)
    if (!Number.isFinite(num)) return fallback
    return Math.max(0, Math.min(1440, Math.round(num)))
  }
  async function loadCancelWindows() {
    if (typeof getSystemSettings !== 'function') return { open: 10, direct: 10 }
    try {
      const settings = await getSystemSettings()
      const settlement = settings && settings.settlement || {}
      return {
        open: normalizeCancelMinutes(settlement.staffAcceptedCancelMinutes),
        direct: normalizeCancelMinutes(settlement.staffDirectAcceptedCancelMinutes)
      }
    } catch (error) {
      console.error('[staff-cancellation-settings]', { message: error.message })
      throw new Error('取消规则暂不可用，请刷新后重试')
    }
  }
  async function read(store, collection, id) {
    try { return (await store.collection(collection).doc(id).get()).data || null } catch (error) {
      if (String(error.message || error.errMsg).includes(`document with _id ${id} does not exist`)) return null
      throw error
    }
  }
  function required(value, name, max = 200) {
    if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`${name}不正确`)
    return value.trim()
  }
  async function staff(openid, tx = db, userId = '') {
    const user = userId ? await read(tx, 'users', userId) : ((await db.collection('users').where({ openid }).limit(1).get()).data || [])[0]
    if (!user || user.openid !== openid || user.status !== 'active' || !Array.isArray(user.roles) || !user.roles.includes('staff')) throw new Error('仅当前有效宠托师可取消接单')
    return user
  }
  function refundableBalance(order) {
    const total = Math.round(Number(order.payAmount || 0) * 100)
    const reserved = Math.round(Math.max(Number(order.refundAmount || 0), Number(order.refundedAmount || 0)) * 100)
    if (![total, reserved].every(value => Number.isSafeInteger(value) && value >= 0) || reserved > total) {
      throw new Error('订单退款金额异常，请联系平台核对')
    }
    return (total - reserved) / 100
  }
  function quote(order, openid, time = now(), cancelWindows = {}) {
    if (!order || order.adminDeletedAt || order.staffOpenid !== openid) throw new Error('仅订单当前宠托师可取消接单')
    const assigned = toTimeValue(order.assignedAt)
    const elapsed = time.getTime() - assigned
    const direct = order.publishMode === 'direct' || order.assignmentSource === 'direct_accept' || order.assignmentSource === 'direct_auto_accept'
    const freeCancelMinutes = normalizeCancelMinutes(direct ? cancelWindows.direct : cancelWindows.open)
    const cancelWindowMs = freeCancelMinutes * 60000
    const start = toTimeValue(order.startTime)
    let blocked = ''
    if (order.status !== 'assigned' || order.paymentStatus !== 'paid') blocked = '仅已支付且未开始履约的已接单订单可取消'
    else if (direct && order.groupBuyId) blocked = '指定拼单请联系平台处理整团取消'
    else if (!assigned || elapsed < 0) blocked = '接单时间异常，请联系平台'
    else if (direct && freeCancelMinutes <= 0) blocked = '指定订单接单后不可自行取消，请联系平台客服'
    else if (direct && elapsed > cancelWindowMs) blocked = `指定订单接单已超过${freeCancelMinutes}分钟，不可取消，请联系平台客服`
    else if (!start || start - time.getTime() <= 1800000) blocked = '距服务开始不足或等于30分钟，请联系平台'
    if (!blocked && direct && refundableBalance(order) === 0 && (Number(order.payAmount) !== 0 || !order.couponId)) {
      blocked = '订单零元支付或历史退款异常，请联系平台核对'
    }
    const pending = !blocked && !direct && (cancelWindowMs === 0 || elapsed > cancelWindowMs)
    const freeLabel = freeCancelMinutes > 0 ? `接单${freeCancelMinutes}分钟内免费取消` : '当前取消'
    return {
      orderId: order._id, assignmentToken: assigned ? tokenFor(order) : '', publishMode: direct ? 'direct' : 'open',
      freeCancelMinutes,
      canCancel: !blocked, isFree: !blocked && !pending, amountPendingReview: pending,
      deductAmount: 0, refundAmount: direct && !blocked ? refundableBalance(order) : 0,
      returnsToPool: !direct, ruleText: blocked || (direct ? (Number(order.payAmount) === 0 ? `${freeLabel}，零元订单关闭并按有效期退回优惠券` : `${freeLabel}，订单全额退款`) : pending ? '取消后订单返回接单大厅，保证金扣除金额待平台审核' : `${freeLabel}，订单返回接单大厅`)
    }
  }
  async function getStaffCancellationQuote(openid, data = {}) {
    await staff(openid)
    const orderId = required(data.orderId, '订单编号')
    const [order, cancelWindows] = await Promise.all([read(db, 'orders', orderId), loadCancelWindows()])
    return quote(order && { ...order, _id: orderId }, openid, now(), cancelWindows)
  }
  function cleanup(order, openid) {
    const patch = {
      staffOpenid: '', staffUserId: '', staffProfileId: '', staffName: '', staffPhone: '', staffSnapshot: null,
      requestedStaffOpenid: '', requestedStaffUserId: '', requestedStaffProfileId: '', requestedStaffName: '', requestedStaffSnapshot: null,
      assignedAt: null, assignmentSource: '', acceptLocationLatitude: null, acceptLocationLongitude: null,
      travelDeparted: false, travelDepartedAt: null, travelLocation: null, travelEtaMinutes: 0, radarProximityNotified: false,
      departedAt: null, departureLocation: null, currentLocation: null, distanceFromDestinationKm: null,
      travelDistanceKm: null, estimatedTravelMinutes: 0, estimatedArrivalTime: null,
      radarApproachingNotified: false, radarApproachingNotifiedAt: null,
      earlyStartRequest: null, remoteUnlockRequest: null, startedAt: null, completedAt: null,
      currentSessionStartedAt: null, currentSessionDate: '', finishedAt: null,
      activeSessionIndex: 0, lastCompletedSessionIndex: 0, staffUpcomingRemindedAt: null, staffUpcomingRemindedSessions: [],
      staffOverdueStartRemindedSessions: [], clientOverdueStartAlertedSessions: [], overdueFinishReminded: false,
      isStartOverdue: false, isFinishOverdue: false,
      cancelledStaffOpenids: [...new Set([...(order.cancelledStaffOpenids || []), openid])]
    }
    // Never grant historical access to the cancelling staff, including legacy aliases.
    if (order.originalStaffOpenid === openid) Object.assign(patch, { originalStaffOpenid: '', originalStaffUserId: '', originalStaffProfileId: '', originalStaffName: '', originalStaffPhone: '' })
    if (Array.isArray(order.previousStaffRecords)) patch.previousStaffRecords = order.previousStaffRecords.filter(row => row.staffOpenid !== openid)
    if (Array.isArray(order.serviceSessions)) patch.serviceSessions = order.serviceSessions.map((s, i) => ({ index: s.index || i + 1, date: s.date || '', startTime: s.startTime || '', endTime: s.endTime || '', status: 'pending' }))
    return patch
  }
  function result(event) {
    return { orderId: event.orderId, cancelled: true, status: event.publishMode === 'direct' ? 'cancelled' : 'paid', publishMode: event.publishMode,
      amountPendingReview: event.amountPendingReview, deductAmount: 0, refundAmount: event.refundAmount, returnsToPool: event.publishMode === 'open' }
  }
  function assertReplay(event, openid, data) {
    if (event.staffOpenid !== openid || event.assignmentToken !== data.assignmentToken || event.orderId !== data.orderId) throw new Error('取消请求不匹配')
    if (event.reason !== data.reason) throw new Error('同一接单取消请求不可更改原因')
  }
  async function commitCancellation(tx, current, user, openid, data, eventId, expectedMode, siblingIds = [], cancelWindows = {}) {
    await staff(openid, tx, user._id)
    const order = { ...current, _id: data.orderId }
    const q = quote(order, openid, now(), cancelWindows)
    if (!q.canCancel) throw new Error(q.ruleText)
    if (q.assignmentToken !== data.assignmentToken) throw new Error('接单记录已变化，请刷新后重试')
    if (q.publishMode !== expectedMode) throw new Error('订单发布方式已变化，请刷新后重试')
    const time = now()
    const patch = { ...cleanup(order, openid), updatedAt: time,
      ...(q.publishMode === 'open' ? { status: 'paid', publishMode: 'open' } : { status: 'cancelled', homeSecurityCleanupPending: true, cancelReason: data.reason, cancelledAt: time }) }
    const cancelledSiblings = []
    for (const sibId of (siblingIds || [])) {
      const sib = await read(tx, 'orders', sibId)
      const siblingQuote = quote(sib && { ...sib, _id: sibId }, openid, time, cancelWindows)
      if (!siblingQuote.canCancel || siblingQuote.publishMode !== 'open') throw new Error('拼单中有住户已开始履约或不可取消，请联系平台')
      if (sib) {
        const sibPatch = { ...cleanup(sib, openid), status: 'paid', publishMode: 'open', updatedAt: time }
        await tx.collection('orders').doc(sibId).update({ data: sibPatch })
        await tx.collection('order_timeline').doc(`cancel_${eventId}_${sibId}`).set({
          data: {
            orderId: sibId,
            type: 'staff_cancellation',
            title: '宠托师已取消顺路整包接单',
            detail: '同小区拼单整包已由宠托师取消接单，订单已重新放回抢单大厅等待接单',
            actorRole: 'staff',
            createdAt: time
          }
        })
        cancelledSiblings.push({
          _id: sibId,
          orderNo: sib.orderNo || '',
          clientOpenid: sib.clientOpenid || '',
          clientUserId: sib.clientUserId || '',
          serviceSummary: sib.serviceSummary || '',
          startTime: sib.startTime || '',
          status: 'paid'
        })
      }
    }
    const event = { eventType: 'staff_cancellation', orderId: data.orderId, staffOpenid: openid, assignmentToken: data.assignmentToken,
      assignedAt: order.assignedAt, requestId: data.requestId, reason: data.reason, publishMode: q.publishMode,
      amountPendingReview: q.amountPendingReview, refundAmount: q.refundAmount,
      siblingOrders: cancelledSiblings,
      notificationStatus: 'pending', messageDone: false, subscriptionDone: false, createdAt: time, updatedAt: time,
      // Minimal immutable client notification snapshot; never include staff identities or the private reason.
      notificationOrder: { _id: data.orderId, orderNo: order.orderNo || '', clientOpenid: order.clientOpenid || '', clientUserId: order.clientUserId || '',
        serviceSummary: order.serviceSummary || '', startTime: order.startTime || '', status: patch.status } }
    if (q.amountPendingReview) {
      await tx.collection('staff_deposit_evidences').doc(eventId).set({ data: {
        orderId: data.orderId, orderNo: order.orderNo || '', staffOpenid: openid, staffUserId: user._id,
        staffProfileId: order.staffProfileId || '', staffRealName: order.staffName || '',
        reasonType: 'staff_cancellation', reasonTypeName: '宠托师接单后取消', reasonText: data.reason,
        assignedAt: order.assignedAt, cancellationEventId: eventId, deductAmount: 0, amountPendingReview: true,
        status: 'pending', statusText: '待平台审核', evidenceImages: [], createdAt: time, updatedAt: time, createdBy: openid
      } })
      patch.hasDepositPenaltyEvidence = true
      patch.depositPenaltyEvidenceIds = [...new Set([...(order.depositPenaltyEvidenceIds || []), eventId])]
      if (typeof context.enqueueAdminAuditNotification === 'function') {
        await context.enqueueAdminAuditNotification(tx, {
          auditType: 'staff_cancellation_penalty',
          targetId: eventId,
          applicant: order.staffName || user.nickname || '宠托师',
          type: '取消接单违约审核',
          reason: `接单取消违约待核定保证金（${data.reason || '取消接单'}）`,
          page: 'pages/admin/finance/index?tab=deposits'
        }).catch(() => {})
      }
    }
    await tx.collection('payment_events').doc(eventId).set({ data: event })
    const timelineTitle = q.publishMode === 'direct' ? '宠托师已取消预约' : '宠托师已取消接单'
    const timelineDetail = q.publishMode === 'direct'
      ? (q.refundAmount > 0 ? '指定宠托师取消接单，订单已关闭并发起全额退款' : '指定宠托师取消接单，零元订单已关闭，优惠券已按有效期退回')
      : '宠托师取消接单，订单已重新放回抢单大厅等待接单'
    await tx.collection('order_timeline').doc(`cancel_${eventId}`).set({
      data: {
        orderId: data.orderId,
        type: 'staff_cancellation',
        title: timelineTitle,
        detail: timelineDetail,
        actorRole: 'staff',
        createdAt: time
      }
    })
    // Serialize with assignment and role revocation on the same staff document.
    await tx.collection('users').doc(user._id).update({ data: { staffAssignmentRevision: eventId } })
    return { patch, event }
  }
  function assertRejectReplay(event, openid, data) {
    if (event.cancelKind !== 'direct_reject' || event.staffOpenid !== openid || event.orderId !== data.orderId) throw new Error('婉拒请求不匹配')
    if (event.reason !== data.reason) throw new Error('同一婉拒请求不可更改原因')
  }
  function validatePendingDirectOrder(order, openid) {
    if (!order || order.adminDeletedAt || order.requestedStaffOpenid !== openid) throw new Error('仅指定宠托师本人可婉拒该预约')
    if (order.publishMode !== 'direct' || order.staffOpenid || order.status !== 'paid' || order.paymentStatus !== 'paid') {
      throw new Error('仅待接单且已支付的指定订单可婉拒')
    }
    if (order.groupBuyId || order.source === 'community_groupbuy') throw new Error('指定拼单请联系平台处理整团取消')
    if (refundableBalance(order) === 0 && (Number(order.payAmount) !== 0 || !order.couponId)) {
      throw new Error('订单零元支付或历史退款异常，请联系平台核对')
    }
    return refundableBalance(order)
  }
  async function commitDirectRejection(tx, current, user, openid, data, eventId) {
    await staff(openid, tx, user._id)
    const order = { ...current, _id: data.orderId }
    const refundAmount = validatePendingDirectOrder(order, openid)
    const time = now()
    const patch = {
      ...cleanup(order, openid),
      status: 'cancelled',
      homeSecurityCleanupPending: true,
      cancelReason: data.reason,
      cancelledAt: time,
      updatedAt: time
    }
    const event = {
      eventType: 'staff_cancellation',
      cancelKind: 'direct_reject',
      orderId: data.orderId,
      staffOpenid: openid,
      requestId: data.requestId,
      reason: data.reason,
      publishMode: 'direct',
      amountPendingReview: false,
      refundAmount,
      siblingOrders: [],
      notificationStatus: 'pending',
      messageDone: false,
      subscriptionDone: false,
      createdAt: time,
      updatedAt: time,
      notificationOrder: {
        _id: data.orderId,
        orderNo: order.orderNo || '',
        clientOpenid: order.clientOpenid || '',
        clientUserId: order.clientUserId || '',
        serviceSummary: order.serviceSummary || '',
        startTime: order.startTime || '',
        status: 'cancelled'
      }
    }
    await tx.collection('payment_events').doc(eventId).set({ data: event })
    await tx.collection('order_timeline').doc(`reject_${eventId}`).set({
      data: {
        orderId: data.orderId,
        type: 'direct_order_rejected',
        title: '指定宠托师已婉拒预约',
        detail: refundAmount > 0 ? '指定宠托师因档期不便婉拒预约，订单已关闭并发起全额退款' : '指定宠托师因档期不便婉拒预约，零元订单已关闭，优惠券已按有效期退回',
        actorRole: 'staff',
        createdAt: time
      }
    })
    await tx.collection('users').doc(user._id).update({ data: { staffAssignmentRevision: eventId } })
    return { patch, event }
  }
  async function rejectDirectOrder(openid, input = {}) {
    const rawReason = typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim() : '指定宠托师档期不便，暂无法接单'
    if (rawReason.length > 500) throw new Error('婉拒原因不能超过500字')
    const data = {
      orderId: required(input.orderId, '订单编号'),
      reason: rawReason,
      requestId: required(input.requestId, '请求编号')
    }
    if (Object.prototype.hasOwnProperty.call(context, 'checkTextSecurity') && typeof context.checkTextSecurity === 'function' && typeof input.reason === 'string' && input.reason.trim()) {
      await context.checkTextSecurity(openid, data.reason, { scene: 2, label: '婉拒预约原因' })
    }
    const user = await staff(openid)
    const eventId = rejectEventIdFor(openid, data)
    let event = await read(db, 'payment_events', eventId)
    if (event) assertRejectReplay(event, openid, data)
    else {
      const order = await read(db, 'orders', data.orderId)
      const refundAmount = validatePendingDirectOrder(order && { ...order, _id: data.orderId }, openid)
      if (refundAmount === 0) {
        event = await db.runTransaction(async tx => {
          await staff(openid, tx, user._id)
          const existing = await read(tx, 'payment_events', eventId)
          if (existing) { assertRejectReplay(existing, openid, data); return existing }
          const current = await read(tx, 'orders', data.orderId)
          if (!current || Number(current.payAmount) !== 0 || !current.couponId || refundableBalance(current) !== 0) {
            throw new Error('订单零元支付或历史退款异常，请联系平台核对')
          }
          const coupon = await read(tx, 'user_coupons', current.couponId)
          if (!coupon || !['used', 'locked'].includes(coupon.status) ||
              ((coupon.usedOrderId || coupon.lockedOrderId) && coupon.usedOrderId !== data.orderId && coupon.lockedOrderId !== data.orderId)) {
            throw new Error('零元订单优惠券记录异常，请联系平台核对')
          }
          const committed = await commitDirectRejection(tx, current, user, openid, data, eventId)
          await context.restoreOrderCoupon(current.couponId, data.orderId, tx)
          await tx.collection('orders').doc(data.orderId).update({ data: committed.patch })
          return committed.event
        })
      } else {
        try {
          await createRefundForOrder({ ...order, _id: data.orderId }, refundAmount, data.reason, 'staff_reject_direct', openid, eventId, {
            cancelStatus: 'cancelled',
            beforeReserve: async (tx, current, reservation) => {
              if (reservation.collectionName !== 'orders' || reservation.requested !== Math.round(refundableBalance(current) * 100)) throw new Error('退款金额已变化，请刷新后重试')
              return (await commitDirectRejection(tx, current, user, openid, data, eventId)).patch
            }
          })
        } catch (error) {
          event = await read(db, 'payment_events', eventId)
          if (!event) throw error
          assertRejectReplay(event, openid, data)
        }
        event = event || await read(db, 'payment_events', eventId)
        if (!event) throw new Error('婉拒事件未保存，请联系平台核对')
      }
    }
    if (typeof context.destroyOrderHomeSecuritySecrets === 'function') {
      await context.destroyOrderHomeSecuritySecrets(data.orderId, { isFinal: true, reason: 'staff_rejected_direct', actor: 'staff' })
        .catch(error => console.error('[staff-reject-security]', { orderId: data.orderId, message: error.message }))
    }
    await deliverCancellationNotification(eventId).catch(error => console.error('[staff-reject-notification]', { eventId, message: error.message }))
    return { orderId: event.orderId, rejected: true, cancelled: true, status: 'cancelled', publishMode: 'direct', refundAmount: event.refundAmount }
  }
  async function cancelStaffAcceptedOrder(openid, input = {}) {
    const data = { orderId: required(input.orderId, '订单编号'), assignmentToken: required(input.assignmentToken, '接单凭证'),
      reason: required(input.reason, '取消原因', 500), requestId: required(input.requestId, '请求编号') }
    const user = await staff(openid)
    const eventId = eventIdFor(openid, data)
    let event = await read(db, 'payment_events', eventId)
    if (event) assertReplay(event, openid, data)
    else {
      const [order, cancelWindows] = await Promise.all([read(db, 'orders', data.orderId), loadCancelWindows()])
      const q = quote(order && { ...order, _id: data.orderId }, openid, now(), cancelWindows)
      if (q.assignmentToken !== data.assignmentToken) throw new Error('接单记录已变化，请刷新后重试')
      if (!q.canCancel) throw new Error(q.ruleText)
      if (q.publishMode === 'direct' && q.refundAmount === 0) {
        event = await db.runTransaction(async tx => {
          await staff(openid, tx, user._id)
          const existing = await read(tx, 'payment_events', eventId)
          if (existing) { assertReplay(existing, openid, data); return existing }
          const current = await read(tx, 'orders', data.orderId)
          if (!current || Number(current.payAmount) !== 0 || !current.couponId || refundableBalance(current) !== 0) {
            throw new Error('订单零元支付或历史退款异常，请联系平台核对')
          }
          const coupon = await read(tx, 'user_coupons', current.couponId)
          if (!coupon || !['used', 'locked'].includes(coupon.status) ||
              ((coupon.usedOrderId || coupon.lockedOrderId) && coupon.usedOrderId !== data.orderId && coupon.lockedOrderId !== data.orderId)) {
            throw new Error('零元订单优惠券记录异常，请联系平台核对')
          }
          const committed = await commitCancellation(tx, current, user, openid, data, eventId, 'direct', [], cancelWindows)
          await context.restoreOrderCoupon(current.couponId, data.orderId, tx)
          await tx.collection('orders').doc(data.orderId).update({ data: committed.patch })
          return committed.event
        })
      } else if (q.publishMode === 'direct') {
        try {
          await createRefundForOrder({ ...order, _id: data.orderId }, q.refundAmount, data.reason, 'staff_cancel', openid, eventId, {
            cancelStatus: 'cancelled',
            beforeReserve: async (tx, current, reservation) => {
              if (reservation.collectionName !== 'orders' || reservation.requested !== Math.round(refundableBalance(current) * 100)) throw new Error('退款金额已变化，请刷新后重试')
              return (await commitCancellation(tx, current, user, openid, data, eventId, 'direct', [], cancelWindows)).patch
            }
          })
        } catch (error) {
          // Dispatch may fail AFTER reservation. The durable refund reconciler owns retries.
          event = await read(db, 'payment_events', eventId)
          if (!event) throw error
          assertReplay(event, openid, data)
        }
        event = event || await read(db, 'payment_events', eventId)
        if (!event) throw new Error('取消事件未保存，请联系平台核对')
      } else {
        event = await db.runTransaction(async tx => {
          await staff(openid, tx, user._id)
          const existing = await read(tx, 'payment_events', eventId)
          if (existing) { assertReplay(existing, openid, data); return existing }
          const current = await read(tx, 'orders', data.orderId)
          let siblingIds = []
          if (current && current.groupBuyId) {
            const members = await readDocuments(tx, db.command, 'orders', { groupBuyId: current.groupBuyId })
            const active = members.filter(isParticipatingGroupOrder)
            if (!active.some(member => member._id === data.orderId)) throw new Error('拼单成员已变化，请刷新后重试')
            for (const member of active) {
              if (member.staffOpenid !== openid || !quote(member, openid, now(), cancelWindows).canCancel || quote(member, openid, now(), cancelWindows).publishMode !== 'open') throw new Error('拼单中有住户已开始履约或不可取消，请联系平台')
            }
            siblingIds = active.filter(member => member._id !== data.orderId).map(member => member._id)
            const group = await read(tx, 'pet_playground_groups', current.groupBuyId)
            if (group) await tx.collection('pet_playground_groups').doc(current.groupBuyId).update({ data: { assignmentRevision: eventId } })
          }
          const committed = await commitCancellation(tx, current, user, openid, data, eventId, 'open', siblingIds, cancelWindows)
          await tx.collection('orders').doc(data.orderId).update({ data: committed.patch })
          return committed.event
        })
      }
    }
    if (event.publishMode === 'direct' && typeof context.destroyOrderHomeSecuritySecrets === 'function') {
      await context.destroyOrderHomeSecuritySecrets(data.orderId, { isFinal: true, reason: 'staff_cancelled', actor: 'staff' })
        .catch(error => console.error('[staff-cancellation-security]', { orderId: data.orderId, message: error.message }))
    }
    await deliverCancellationNotification(eventId).catch(error => console.error('[staff-cancellation-notification]', { eventId, message: error.message }))
    return result(event)
  }
  async function deliverCancellationNotification(eventId) {
    const leaseToken = crypto.randomBytes(16).toString('hex')
    const event = await db.runTransaction(async tx => {
      const row = await read(tx, 'payment_events', eventId)
      if (!row || row.notificationStatus !== 'pending' || toTimeValue(row.leaseUntil) > now().getTime()) return null
      await tx.collection('payment_events').doc(eventId).update({ data: { leaseToken, leaseUntil: new Date(now().getTime() + 120000), updatedAt: now() } })
      return row
    })
    if (!event) return
    async function update(patch) {
      await db.runTransaction(async tx => {
        const row = await read(tx, 'payment_events', eventId)
        if (row && row.leaseToken === leaseToken) await tx.collection('payment_events').doc(eventId).update({ data: { ...patch, updatedAt: now() } })
      })
    }
    const direct = event.publishMode === 'direct'
    const isReject = event.cancelKind === 'direct_reject'
    const refunding = direct && Number(event.refundAmount) > 0
    const title = isReject
      ? (refunding ? '指定宠托师已婉拒，订单退款中' : '指定宠托师已婉拒，订单已关闭')
      : (direct ? (refunding ? '宠托师已取消，订单退款中' : '宠托师已取消，订单已关闭') : '宠托师已取消，订单等待重新接单')
    const detail = isReject
      ? (refunding ? '指定宠托师因档期不便暂无法接单，订单已关闭并发起全额退款。' : '指定宠托师因档期不便暂无法接单，零元订单已关闭，优惠券已按有效期退回。')
      : (direct
        ? (refunding ? '指定宠托师已取消接单，订单已取消并发起全额退款。' : '指定宠托师已取消接单，零元订单已关闭，优惠券已按有效期退回。')
        : '宠托师已取消接单，订单已返回接单大厅，等待其他宠托师接单。')
    const subscriptionCancelReason = isReject
      ? (refunding ? '指定宠托师婉拒预约，已发起全额退款' : '指定宠托师婉拒预约，优惠券已退回')
      : (direct ? (refunding ? '宠托师取消接单，已发起全额退款' : '零元订单已取消，优惠券已按有效期退回') : '宠托师取消接单，订单等待重新接单')
    try {
      if (!event.messageDone) {
        const message = await appendOrderClientMessage(event.notificationOrder, { eventType: isReject ? 'direct_order_rejected' : 'staff_cancellation', title, detail,
          actorRole: 'system', unreadForClient: true, idempotencyKey: eventId, createdAt: event.createdAt })
        if (!message) throw new Error('客户订单消息未保存')
        await update({ messageDone: true })
      }
      if (!event.subscriptionDone) {
        const sent = await notifyOrder(event.notificationOrder.clientOpenid, 'orderCancelled', event.notificationOrder,
          { statusText: direct ? '已取消' : '待重新接单', cancelReason: subscriptionCancelReason, refundAmount: direct ? event.refundAmount : 0, cancelledAt: event.createdAt }, 'client', eventId)
        if (!sent || !['sent', 'skipped'].includes(sent.status)) throw new Error('订阅通知待重试')
        await update({ subscriptionDone: true })
      }
      if (Array.isArray(event.siblingOrders)) {
        const messageDoneIds = new Set(event.siblingMessageDoneIds || [])
        const subscriptionDoneIds = new Set(event.siblingSubscriptionDoneIds || [])
        let firstError
        for (const sib of event.siblingOrders) {
          try {
            if (!messageDoneIds.has(sib._id)) {
              const message = await appendOrderClientMessage(sib, {
                eventType: 'staff_cancellation',
                title: '宠托师已取消接单，拼单重新等待接单',
                detail: '同小区拼单宠托师因故取消接单，拼单已整包返回抢单大厅，等待其他宠托师顺路接单。',
                actorRole: 'system',
                unreadForClient: true,
                idempotencyKey: `${eventId}_${sib._id}`,
                createdAt: event.createdAt
              })
              if (!message) throw new Error('拼单住户订单消息未保存')
              messageDoneIds.add(sib._id)
              await update({ siblingMessageDoneIds: [...messageDoneIds] })
            }
            if (!subscriptionDoneIds.has(sib._id)) {
              const sent = await notifyOrder(sib.clientOpenid, 'orderCancelled', sib, {
                statusText: '待重新接单',
                cancelReason: '宠托师取消接单，拼单已重新放回大厅',
                refundAmount: 0,
                cancelledAt: event.createdAt
              }, 'client', `${eventId}_${sib._id}`)
              if (!sent || !['sent', 'skipped'].includes(sent.status)) throw new Error('拼单住户订阅通知待重试')
              subscriptionDoneIds.add(sib._id)
              await update({ siblingSubscriptionDoneIds: [...subscriptionDoneIds] })
            }
          } catch (e) {
            firstError = firstError || e
            console.error('[staff-cancellation-sibling-notification]', sib._id, e.message)
          }
        }
        // Deliver other households even when one fails; retain each successful
        // stage so the durable retry only sends the missing notifications.
        if (firstError) throw firstError
      }
      await update({ notificationStatus: 'done', leaseToken: '', leaseUntil: null })
    } catch (error) {
      await update({ leaseToken: '', leaseUntil: null, lastNotificationError: String(error.message || error).slice(0, 300) })
      throw error
    }
  }
  async function retryStaffCancellationNotifications() {
    const rows = (await db.collection('payment_events').where({ eventType: 'staff_cancellation', notificationStatus: 'pending' }).orderBy('updatedAt', 'asc').limit(30).get()).data || []
    for (const row of rows) {
      try { await deliverCancellationNotification(row._id) } catch (error) { console.error('[staff-cancellation-retry]', { eventId: row._id, message: error.message }) }
    }
    return rows.length
  }
  return { getStaffCancellationQuote, cancelStaffAcceptedOrder, rejectDirectOrder, retryStaffCancellationNotifications }
}
