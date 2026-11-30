const test = require('node:test')
const assert = require('node:assert/strict')
const { createCollectionStore } = require('./helpers')
const { allocateCents, freezeSessionStaff, sessionRefundTotals } = require('../../cloudfunctions/api/utils/orderSessionSettlement')
const { matchesHistoricalSession } = require('../../cloudfunctions/api/utils/checkinVisit')

const sessions = [
  { index: 1, status: 'completed', staffOpenid: 'old', startedAt: 100000, finishedAt: 200000 },
  { index: 2, status: 'pending' },
  { index: 3, status: 'pending' }
]

test('session settlement freezes original ownership and fills missing financial snapshots', () => {
  const order = { amount: 300, payAmount: 300, staffSettlementPayAmount: 360, staffOpenid: 'old', staffCommissionRate: 0.6, serviceSessions: sessions }
  const frozen = freezeSessionStaff(order)
  assert.equal(frozen[0].commissionRate, 0.6)
  assert.equal(frozen[0].settlementPayAmount, 120)
  const pending = frozen.map(session => session.status === 'completed' ? session : { index: session.index, status: 'pending' })
  const reassigned = freezeSessionStaff({ ...order, staffOpenid: 'new', staffCommissionRate: 0.8, staffSettlementPayAmount: 300 }, pending)
  assert.equal(reassigned[0].staffOpenid, 'old')
  assert.equal(reassigned[0].commissionRate, 0.6)
  assert.equal(reassigned[0].settlementPayAmount, 120)
  assert.equal(reassigned[1].staffOpenid, 'new')
  assert.equal(reassigned[1].commissionRate, 0.8)
  assert.equal(reassigned[1].settlementPayAmount, 100)
})

test('certified subsidy uses frozen certified session weights without rewriting completed amounts', () => {
  const visits = [
    { index: 1, status: 'completed', startTime: '2099-09-29 10:00', staffOpenid: 'old', settlementPayAmount: 80, commissionRate: 0.6 },
    { index: 2, status: 'pending', startTime: '2099-09-30 10:00' }
  ]
  const frozen = freezeSessionStaff({ amount: 200, payAmount: 160, staffSettlementPayAmount: 260,
    staffPriceSubsidyAmount: 100, staffOpenid: 'new', staffCommissionRate: 0.8, serviceSessions: visits,
    priceSnapshot: { certifiedAmount: 300, certifiedSessionPricing: visits.map((row, index) => ({ startTime: row.startTime, amount: index ? 200 : 100 })) }
  })
  assert.equal(frozen[0].settlementPayAmount, 80)
  assert.equal(frozen[0].staffOpenid, 'old')
  assert.equal(frozen[1].settlementPayAmount, 173.33)
  assert.equal(frozen[1].commissionRate, 0.8)
})

test('cent allocation preserves totals and uses stable remainder ordering', () => {
  assert.deepEqual(allocateCents(101, [1, 1, 1]), [34, 34, 33])
  assert.deepEqual(allocateCents(101, [0, 1, 1]), [0, 51, 50])
  assert.deepEqual(allocateCents(0, [0, 0]), [0, 0])
})

test('session refunds preserve cancellation allocation and reject excess per-session refunds', () => {
  const order = { amount: 300, payAmount: 300, serviceSessions: sessions }
  const refund = { _id: 'cancel', status: 'success', refundAmount: 180, sessionRefunds: [{ index: 2, amount: 80 }, { index: 3, amount: 100 }] }
  assert.deepEqual([...sessionRefundTotals(order, [refund])], [[1, 0], [2, 8000], [3, 10000]])
  const later = { _id: 'after', status: 'success', refundAmount: 120, sessionRefunds: [{ index: 1, amount: 100 }, { index: 2, amount: 20 }] }
  assert.deepEqual([...sessionRefundTotals(order, [later, refund])], [[1, 10000], [2, 10000], [3, 10000]])
  assert.throws(() => sessionRefundTotals(order, [refund, { ...later, refundAmount: 121, sessionRefunds: [{ index: 1, amount: 100 }, { index: 2, amount: 21 }] }]), /退款场次分摊异常/)
})

test('historical evidence is limited to completed sessions belonging to that staff', () => {
  const order = { serviceSessions: sessions }
  assert.equal(matchesHistoricalSession({ staffOpenid: 'old', serviceSessionIndex: 1 }, order, 'old'), true)
  assert.equal(matchesHistoricalSession({ staffOpenid: 'old', serviceSessionIndex: 2 }, order, 'old'), false)
  assert.equal(matchesHistoricalSession({ staffOpenid: 'new', serviceSessionIndex: 1 }, order, 'old'), false)
  assert.equal(matchesHistoricalSession({ staffOpenid: 'old', recordedAt: 150000 }, order, 'old'), true)
  assert.equal(matchesHistoricalSession({ staffOpenid: 'old', recordedAt: 250000 }, order, 'old'), false)
  assert.equal(matchesHistoricalSession({ staffOpenid: 'old' }, order, 'old'), false)
})

test('historical access requires completed ownership and never grants current service writes', async () => {
  const db = createCollectionStore({ orders: [{ _id: 'order', status: 'assigned', staffOpenid: 'new', clientOpenid: 'client', address: 'secret', securityPassword: '1234', serviceSessions: sessions }] })
  const service = require('../../cloudfunctions/api/services/orderAccess')({
    db, ORDER_STATUS: { PAID: 'paid' },
    getUser: async openid => ({ _id: openid, roles: ['staff'], status: 'active' }),
    expireUnacceptedOrder: async (id, order) => order,
    isAdminDeletedOrder: () => false, isOpenOrder: () => false
  })
  await assert.rejects(service.getOrderForAccess('old', 'order'), /无权访问/)
  const { order } = await service.getOrderForAccess('old', 'order', { allowHistorical: true })
  assert.equal(order.historicalStaffView, true)
  assert.equal(order.address, undefined)
  assert.equal(order.securityPassword, undefined)
  assert.equal(order.staffOpenid, undefined)
  assert.equal(order.serviceSessions.length, 1)
  await assert.rejects(service.requireStaffOrder('old', 'order'), /无权访问/)
  await assert.rejects(service.getOrderForAccess('original', 'order', { allowHistorical: true }), /无权访问/)
})
