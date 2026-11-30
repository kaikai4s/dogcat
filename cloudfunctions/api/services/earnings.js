const { readDocuments, readOptionalDocument } = require('../utils/documentPages')
const { getOrderSessionPricing } = require('../utils/orderSessionPricing')
const { allocateCents, freezeSessionStaff, sessionRefundTotals } = require('../utils/orderSessionSettlement')

module.exports = function createService({
  db,
  getSystemSettings,
  now,
  parseDateValue,
  releaseWechatTransferQuota,
  offsetStaffDebt,
  lockStaffFunds
}) {
  function splitOrderCents(grossCents, rate) {
    const platformCents = Math.round(grossCents * (1 - rate))
    return { platformCents, staffCents: grossCents - platformCents }
  }

  async function hasSuccessfulMockPayment(reader, orderId) {
    const payments = (await reader.collection('payments').where({
      orderId, status: db.command.in(['success', 'paid'])
    }).limit(2).get()).data || []
    return payments.some(payment => payment.channel === 'mock')
  }

  async function isMockEarning(earning) {
    if (earning.isMock === true || earning.paymentChannel === 'mock') return true
    if (!earning.orderId) return false
    if (await hasSuccessfulMockPayment(db, earning.orderId)) return true
    const order = await readOptionalDocument(db, 'orders', earning.orderId)
    return order?.paymentChannel === 'mock' || order?.isMockPayment === true
  }

  async function quarantineMockEarning(earning, status, time) {
    await db.runTransaction(async tx => {
      const latest = await readOptionalDocument(tx, 'staff_earnings', earning._id)
      if (!latest || latest.status !== status) return
      await tx.collection('staff_earnings').doc(earning._id).update({ data: {
        status: 'mock_settled', isMock: true, paymentChannel: 'mock', isWithdrawable: false,
        mockReason: '历史模拟测试订单自动订正隔离', updatedAt: time
      } })
      const log = await readOptionalDocument(tx, 'finance_logs', earning._id)
      if (log && log.targetId === earning._id && ['staff_earning_created', 'staff_earning_mock_created'].includes(log.action)) {
        await tx.collection('finance_logs').doc(earning._id).update({ data: {
          action: 'staff_earning_mock_created', amountDelta: 0,
          detail: { ...(log.detail || {}), paymentChannel: 'mock', isMock: true, isWithdrawable: false }
        } })
      }
    })
  }

  async function resolveStaffCommissionRate(order, defaultRate) {
    const fallback = Number(defaultRate)
    if (order?.sessionSettlementVersion === 1 && order.staffCommissionRate != null) {
      const frozen = Number(order.staffCommissionRate)
      if (!Number.isFinite(frozen) || frozen < 0 || frozen > 1) throw new Error('场次提成比例异常，请联系管理员核对')
      return frozen
    }
    if (!order?.staffOpenid) return fallback
    const direct = order.staffProfileId ? await readOptionalDocument(db, 'staff_profiles', order.staffProfileId) : null
    const profile = direct?.openid === order.staffOpenid ? direct
      : ((await db.collection('staff_profiles').where({ openid: order.staffOpenid }).limit(1).get()).data || [])[0]
    const override = profile?.commissionRateOverride
    if (override === undefined || override === null || override === '') return fallback
    const rate = Number(override)
    if (!Number.isFinite(rate) || rate < 0 || rate > 1) throw new Error('宠托师个人提成比例异常，请联系管理员核对')
    return rate
  }

  async function calculateStaffEarningForOrder(order) {
    if (!order) return { earningAmount: 0, commissionRate: 0.7 }
    if (order.isUrgent && Number(order.urgentStaffReward) > 0) {
      const urgentReward = Number(order.urgentStaffReward)
      return {
        earningAmount: urgentReward,
        commissionRate: 1,
        isUrgent: true,
        urgentBonus: Number(order.urgentBonus || 0)
      }
    }
    if (!order.payAmount && !order.staffSettlementPayAmount) return { earningAmount: 0, commissionRate: 0.7 }
    const settings = await getSystemSettings()
    const rate = await resolveStaffCommissionRate(order, settings.settlement.staffCommissionRate ?? 0.7)
    const grossCents = Math.round(Number(order.staffSettlementPayAmount ?? order.payAmount ?? 0) * 100)
    const { staffCents } = splitOrderCents(grossCents, rate)
    const earningAmount = staffCents / 100
    return { earningAmount, commissionRate: rate }
  }

  function calculateAvailableAt(completedAt, delayDays) {
    const base = parseDateValue(completedAt) || now()
    return new Date(base.getTime() + Math.max(Number(delayDays || 0), 0) * 86400000)
  }

  async function ensureStaffEarning(order, completedAt = now(), options = {}) {
    if (!order || !order._id || !order.staffOpenid) return null
    if (order.sessionSettlementVersion === 1 && !options.sessionIndex) {
      const execute = async transaction => {
        const existing = await readDocuments(transaction, db.command, 'staff_earnings', { orderId: order._id })
        if (existing.some(row => !row.sessionIndex)) throw new Error('已有整单收益，请先核对后再启用场次结算')
        const sessions = freezeSessionStaff(order)
        const pricing = getOrderSessionPricing(order, sessions)
        const refunds = await readDocuments(transaction, db.command, 'refunds', { orderId: order._id })
        const refunded = sessionRefundTotals(order, refunds)
        const requestedDeduction = Math.round(Number(options.deductAmount ?? order.adminManualDeductEarning ?? 0) * 100)
        const deducted = existing.filter(row => row.staffOpenid === order.staffOpenid)
          .reduce((sum, row) => sum + Math.round(Number(row.deductAmount || 0) * 100), 0)
        const remainingDeduction = Math.max(0, requestedDeduction - deducted)
        const deductionWeights = []
        for (const session of sessions) {
          const eligible = session.staffOpenid === order.staffOpenid && !existing.some(row => Number(row.sessionIndex) === Number(session.index)) &&
            (session.status === 'completed' || options.includeUnservedSessions)
          const reward = eligible && remainingDeduction ? await calculateStaffEarningForOrder({ ...order,
            staffSettlementPayAmount: session.settlementPayAmount, staffCommissionRate: session.commissionRate,
            isUrgent: Number(session.urgentStaffReward) > 0, urgentStaffReward: session.urgentStaffReward }) : null
          deductionWeights.push(reward ? Math.round(reward.earningAmount * 100) : 0)
        }
        if (remainingDeduction > deductionWeights.reduce((sum, value) => sum + value, 0)) throw new Error('违规扣除金额不能大于当前宠托师尚未结算场次收益')
        const deductions = allocateCents(remainingDeduction, deductionWeights)
        const entries = []
        for (const [index, session] of sessions.entries()) {
          if (session.status !== 'completed' && !options.includeUnservedSessions) continue
          if (!session.staffOpenid) continue
          const entry = await ensureStaffEarning({ ...order, ...session, _id: order._id,
            payAmount: pricing[index].payAmount, staffSettlementPayAmount: session.settlementPayAmount ?? pricing[index].payAmount,
            isUrgent: Number(session.urgentStaffReward) > 0, urgentStaffReward: Number(session.urgentStaffReward || 0),
            staffCommissionRate: session.commissionRate ?? order.staffCommissionRate,
            adminManualDeductEarning: deductions[index] / 100
          }, session.finishedAt || completedAt, { ...options, deductAmount: deductions[index] / 100, transaction, sessionIndex: session.index,
            sessionRefundedAmount: (refunded.get(Number(session.index)) || 0) / 100 })
          if (entry) entries.push(entry)
        }
        return entries.length ? { ...entries[entries.length - 1], amount: entries.reduce((sum, row) => sum + Math.round(Number(row.amount) * 100), 0) / 100,
          deductAmount: entries.filter(row => row.staffOpenid === order.staffOpenid).reduce((sum, row) => sum + Math.round(Number(row.deductAmount || 0) * 100), 0) / 100,
          sessionEarnings: entries } : null
      }
      return options.transaction ? execute(options.transaction) : db.runTransaction(execute)
    }
    const settings = await getSystemSettings()
    const rate = await resolveStaffCommissionRate(order, settings.settlement.staffCommissionRate ?? 0.7)
    const grossCents = Math.round(Number(order.payAmount || 0) * 100)
    const grossAmount = grossCents / 100
    const standardCents = splitOrderCents(grossCents, rate).staffCents
    let baseCents = splitOrderCents(Math.round(Number(order.staffSettlementPayAmount ?? order.payAmount ?? 0) * 100), rate).staffCents
    if (order.isUrgent && Number(order.urgentStaffReward) > 0) {
      baseCents = Math.round(Number(order.urgentStaffReward) * 100)
    }

    const baseAmount = baseCents / 100
    const originalAmount = baseAmount
    let deductCents = 0
    let deductReason = ''
    if (Number(options.deductAmount) > 0) {
      deductCents = Math.min(baseCents, Math.round(Number(options.deductAmount) * 100))
      deductReason = String(options.deductReason || options.reason || '').trim()
    } else if (Number(order.adminManualDeductEarning) > 0) {
      deductCents = Math.min(baseCents, Math.round(Number(order.adminManualDeductEarning) * 100))
      deductReason = String(order.adminManualDeductReason || '').trim()
    }
    const deductAmount = deductCents / 100

    const finalCents = Math.max(0, baseCents - deductCents)
    let earningAmount = options.overrideAmount !== undefined && Number(options.overrideAmount) >= 0
      ? Math.round(Number(options.overrideAmount) * 100) / 100
      : finalCents / 100

    const time = now()
    if (![grossAmount, baseAmount, earningAmount].every(value => Number.isFinite(value) && value >= 0 && Number.isSafeInteger(Math.round(value * 100))) ||
        !Number.isFinite(rate) || rate < 0 || rate > 1) throw new Error('收益金额或分成比例异常，请核对')
    const earning = {
      orderId: order._id,
      orderNo: order.orderNo || '',
      ...(options.sessionIndex ? { sessionIndex: options.sessionIndex } : {}),
      staffOpenid: order.staffOpenid || '',
      staffUserId: order.staffUserId || '',
      staffProfileId: order.staffProfileId || '',
      clientOpenid: order.clientOpenid || '',
      grossAmount,
      commissionRate: rate,
      amount: earningAmount,
      originalAmount,
      platformSubsidyAmount: Math.max(0, baseCents - standardCents) / 100,
      deductAmount,
      deductReason,
      isDeducted: deductAmount > 0,
      completionType: order.completionType || options.completionType || 'normal',
      status: settings.settlement.settlementDelayDays > 0 ? 'pending' : 'available',
      availableAt: calculateAvailableAt(completedAt, settings.settlement.settlementDelayDays),
      withdrawRequestId: '',
      frozenReason: '',
      createdAt: time,
      updatedAt: time
    }
    // 固定订单级 ID + 事务，避免重复点击完单、定时任务和人工完单并发时重复入账。
    // 历史随机 ID 由普通查询发现，再进行事务点读；事务写入统一使用文档操作。
    const earningId = `earning_order_${order._id}${options.sessionIndex ? `_session_${options.sessionIndex}` : ''}`
    const execute = async transaction => {
      async function readEarning(id) {
        try {
          return (await transaction.collection('staff_earnings').doc(id).get()).data || null
        } catch (error) {
          if (String(error.message || error.errMsg || error).includes(`document with _id ${id} does not exist`)) return null
          throw error
        }
      }
      const fixed = await readEarning(earningId)
      if (fixed) return fixed
      const candidate = (await transaction.collection('staff_earnings').where({ orderId: order._id,
        ...(options.sessionIndex ? { sessionIndex: options.sessionIndex } : {}) }).limit(1).get()).data[0]
      if (candidate) {
        const legacy = await readEarning(candidate._id)
        if (legacy && legacy.orderId === order._id) return legacy
      }
      let currentOrder = null
      try { currentOrder = (await transaction.collection('orders').doc(order._id).get()).data } catch (error) {
        if (!String(error.message || error.errMsg).includes(`document with _id ${order._id} does not exist`)) throw error
      }
      const channelCandidate = order.paymentChannel || currentOrder?.paymentChannel || ''
      const isMock = order.isMockPayment === true || currentOrder?.isMockPayment === true || channelCandidate === 'mock' ||
        await hasSuccessfulMockPayment(transaction, order._id)
      const paymentChannel = isMock ? 'mock' : (channelCandidate || 'wechat')
      const value = {
        ...earning,
        paymentChannel,
        isMock,
        isWithdrawable: !isMock,
        mockReason: isMock ? '模拟支付测试订单，不计入真实可提现资金池' : '',
        status: isMock ? 'mock_settled' : earning.status
      }
      value.pendingRefundIds = [...new Set([...(currentOrder?.pendingEarningRefundIds || []), ...(options.pendingRefundIds || [])])]
      // A completion racing a refund may create this ledger after the refund
      // was finalized. Explicit retained-amount overrides already include it.
      const refundedAmount = options.sessionIndex ? options.sessionRefundedAmount : currentOrder?.refundedAmount
      if (options.overrideAmount === undefined && Number(refundedAmount) > 0 && grossCents > 0) {
        const refundedCents = Math.round(Number(refundedAmount) * 100)
        if (!Number.isSafeInteger(refundedCents) || refundedCents > grossCents) throw new Error('订单已退款金额异常，请核对收益')
        const deduction = Math.min(Math.round(value.amount * 100), Math.round(baseCents * refundedCents / grossCents))
        value.amount = (Math.round(value.amount * 100) - deduction) / 100
        value.deductedAmount = deduction / 100
        if (value.amount === 0) value.status = 'refunded_void'
      }
      if (currentOrder?.frozenEarningIncidentId) {
        const incidentId = currentOrder.frozenEarningIncidentId
        const incident = (await transaction.collection('order_incidents').doc(incidentId).get()).data
        if (!incident || incident.orderId !== order._id || incident.staffOpenid !== order.staffOpenid) throw new Error('预冻结纠纷归属异常')
        Object.assign(value, { status: 'frozen', frozenIncidentId: incidentId, frozenFromStatus: value.status })
        await transaction.collection('order_incidents').doc(incidentId).update({ data: {
          frozenEarningIds: [...new Set([...(incident.frozenEarningIds || []), earningId])], updatedAt: time
        } })
      }
      if (currentOrder) await transaction.collection('orders').doc(order._id).update({ data: { earningRevision: Number(currentOrder.earningRevision || 0) + 1 } })
      await transaction.collection('staff_earnings').doc(earningId).set({ data: value })
      await transaction.collection('finance_logs').doc(earningId).set({ data: {
        action: isMock ? 'staff_earning_mock_created' : 'staff_earning_created',
        targetType: 'staff_earning',
        targetId: earningId,
        orderId: order._id,
        staffOpenid: order.staffOpenid,
        amountDelta: isMock ? 0 : value.amount,
        detail: {
          commissionRate: rate,
          originalAmount,
          deductAmount,
          refundDeductedAmount: value.deductedAmount || 0,
          deductReason,
          isDeducted: deductAmount > 0,
          paymentChannel,
          isMock,
          isWithdrawable: !isMock
        },
        createdAt: time
      } })
      if (!isMock && !order.isUrgent && value.platformSubsidyAmount > 0) {
        await transaction.collection('finance_logs').doc(`${earningId}_price_subsidy`).set({ data: {
          action: 'staff_price_subsidy', targetType: 'staff_earning', targetId: earningId,
          orderId: order._id, staffOpenid: order.staffOpenid, amountDelta: 0,
          detail: { subsidyAmount: value.platformSubsidyAmount, includedInEarningId: earningId,
            customerPayAmount: grossAmount, settlementPayAmount: Number(order.staffSettlementPayAmount), commissionRate: rate },
          createdAt: time
        } })
      }
      return { _id: earningId, ...value }
    }
    return options.transaction ? execute(options.transaction) : db.runTransaction(execute)
  }

  async function refreshStaffEarnings(openid = '') {
    const time = now()
    const staffToOffset = new Set(openid ? [openid] : [])

    // 1. 回溯清洗存量被误标或历史遗留的模拟收益（状态为 available，但实为 mock 支付）以及已释放/驳回提现单残留的 withdrawRequestId
    try {
      const availQuery = openid ? { staffOpenid: openid, status: 'available' } : { status: 'available' }
      let availCursor = ''
      while (true) {
        const where = { ...availQuery }
        if (availCursor && db.command && typeof db.command.gt === 'function') where._id = db.command.gt(availCursor)
        const res = await db.collection('staff_earnings').where(where).orderBy('_id', 'asc').limit(100).get()
        const availableRows = res.data || []
        for (const earning of availableRows) {
          if (earning.staffOpenid) staffToOffset.add(earning.staffOpenid)
          if (await isMockEarning(earning)) {
            await quarantineMockEarning(earning, 'available', time)
            continue
          }

          // 清理历史已驳回、已释放、转账失败或不存在提现单在 available 收益上残留的无效 withdrawRequestId
          if (earning.withdrawRequestId) {
            await db.runTransaction(async tx => {
              const current = await readOptionalDocument(tx, 'staff_earnings', earning._id)
              if (!current || current.status !== 'available' || current.withdrawRequestId !== earning.withdrawRequestId) return
              // Lookup failures must not be treated as missing requests. Read
              // the request and update the earning atomically with withdrawals.
              const req = await readOptionalDocument(tx, 'withdraw_requests', current.withdrawRequestId)
              // A paid request is evidence of payout, never a releasable hold.
              const isTerminalOrFailed = req?.status !== 'paid' && (!req ||
                ['rejected', 'transfer_failed', 'failed', 'cancelled'].includes(req.status) ||
                req.transferStatus === 'released' ||
                req.transferStatus === 'failed' ||
                (Array.isArray(req.earningIds) && !req.earningIds.includes(earning._id)))
              if (isTerminalOrFailed) {
                await tx.collection('staff_earnings').doc(earning._id).update({
                  data: { withdrawRequestId: '', updatedAt: time }
                })
              }
            })
          }
        }
        if (availableRows.length < 100) break
        availCursor = availableRows[availableRows.length - 1]._id
      }
    } catch (error) {
      throw new Error(`收益支付渠道核对失败：${error.message}`)
    }

    // 2. 正常处理 pending 收益的延期到期转 available 及 pending mock 清洗
    const query = openid ? { staffOpenid: openid, status: 'pending' } : { status: 'pending' }
    let cursor = ''
    while (true) {
      const where = { ...query }
      if (cursor) where._id = db.command.gt(cursor)
      const res = await db.collection('staff_earnings').where(where).orderBy('_id', 'asc').limit(100).get()
      const rows = res.data || []
      for (const earning of rows) {
        if (earning.staffOpenid) staffToOffset.add(earning.staffOpenid)
        if (await isMockEarning(earning)) {
          await quarantineMockEarning(earning, 'pending', time)
          continue
        }
        const availableAt = parseDateValue(earning.availableAt)
        if (availableAt && availableAt.getTime() <= time.getTime()) {
          await db.collection('staff_earnings').where({ _id: earning._id, status: 'pending' }).update({ data: { status: 'available', updatedAt: time } })
        }
      }
      if (rows.length < 100) break
      cursor = rows[rows.length - 1]._id
    }
    for (const staffOpenid of staffToOffset) await offsetStaffDebt(staffOpenid)
  }

  function summarizeStaffEarnings(earnings = []) {
    return earnings.reduce((summary, earning) => {
      const amount = Number(earning.amount || 0)
      const isMock = earning.isMock === true || earning.paymentChannel === 'mock' || earning.status === 'mock_settled'
      if (isMock) {
        summary.mockTotal = Math.round((summary.mockTotal + amount) * 100) / 100
        return summary
      }
      summary.total = Math.round((summary.total + amount) * 100) / 100
      const redeemed = Number(earning.redeemedAmount || 0)
      const debtOffset = Number(earning.debtOffsetAmount || 0)
      summary.debtOffset = Math.round((summary.debtOffset + debtOffset) * 100) / 100
      summary.debtAmount = Math.round((summary.debtAmount + Number(earning.overpaidDebtAmount || 0)) * 100) / 100
      summary.debtRepaid = Math.round((summary.debtRepaid + Number(earning.overpaidDebtRepaidAmount || 0)) * 100) / 100
      summary.total = Math.round((summary.total + redeemed + debtOffset) * 100) / 100
      summary.redeemed = Math.round((summary.redeemed + redeemed) * 100) / 100
      if (earning.status === 'pending') summary.pending = Math.round((summary.pending + amount) * 100) / 100
      const availableHeld = earning.status === 'available' && Boolean(earning.withdrawRequestId || earning.frozenIncidentId || earning.pendingRefundIds?.length)
      if (earning.status === 'available' && !availableHeld) summary.available = Math.round((summary.available + amount) * 100) / 100
      if (earning.status === 'withdrawing') summary.withdrawing = Math.round((summary.withdrawing + amount) * 100) / 100
      if (earning.status === 'withdrawn') summary.withdrawn = Math.round((summary.withdrawn + amount) * 100) / 100
      if (earning.status === 'frozen' || availableHeld) summary.frozen = Math.round((summary.frozen + amount) * 100) / 100
      return summary
    }, { total: 0, pending: 0, available: 0, withdrawing: 0, withdrawn: 0, frozen: 0, mockTotal: 0, redeemed: 0, debtOffset: 0, debtAmount: 0, debtRepaid: 0 })
  }

  const { adjustStaffEarningsForRefund } = require('./refundEarnings')({ db, now, parseDateValue, releaseWechatTransferQuota, lockStaffFunds })

  function buildOrderProfitSummary(order, actualEarning = null, commissionRate = 0.7) {
    if (Array.isArray(actualEarning)) {
      const entries = order?.sessionSettlementVersion === 1 ? actualEarning : actualEarning.slice(0, 1)
      actualEarning = entries.length ? { ...entries[0],
        ...Object.fromEntries(['amount', 'redeemedAmount', 'debtOffsetAmount', 'overpaidDebtRepaidAmount', 'deductAmount', 'platformSubsidyAmount'].map(key => [key,
          entries.reduce((sum, row) => sum + Math.round(Number(row[key] || 0) * 100), 0) / 100])),
        ...(order?.sessionSettlementVersion === 1 ? { sessionEarnings: entries } : {})
      } : null
    }
    if (!order) {
      return {
        hasPayment: false,
        payAmount: 0,
        refundAmount: 0,
        pendingRefundAmount: 0,
        netPayAmount: 0,
        staffReward: 0,
        platformProfit: 0,
        commissionRate: 0.7,
        commissionRateText: '70%',
        platformProfitRateText: '30%',
        isUrgent: false,
        isSubsidy: false,
        subsidyAmount: 0,
        deductAmount: 0,
        settlementStatus: 'unpaid',
        settlementStatusText: '未付款'
      }
    }

    const payAmount = Number(order.payAmount || 0)
    const isRefunding = order.paymentStatus === 'refunding' || order.refundStatus === 'processing'
    // refundAmount on an order includes reserved requests. Only confirmed
    // successes reduce revenue; legacy terminal rows may lack refundedAmount.
    const refundAmount = Number(order.refundedAmount ?? (isRefunding || ['failed', 'applied', 'rejected'].includes(order.refundStatus) ? 0 : order.refundAmount) ?? 0)
    const pendingRefundAmount = isRefunding ? Math.max(0, Math.round((Number(order.refundAmount || 0) - refundAmount) * 100) / 100) : 0
    const netPayAmount = Math.max(0, Math.round((payAmount - refundAmount) * 100) / 100)
    const rate = Number(actualEarning?.commissionRate ?? commissionRate ?? 0.7)
    const ratePercentText = `${Math.round(rate * 100)}%`
    const platformRatePercentText = `${Math.max(0, 100 - Math.round(rate * 100))}%`

    const isPaid = Boolean(order.paidAt) || ['paid', 'refunding', 'refunded'].includes(order.paymentStatus) ||
      (!order.paymentStatus && ['paid', 'assigned', 'on_the_way', 'in_service', 'day_completed', 'pending_confirm', 'completed'].includes(order.status))

    if (!isPaid || payAmount <= 0) {
      return {
        hasPayment: false,
        payAmount,
        refundAmount,
        pendingRefundAmount,
        netPayAmount: 0,
        staffReward: 0,
        platformProfit: 0,
        commissionRate: rate,
        commissionRateText: ratePercentText,
        platformProfitRateText: platformRatePercentText,
        isUrgent: Boolean(order.isUrgent),
        isSubsidy: false,
        subsidyAmount: 0,
        deductAmount: 0,
        settlementStatus: 'unpaid',
        settlementStatusText: '未支付'
      }
    }

    const isFullyRefunded = !isRefunding && netPayAmount <= 0 && refundAmount >= payAmount
    const actualStaffReward = actualEarning && typeof actualEarning.amount === 'number'
      ? Math.round((actualEarning.amount + Number(actualEarning.redeemedAmount || 0) + Number(actualEarning.debtOffsetAmount || 0) - Number(actualEarning.overpaidDebtRepaidAmount || 0)) * 100) / 100
      : null
    if (isFullyRefunded && !actualStaffReward) {
      return {
        hasPayment: true,
        payAmount,
        refundAmount,
        pendingRefundAmount,
        netPayAmount: 0,
        staffReward: 0,
        platformProfit: 0,
        commissionRate: rate,
        commissionRateText: ratePercentText,
        platformProfitRateText: platformRatePercentText,
        isUrgent: Boolean(order.isUrgent),
        isSubsidy: false,
        subsidyAmount: 0,
        deductAmount: 0,
        settlementStatus: 'refunded',
        settlementStatusText: '已全额退款 (无收益)'
      }
    }

    let staffReward = 0
    let deductAmount = 0
    let commissionText = ratePercentText
    const isUrgent = Boolean(order.isUrgent && Number(order.urgentStaffReward) > 0)
    const isFixedUrgentReward = isUrgent && order.completionType !== 'admin_manual'

    if (actualStaffReward !== null) {
      staffReward = actualStaffReward
      deductAmount = Number(actualEarning.deductAmount || 0)
      if (actualEarning.sessionEarnings) {
        commissionText = '按各场次冻结标准结算'
      } else if (isFixedUrgentReward) {
        commissionText = '加急补贴一口价'
      } else if (actualEarning.commissionRate !== undefined && actualEarning.commissionRate !== null) {
        commissionText = `${Math.round(actualEarning.commissionRate * 100)}%`
      }
    } else if (order.completionType === 'admin_manual' && order.adminManualStaffReward !== undefined) {
      staffReward = Number(order.adminManualStaffReward)
      deductAmount = Number(order.adminManualDeductEarning || 0)
    } else if (isUrgent) {
      staffReward = Number(order.urgentStaffReward)
      commissionText = '加急补贴一口价'
      if (Number(order.adminManualDeductEarning) > 0) {
        deductAmount = Number(order.adminManualDeductEarning)
        staffReward = Math.max(0, staffReward - deductAmount)
      }
    } else {
      const settlementCents = Math.round(Number(order.staffSettlementPayAmount ?? payAmount) * 100)
      const netSettlementCents = Math.max(0, Math.round(settlementCents * netPayAmount / payAmount))
      staffReward = splitOrderCents(netSettlementCents, rate).staffCents / 100
      if (Number(order.adminManualDeductEarning) > 0) {
        deductAmount = Number(order.adminManualDeductEarning)
        staffReward = Math.max(0, staffReward - deductAmount)
      }
    }

    staffReward = Math.round(staffReward * 100) / 100
    const netPayCents = Math.max(0, Math.round(netPayAmount * 100))
    const staffRewardCents = Math.round(staffReward * 100)
    const platformProfit = (netPayCents - staffRewardCents) / 100
    const isSubsidy = platformProfit < 0
    const subsidyAmount = isSubsidy ? Math.abs(platformProfit) : 0

    let settlementStatus = 'estimated'
    let settlementStatusText = '履约中 (预计收益)'
    if (order.status === 'completed' || (actualEarning && ['available', 'withdrawn', 'pending'].includes(actualEarning.status))) {
      settlementStatus = 'settled'
      settlementStatusText = actualEarning && actualEarning.status === 'withdrawn' ? '已结算并提现' : '已完单结算入账'
    } else if (order.status === 'cancelled') {
      settlementStatus = 'cancelled'
      settlementStatusText = '已取消订单结算'
    }
    if (isRefunding) {
      settlementStatus = 'refunding'
      settlementStatusText = '退款处理中，收益待确认'
    } else if (isFullyRefunded) {
      settlementStatus = 'refunded'
      settlementStatusText = '已全额退款'
    }

    return {
      hasPayment: true,
      payAmount,
      refundAmount,
      pendingRefundAmount,
      netPayAmount,
      staffReward,
      platformProfit,
      commissionRate: rate,
      commissionRateText: commissionText,
      platformProfitRateText: isFixedUrgentReward ? (isSubsidy ? '平台补贴差额' : '固定奖励后留存') : (isSubsidy ? '平台加急补贴' : platformRatePercentText),
      isUrgent,
      isFixedUrgentReward,
      isSubsidy,
      subsidyAmount,
      deductAmount,
      settlementStatus,
      settlementStatusText
    }
  }

  return {
    resolveStaffCommissionRate,
    calculateStaffEarningForOrder,
    calculateAvailableAt,
    ensureStaffEarning,
    refreshStaffEarnings,
    summarizeStaffEarnings,
    adjustStaffEarningsForRefund,
    buildOrderProfitSummary
  }
}
