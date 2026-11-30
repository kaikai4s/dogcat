const { getOrderRefundState } = require('../utils/orderRefundState')
const { getOrderSessionPricing } = require('../utils/orderSessionPricing')
const { allocateCents, sessionRefundTotals } = require('../utils/orderSessionSettlement')
const { shouldRestoreMallRefundStock } = require('../utils/mallRefundStock')
const { toTimeValue } = require('../utils/time')

module.exports = function createService({ db, crypto, now, getPayableOrder, getSystemSettings,
  assertPaymentModeAllowed, getWechatPayConfig, wechatPayRequest, sanitizeWechatPayload, amountYuanToFen, createRefundNo, restoreOrderCoupon,
  adjustStaffEarningsForRefund, revokeOrderCompletionRewards,
  enqueueOrderNotification, notifyOrder, destroyOrderHomeSecuritySecrets,
  normalizeMallProduct, getSkuById }) {
  const inventory = require('./mallRefundInventory')({ db, now, normalizeMallProduct, getSkuById })
  const idFor = value => `refund_${crypto.createHash('sha256').update(value).digest('hex').slice(0, 32)}`
  const notificationDetail = refund => ({ refundAmount: refund.refundAmount, refundStatus: refund.status,
    refundTime: refund.succeededAt || refund.failedAt, failReason: refund.failReason })
  const notificationKey = refund => `refund_result:${refund._id}:${refund.status}`
  async function optional(tx, name, id) {
    try { return (await tx.collection(name).doc(id).get()).data || null } catch (error) {
      if (String(error.message || error.errMsg).includes(`document with _id ${id} does not exist`)) return null
      throw error
    }
  }
  async function totals(tx, orderId) {
    const candidates = (await tx.collection('refunds').where({ orderId }).limit(51).get()).data || []
    if (candidates.length > 50) throw new Error('退款记录超过50笔，请人工核对')
    const rows = []
    for (const candidate of candidates) {
      const row = await optional(tx, 'refunds', candidate._id)
      if (row && row.orderId === orderId) rows.push(row)
    }
    return rows
  }
  async function originalPaymentChannel(tx, orderId, order) {
    const payments = (await tx.collection('payments').where({ orderId, status: db.command.in(['success', 'paid']) }).limit(2).get()).data || []
    if (payments.length > 1) throw new Error('原支付记录重复，请先对账')
    const channels = [order.paymentChannel, payments[0]?.channel, (order.wxTransactionId || order.isMockPayment === false) ? 'wechat' : '',
      order.isMockPayment === true ? 'mock' : ''].filter(Boolean)
    if (channels.includes('wechat') && channels.includes('mock')) throw new Error('原支付渠道记录不一致，请先对账')
    return channels.includes('wechat') ? 'wechat' : (channels.includes('mock') ? 'mock' : '')
  }
  async function requestOrderRefund(order, amount, reason, source, operatorOpenid, requestId = '', options = {}) {
    const requested = amountYuanToFen(amount)
    const settings = await getSystemSettings({ includeSecrets: true })
    assertPaymentModeAllowed(settings.payment)
    const resolved = await getPayableOrder(order._id)
    if (!resolved.order) throw new Error('订单不存在')
    const id = idFor(`${resolved.collectionName}:${order._id}:${operatorOpenid}:${requestId || crypto.randomBytes(16).toString('hex')}`)
    const refund = await db.runTransaction(async tx => {
      const current = (await tx.collection(resolved.collectionName).doc(order._id).get().catch(() => ({ data: null }))).data
      if (!current) throw new Error('订单不存在')
      const previous = await optional(tx, 'refunds', id)
      const rows = await totals(tx, order._id)
      const existing = previous || (requestId && rows.find(row => row.clientRequestId === requestId && row.openid === order.clientOpenid))
      if (existing) {
        if (amountYuanToFen(existing.refundAmount) !== requested || existing.reason !== (reason || '') || existing.source !== source) throw new Error('同一退款请求不可更改金额或原因')
        return existing
      }
      const refundChannel = (await originalPaymentChannel(tx, order._id, current)) || settings.payment.mode
      if (refundChannel === 'wechat' && settings.payment.mode === 'wechat' && settings.payment.refundEnabled === false) throw new Error('微信退款功能尚未启用')
      if (refundChannel === 'wechat' && !current.paymentNo && !current.wxTransactionId) throw new Error('缺少原支付凭证，请先对账')
      // Internal function hook only (never spread request data into options). The
      // guard and its writes share the refund reservation transaction and rollback.
      if (source === 'staff_cancel' && typeof options.beforeReserve !== 'function') throw new Error('缺少宠托师取消校验')
      const cancellationPatch = typeof options.beforeReserve === 'function'
        ? await options.beforeReserve(tx, current, { collectionName: resolved.collectionName, requested, refundId: id })
        : {}
      if (!['paid', 'refunding'].includes(current.paymentStatus)) throw new Error('订单未支付或状态不支持退款')
      if (source === 'mall_after_sale' && !['applied', 'return_shipped'].includes(current.refundStatus)) {
        throw new Error('售后状态已变化，请刷新后重试')
      }
      // Reusing a pending request is allowed only for the same business operation.
      const pending = !requestId && rows.find(row => row.status === 'processing' && row.source === source && row.reason === (reason || '') && amountYuanToFen(row.refundAmount) === requested)
      if (pending) return pending
      const reserved = rows.filter(row => ['processing', 'success'].includes(row.status)).reduce((sum, row) => sum + amountYuanToFen(row.refundAmount), 0)
      const recorded = current.refundAmount == null || Number(current.refundAmount) === 0 ? 0 : amountYuanToFen(current.refundAmount)
      const successful = rows.filter(row => row.status === 'success').reduce((sum, row) => sum + amountYuanToFen(row.refundAmount), 0)
      const recordedSuccess = current.refundedAmount == null || Number(current.refundedAmount) === 0 ? 0 : amountYuanToFen(current.refundedAmount)
      // Older mall applications stored the requested amount in refundAmount before approval.
      const legacyApplication = resolved.collectionName === 'mall_orders' && ['applied', 'rejected'].includes(current.refundStatus) &&
        current.paymentStatus === 'paid' && !current.refundNo && !rows.length && recorded === amountYuanToFen(current.payAmount)
      if ((!legacyApplication && recorded > reserved) || recordedSuccess > successful) throw new Error('历史退款金额与明细不一致，请先对账')
      const total = amountYuanToFen(current.payAmount)
      if (!Number.isSafeInteger(reserved + requested) || reserved + requested > total) throw new Error('退款金额不能超过可退金额上限')
      if (options.cancelStatus && (current.status !== order.status || current.staffOpenid !== order.staffOpenid)) throw new Error('订单状态已变化，请刷新后重新取消')
      let sessionRefunds
      if (current.sessionSettlementVersion === 1) {
        const pricing = getOrderSessionPricing(current)
        const reservedBySession = sessionRefundTotals(current, rows.filter(row => ['processing', 'success'].includes(row.status)).map(row => ({ ...row, status: 'success' })))
        const capacities = pricing.map(row => Math.max(0, Math.round(row.payAmount * 100) - (reservedBySession.get(Number(row.index)) || 0)))
        const cancellationAllocation = cancellationPatch.cancellationSessionRefunds || current.cancellationSessionRefunds
        const weights = capacities.map((value, index) => source === 'client_cancel' && cancellationAllocation
          ? Math.min(value, Math.round(Number(cancellationAllocation.find(row => Number(row.index) === Number(pricing[index].index))?.amount || 0) * 100))
          : source === 'client_cancel' && current.serviceSessions[index].status === 'completed' ? 0 : value)
        if (requested > weights.reduce((a, b) => a + b, 0)) throw new Error('剩余场次可退金额已变化，请核对原退款记录')
        const allocated = allocateCents(requested, weights)
        sessionRefunds = pricing.map((row, index) => ({ index: row.index, amount: allocated[index] / 100 }))
      }
      const time = now()
      const cancellationHoldId = cancellationPatch.cancellationEarningHoldId || current.cancellationEarningHoldId
      const cancellationRefundTarget = cancellationPatch.cancellationRefundTargetAmount ?? current.cancellationRefundTargetAmount ??
        cancellationPatch.cancellationRefundAmount ?? current.cancellationRefundAmount ?? 0
      const cancellationHolds = cancellationHoldId && successful < Math.round(Number(cancellationRefundTarget) * 100) ? [cancellationHoldId] : []
      const value = { orderId: order._id, orderNo: current.orderNo || '', collectionName: resolved.collectionName,
        paymentNo: current.paymentNo || '', wxTransactionId: current.wxTransactionId || '', refundNo: createRefundNo(),
        openid: current.clientOpenid || '', amount: Number(current.payAmount), refundAmount: requested / 100,
        reason: reason || '', source, operatorOpenid, clientRequestId: requestId, status: 'processing',
        ...(sessionRefunds ? { sessionRefunds } : {}),
        channel: refundChannel, earningsAccountingVersion: 2, earningsApplied: false, requestedAt: time, createdAt: time, updatedAt: time }
      await tx.collection('refunds').doc(id).set({ data: value })
      await tx.collection(resolved.collectionName).doc(order._id).update({ data: {
        paymentStatus: 'refunding', refundStatus: 'processing', refundAmount: (reserved + requested) / 100,
        refundNo: value.refundNo, refundRevision: Number(current.refundRevision || 0) + 1, updatedAt: time,
        pendingEarningRefundIds: [...new Set([...(current.pendingEarningRefundIds || []), id, ...cancellationHolds])],
        ...(options.cancelStatus ? { status: options.cancelStatus, cancelReason: reason || '', cancelledAt: time } : {}),
        ...(options.cancelStatus && resolved.collectionName === 'orders' ? { homeSecurityCleanupPending: true } : {}),
        ...(options.cancelStatus === 'expired' ? { expiredAt: time, expireReason: '服务开始时间前无人接单' } : {}),
        ...(source === 'mall_after_sale' && current.afterSaleType === 'return_and_refund' && current.refundStatus === 'return_shipped'
          ? { returnReceivedAt: current.returnReceivedAt || time } : {}),
        ...cancellationPatch
      } })
      await tx.collection('payment_events').doc(id).set({ data: { eventType: 'refund_create', orderId: order._id,
        refundNo: value.refundNo, status: 'processing', detail: { refundAmount: value.refundAmount, source }, createdAt: time } })
      if (typeof adjustStaffEarningsForRefund === 'function') {
        await adjustStaffEarningsForRefund(order._id, requested / 100, total / 100, reason, tx, {
          phase: 'reserve', refundId: id, additionalHoldIds: cancellationHolds
        })
      }
      return { _id: id, ...value }
    })
    return dispatchOrderRefund(refund)
  }

  async function syncOrderRefund(refund, { retryMissing = true } = {}) {
    const latest = (await db.collection('refunds').doc(refund._id).get()).data
    if (!latest) throw new Error('退款单不存在')
    return dispatchOrderRefund(latest, { queryFirst: true, retryMissing })
  }

  // Called only after the caller has scoped orders to the authorized reader.
  // Keep page reads bounded and query-only; the scheduler handles resubmission.
  async function refreshOrderRefunds(orders, collectionName = 'orders') {
    const checkedAt = now()
    const candidates = orders.filter(order => getOrderRefundState(order) === 'refunding' &&
      (!order.refundSyncCheckedAt || toTimeValue(checkedAt) - toTimeValue(order.refundSyncCheckedAt) >= 30000))
      .sort((a, b) => toTimeValue(a.refundSyncCheckedAt) - toTimeValue(b.refundSyncCheckedAt)).slice(0, 10)
    if (!candidates.length) return orders
    const pendingByOrder = await Promise.all(candidates.map(async order => {
      try {
        const rows = (await db.collection('refunds').where({ orderId: order._id }).limit(51).get()).data || []
        return rows.filter(row => ['wechat', 'mock'].includes(row.channel) && row.status === 'processing' && (!row.collectionName || row.collectionName === collectionName))
      } catch (error) {
        console.error('[refund-display-read]', { orderId: order._id, message: error.message })
        return []
      }
    }))
    const pending = pendingByOrder.flat().sort((a, b) => toTimeValue(a.updatedAt) - toTimeValue(b.updatedAt)).slice(0, 10)
    const checkedIds = new Set(pending.map(refund => refund.orderId))
    // Orders without a pending refund must not indefinitely occupy the first ten candidates.
    candidates.forEach((order, index) => { if (!pendingByOrder[index].length) checkedIds.add(order._id) })
    await Promise.all(pending.map(refund => syncOrderRefund(refund, { retryMissing: false })
      .catch(error => console.error('[refund-display-sync]', { refundId: refund._id, message: error.message }))))
    const refreshed = new Map()
    await Promise.all(candidates.filter(order => checkedIds.has(order._id)).map(async order => {
      try {
        await db.collection(collectionName).doc(order._id).update({ data: { refundSyncCheckedAt: checkedAt } })
        const latest = (await db.collection(collectionName).doc(order._id).get()).data
        if (latest) refreshed.set(order._id, latest)
      } catch (error) {
        console.error('[refund-display-refresh]', { orderId: order._id, message: error.message })
      }
    }))
    return orders.map(order => refreshed.get(order._id) || order)
  }

  async function dispatchOrderRefund(refund, { queryFirst = false, retryMissing = true } = {}) {
    if (refund.status === 'success' || refund.status === 'failed') return refund
    const isMock = refund.channel === 'mock'
    const body = { out_refund_no: refund.refundNo, reason: refund.reason || '订单退款',
      amount: { refund: amountYuanToFen(refund.refundAmount), total: amountYuanToFen(refund.amount), currency: 'CNY' },
      ...(refund.wxTransactionId ? { transaction_id: refund.wxTransactionId } : { out_trade_no: refund.paymentNo }) }
    let response = isMock ? { status: 'SUCCESS', out_refund_no: refund.refundNo, amount: body.amount } : null
    if (!isMock) {
      const settings = await getSystemSettings({ includeSecrets: true })
      if (settings.payment.mode !== 'wechat' || (!queryFirst && settings.payment.refundEnabled === false)) throw new Error('微信退款功能尚未启用')
      const config = getWechatPayConfig(settings)
      try {
        if (queryFirst) {
          let missing = false
          try {
            response = await wechatPayRequest('GET', `/v3/refund/domestic/refunds/${encodeURIComponent(refund.refundNo)}`, null, config)
          } catch (error) {
            // Only an explicit not-found result permits resubmitting the original
            // authorized refund. Network/auth errors must leave its quota reserved.
            if (error.code !== 'RESOURCE_NOT_EXISTS') throw error
            if (!retryMissing) throw new Error('微信尚未查到原退款单，等待系统重试')
            if (settings.payment.refundEnabled === false) throw new Error('微信退款功能尚未启用，原退款单尚未受理')
            missing = true
          }
          if (!missing && (!response || !response.out_refund_no || !response.amount || !['SUCCESS', 'PROCESSING', 'CLOSED', 'ABNORMAL'].includes(response.status))) {
            throw new Error('微信退款查询结果不完整')
          }
        }
        // Always reuse the same number, including recovery of rejected requests.
        if (!response) response = await wechatPayRequest('POST', '/v3/refund/domestic/refunds', body, config)
        if (response.out_refund_no && response.out_refund_no !== refund.refundNo) throw new Error('微信退款单号不一致')
        if (response.amount && (response.amount.refund !== body.amount.refund || response.amount.total !== body.amount.total)) throw new Error('微信退款金额不一致')
      } catch (error) {
        await db.collection('refunds').doc(refund._id).update({ data: { lastError: String(error.message || error).slice(0, 300), updatedAt: now() } })
        throw new Error(`微信退款结果待核实，请使用原请求重试：${error.message}`)
      }
    }
    const resolved = await getPayableOrder(refund.orderId)
    const result = await db.runTransaction(async tx => {
      const latest = (await tx.collection('refunds').doc(refund._id).get().catch(() => ({ data: null }))).data
      if (!latest || latest.status === 'success' || latest.status === 'failed') return latest || refund
      const order = (await tx.collection(resolved.collectionName).doc(refund.orderId).get().catch(() => ({ data: null }))).data
      if (!order) throw new Error('订单不存在')
      if (isMock && await originalPaymentChannel(tx, refund.orderId, order) === 'wechat') {
        throw new Error('原订单为微信支付，模拟退款单不能自动确认，请核对原支付及退款记录')
      }
      const rows = await totals(tx, refund.orderId)
      let status = 'processing'
      let failReason = ''
      if (response.status === 'SUCCESS') {
        status = 'success'
      } else if (response.status === 'CLOSED') {
        status = 'failed'
        failReason = '微信退款已关闭'
      } else if (response.status === 'ABNORMAL') {
        status = 'failed'
        failReason = '微信退款异常'
      }
      const time = now()
      const patch = { status, wxRefundId: isMock ? '' : (response.refund_id || ''), gatewayStatus: isMock ? 'MOCK_SUCCESS' : (response.status || ''),
        rawRequest: isMock ? null : sanitizeWechatPayload(body), rawResponse: isMock ? null : sanitizeWechatPayload(response),
        lastError: status === 'failed' ? (failReason || response.status || '') : '',
        failReason: status === 'failed' ? (failReason || response.status || '') : '',
        updatedAt: time,
        ...(status === 'success' ? { succeededAt: response.success_time && Number.isFinite(Date.parse(response.success_time)) ? new Date(response.success_time) : time } : {}),
        ...(status === 'failed' ? { failedAt: time } : {}) }
      await tx.collection('refunds').doc(refund._id).update({ data: patch })
      const successful = rows.reduce((sum, row) => sum + ((row._id === refund._id ? status : row.status) === 'success' ? amountYuanToFen(row.refundAmount) : 0), 0)
      const reserved = rows.reduce((sum, row) => sum + (['success', 'processing'].includes(row._id === refund._id ? status : row.status) ? amountYuanToFen(row.refundAmount) : 0), 0)
      const hasProcessing = rows.some(row => (row._id === refund._id ? status : row.status) === 'processing')
      const total = amountYuanToFen(order.payAmount)
      const full = successful >= total
      const releaseHoldIds = status === 'success' && order.cancellationEarningHoldId &&
        successful >= amountYuanToFen(order.cancellationRefundTargetAmount ?? order.cancellationRefundAmount)
        ? [order.cancellationEarningHoldId] : []
      if (latest.earningsAccountingVersion === 2 && !latest.earningsApplied && ['success', 'failed'].includes(status)) {
        await adjustStaffEarningsForRefund(order._id, latest.refundAmount, latest.amount, latest.reason, tx, {
          phase: status, refundId: latest._id, releaseHoldIds,
          ...(status === 'success' ? { cumulativeRefundAmount: successful / 100 } : {})
        })
        patch.earningsApplied = status === 'success'
        await tx.collection('refunds').doc(refund._id).update({ data: { earningsApplied: patch.earningsApplied } })
      }
      let paymentStatus = order.paymentStatus
      let refundStatus = order.refundStatus
      if (hasProcessing) {
        paymentStatus = 'refunding'
        refundStatus = 'processing'
      } else if (full) {
        paymentStatus = 'refunded'
        refundStatus = 'full_refunded'
      } else if (successful > 0) {
        paymentStatus = 'paid'
        refundStatus = 'partially_refunded'
      } else {
        paymentStatus = 'paid'
        refundStatus = 'failed'
      }
      const isMallOrder = resolved.collectionName === 'mall_orders' || order.orderType === 'mall'
      if (status === 'success' && full && !isMallOrder) await revokeOrderCompletionRewards(order, tx)
      let shouldRestoreStock = false
      if (status === 'success' && full && isMallOrder && shouldRestoreMallRefundStock(order)) {
        shouldRestoreStock = true
      }

      let nextStatus = order.status
      if (full && order.status !== 'completed') {
        nextStatus = 'refunded'
      } else if (isMallOrder && status === 'success' && !full && order.status === 'refund_applied') {
        let restoredStatus = order.preRefundStatus
        if (!restoredStatus || !['pending_ship', 'shipped', 'completed'].includes(restoredStatus)) {
          if (order.receivedAt) {
            restoredStatus = 'completed'
          } else if (order.trackingNo || order.shippedAt) {
            restoredStatus = 'shipped'
          } else {
            restoredStatus = 'pending_ship'
          }
        }
        nextStatus = restoredStatus
      }

      await tx.collection(resolved.collectionName).doc(order._id).update({ data: {
        refundAmount: reserved / 100, refundedAmount: successful / 100,
        paymentStatus, refundStatus,
        ...(['success', 'failed'].includes(status) ? { pendingEarningRefundIds: (order.pendingEarningRefundIds || []).filter(id => id !== refund._id && !releaseHoldIds.includes(id)) } : {}),
        status: nextStatus,
        ...(full && !isMallOrder ? { homeSecurityCleanupPending: true } : {}),
        ...(shouldRestoreStock ? { stockRestorePending: true, stockRestoreCheckedAt: time, stockRestoreError: '' } : {}),
        updatedAt: time
      } })
      if ((status === 'success' || status === 'failed') && !isMock && resolved.collectionName !== 'mall_orders') {
        const completedRefund = { ...latest, ...patch }
        await enqueueOrderNotification(tx, order.clientOpenid, 'refundResult', order, notificationDetail(completedRefund), 'client', notificationKey(completedRefund))
      }
      if (status === 'success') {
        if (full && order.couponId && typeof restoreOrderCoupon === 'function') {
          await restoreOrderCoupon(order.couponId, order._id, tx)
        }
        await tx.collection('finance_logs').doc(refund._id).set({ data: {
          action: 'refund_success', targetType: 'refund', targetId: refund._id, orderId: refund.orderId,
          amountDelta: isMock ? 0 : -Number(refund.refundAmount), detail: { refundNo: refund.refundNo, isMock }, createdAt: time
        } })
      } else if (status === 'failed') {
        await tx.collection('payment_events').doc(`${refund._id}_failed`).set({ data: {
          eventType: 'refund_failed', orderId: refund.orderId, refundNo: refund.refundNo, status: 'failed',
          detail: { gatewayStatus: response.status, failReason, refundAmount: refund.refundAmount }, createdAt: time
        } })
      }
      return { ...latest, ...patch }
    })
    if (result?.status === 'success' && resolved.collectionName === 'orders' && typeof destroyOrderHomeSecuritySecrets === 'function') {
      await destroyOrderHomeSecuritySecrets(refund.orderId, { isFinal: true, onlyIfTerminated: true, reason: 'refund_terminal_cleanup', actor: 'system' })
        .catch(error => console.error('[refund-security-cleanup]', { orderId: refund.orderId, message: error.message }))
    }
    if (result?.status === 'success' && resolved.collectionName === 'mall_orders') await inventory.restorePendingStock(refund.orderId)
    if (result && ['success', 'failed'].includes(result.status) && !isMock && resolved.collectionName !== 'mall_orders') {
      // The committed queue survives a send failure or a process restart.
      await notifyOrder(resolved.order.clientOpenid, 'refundResult', resolved.order, notificationDetail(result), 'client', notificationKey(result))
        .catch(error => console.error('[refund-notification]', { refundId: result._id, message: error.message }))
    }
    return result
  }

  async function reconcilePendingRefunds() {
    // 1. 查询原退款单状态；仅当微信明确未受理时，使用原单号补发。
    const rows = (await db.collection('refunds').where({ status: 'processing', channel: 'wechat' }).orderBy('updatedAt', 'asc').limit(30).get()).data || []
    for (const row of rows) {
      try {
        const updated = await syncOrderRefund(row)
        if (updated && updated.status === 'success') {
          const resolved = await getPayableOrder(row.orderId)
          if (resolved && resolved.order && resolved.order.oversoldRefundFailed) {
            await db.collection(resolved.collectionName).doc(row.orderId).update({
              data: {
                oversoldRefundFailed: false,
                oversoldRefundRecoveredAt: now(),
                updatedAt: now()
              }
            }).catch(() => {})
          }
        }
      } catch (error) {
        // Gateway queries may succeed while local settlement fails. Keep the
        // funds reserved and rotate this row so later refunds are still polled.
        await db.collection('refunds').where({ _id: row._id, status: 'processing' }).update({ data: {
          lastError: String(error.message || error).slice(0, 300), updatedAt: now()
        } }).catch(updateError => console.error('[refund-reconcile-update]', { id: row._id, message: updateError.message }))
        console.error('[refund-reconcile]', { id: row._id, message: error.message })
      }
    }

    const mockRows = (await db.collection('refunds').where({ status: 'processing', channel: 'mock' }).orderBy('updatedAt', 'asc').limit(30).get()).data || []
    for (const row of mockRows) {
      try { await syncOrderRefund(row) }
      catch (error) {
        await db.collection('refunds').where({ _id: row._id, status: 'processing' }).update({ data: {
          lastError: String(error.message || error).slice(0, 300), updatedAt: now()
        } }).catch(updateError => console.error('[mock-refund-reconcile-update]', { id: row._id, message: updateError.message }))
        console.error('[mock-refund-reconcile]', { id: row._id, message: error.message })
      }
    }

    // 2. 补偿重试：处理因前置异常未能成功发起退款单的超卖订单（oversoldRefundFailed: true）
    const failedMallOrders = (await db.collection('mall_orders').where({ oversoldRefundFailed: true }).limit(20).get()).data || []
    const failedServiceOrders = (await db.collection('orders').where({ oversoldRefundFailed: true }).limit(20).get()).data || []
    const allFailed = [
      ...failedMallOrders.map(o => ({ order: o, collection: 'mall_orders' })),
      ...failedServiceOrders.map(o => ({ order: o, collection: 'orders' }))
    ]
    for (const { order: failedOrder, collection } of allFailed) {
      try {
        const refundRows = (await db.collection('refunds').where({ orderId: failedOrder._id }).limit(10).get()).data || []
        const hasSuccess = refundRows.some(r => r.status === 'success')
        if (hasSuccess) {
          await db.collection(collection).doc(failedOrder._id).update({
            data: { oversoldRefundFailed: false, oversoldRefundRecoveredAt: now(), updatedAt: now() }
          }).catch(() => {})
          continue
        }
        const hasProcessing = refundRows.some(r => r.status === 'processing')
        if (hasProcessing) {
          continue
        }
        // 重新拉起退款请求
        await requestOrderRefund(
          failedOrder,
          Number(failedOrder.payAmount),
          failedOrder.refundReason || '商品库存不足，系统自动全额退款',
          'system_auto_refund',
          'system'
        )
        await db.collection(collection).doc(failedOrder._id).update({
          data: {
            oversoldRefundFailed: false,
            oversoldRefundRecoveredAt: now(),
            updatedAt: now()
          }
        }).catch(() => {})
      } catch (retryErr) {
        console.error('[refund-reconcile-oversold]', { id: failedOrder._id, message: retryErr.message })
      }
    }

    const stockChecked = await inventory.retryPendingStock()
    return rows.length + mockRows.length + allFailed.length + stockChecked
  }
  return { requestOrderRefund, dispatchOrderRefund, syncOrderRefund, refreshOrderRefunds, reconcilePendingRefunds }
}
