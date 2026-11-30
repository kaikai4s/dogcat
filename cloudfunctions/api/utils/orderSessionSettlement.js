const { getOrderSessionPricing } = require('./orderSessionPricing')

function allocateCents(total, weights) {
  const sum = weights.reduce((a, b) => a + b, 0)
  if (!sum) return weights.map(() => 0)
  const rows = weights.map((weight, index) => {
    const numerator = BigInt(total) * BigInt(weight)
    return { index, amount: Number(numerator / BigInt(sum)), remainder: numerator % BigInt(sum) }
  })
  let remainder = total - rows.reduce((a, b) => a + b.amount, 0)
  for (const row of [...rows].sort((a, b) => a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1)) {
    if (!remainder) break
    row.amount++
    remainder--
  }
  return rows.map(row => row.amount)
}

function freezeSessionStaff(order, sessions = order.serviceSessions || []) {
  const pricing = getOrderSessionPricing(order, sessions)
  const paid = pricing.map(row => Math.round(row.payAmount * 100))
  const settlementPricing = Number(order.staffPriceSubsidyAmount) > 0 && order.priceSnapshot?.certifiedAmount != null
    ? getOrderSessionPricing({ ...order, amount: order.priceSnapshot.certifiedAmount,
      payAmount: order.staffSettlementPayAmount, priceSnapshot: { ...order.priceSnapshot, sessionPricing: order.priceSnapshot.certifiedSessionPricing } }, sessions)
    : pricing
  const settlement = allocateCents(Math.round(Number(order.staffSettlementPayAmount ?? order.payAmount ?? 0) * 100), settlementPricing.map(row => Math.round(row.payAmount * 100)))
  const urgentWeights = paid.map((value, index) => order.urgentRewardRemainingOnly && ['completed', 'cancelled'].includes(sessions[index].status) ? 0 : value)
  const urgent = allocateCents(Math.round(Number(order.urgentStaffReward || 0) * 100), urgentWeights)
  return sessions.map((session, index) => session.staffOpenid ? {
    ...session,
    settlementPayAmount: session.settlementPayAmount ?? settlement[index] / 100,
    urgentStaffReward: session.urgentStaffReward ?? (order.isUrgent ? urgent[index] / 100 : 0),
    ...((session.commissionRate ?? order.staffCommissionRate ?? order.commissionRate) != null
      ? { commissionRate: session.commissionRate ?? order.staffCommissionRate ?? order.commissionRate } : {})
  } : {
    ...session, staffOpenid: order.staffOpenid || '', staffUserId: order.staffUserId || '',
    staffProfileId: order.staffProfileId || '', staffName: order.staffName || '',
    settlementPayAmount: settlement[index] / 100, urgentStaffReward: order.isUrgent ? urgent[index] / 100 : 0,
    ...((order.staffCommissionRate ?? order.commissionRate) != null ? { commissionRate: order.staffCommissionRate ?? order.commissionRate } : {})
  })
}

function sessionRefundTotals(order, refunds) {
  const pricing = getOrderSessionPricing(order)
  const totals = pricing.map(() => 0)
  const paid = pricing.map(row => Math.round(row.payAmount * 100))
  for (const refund of [...refunds].filter(row => row.status === 'success').sort((a, b) => Number(Array.isArray(a.sessionRefunds)) - Number(Array.isArray(b.sessionRefunds)) || String(a._id).localeCompare(String(b._id)))) {
    const amount = Math.round(Number(refund.refundAmount) * 100)
    const remaining = paid.map((value, index) => Math.max(0, value - totals[index]))
    let allocated
    if (Array.isArray(refund.sessionRefunds)) {
      allocated = pricing.map(row => Math.round(Number(refund.sessionRefunds.find(item => Number(item.index) === Number(row.index))?.amount || 0) * 100))
      if (allocated.reduce((a, b) => a + b, 0) !== amount || allocated.some((value, index) => value < 0 || value > remaining[index])) throw new Error('退款场次分摊异常，请核对原退款单')
    } else {
      if (amount > remaining.reduce((a, b) => a + b, 0)) throw new Error('场次累计退款超过实付金额')
      allocated = allocateCents(amount, remaining)
    }
    allocated.forEach((value, index) => { totals[index] += value })
  }
  return new Map(pricing.map((row, index) => [Number(row.index), totals[index]]))
}

module.exports = { allocateCents, freezeSessionStaff, sessionRefundTotals }
