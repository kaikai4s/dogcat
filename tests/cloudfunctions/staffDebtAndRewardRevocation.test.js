const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')
const { createCollectionStore } = require('./helpers')
const now = () => new Date('2026-11-30T08:00:00Z')

function rewards(db) {
  const context = { db, now, safeText: String, getMemberLevels: async () => [], calcMemberLevel: total => ({ memberLevel: total >= 100 ? 2 : 1 }) }
  Object.assign(context, require('../../cloudfunctions/api/services/points')(context))
  Object.assign(context, require('../../cloudfunctions/api/services/retroCards')(context))
  Object.assign(context, require('../../cloudfunctions/api/services/orderRewardRevocation')(context))
  return context
}

test('debt offset consumes only unencumbered real earnings and is idempotent', async () => {
  const db = createCollectionStore({ staff_earnings: [
    { _id: 'debt', staffOpenid: 'staff', status: 'withdrawn', amount: 20, overpaidDebtAmount: 8 },
    { _id: 'available', staffOpenid: 'staff', status: 'available', amount: 10 },
    { _id: 'held', staffOpenid: 'staff', status: 'available', amount: 100, pendingRefundIds: ['refund'] },
    { _id: 'mock', staffOpenid: 'staff', status: 'available', amount: 100, isMock: true }
  ] })
  const service = require('../../cloudfunctions/api/services/staffDebt')({ db, crypto, now })
  await assert.rejects(db.runTransaction(tx => service.assertStaffDebtCleared(tx, 'staff')), /待追回收益/)
  assert.deepEqual(await service.offsetStaffDebt('staff'), { offsetAmount: 8, debtAmount: 0 })
  assert.equal(db.state.staff_earnings.find(row => row._id === 'available').amount, 2)
  assert.equal(db.state.staff_earnings.find(row => row._id === 'debt').overpaidDebtRepaidAmount, 8)
  assert.deepEqual(await service.offsetStaffDebt('staff'), { offsetAmount: 0, debtAmount: 0 })
  assert.equal(db.state.finance_logs.length, 1)
  await db.runTransaction(tx => service.assertStaffDebtCleared(tx, 'staff'))
})

test('debt offset continues across transaction batches without leaving usable earnings blocked', async () => {
  const db = createCollectionStore({ staff_earnings: [
    ...Array.from({ length: 45 }, (_, index) => ({ _id: `debt_${index}`, staffOpenid: 'staff', status: 'withdrawn', amount: 1, overpaidDebtAmount: 1 })),
    { _id: 'source', staffOpenid: 'staff', status: 'available', amount: 50 }
  ] })
  const service = require('../../cloudfunctions/api/services/staffDebt')({ db, crypto, now })
  assert.deepEqual(await service.offsetStaffDebt('staff'), { offsetAmount: 45, debtAmount: 0 })
  assert.equal(db.state.staff_earnings.find(row => row._id === 'source').amount, 5)
  assert.equal(db.state.finance_logs.length, 45)
  assert.deepEqual(await service.offsetStaffDebt('staff'), { offsetAmount: 0, debtAmount: 0 })
})

test('later refunds do not resurrect already repaid debt and offset earnings remain recoverable', async () => {
  const db = createCollectionStore({ staff_earnings: [
    { _id: 'debt', orderId: 'original', staffOpenid: 'staff', status: 'withdrawn', amount: 100, originalAmount: 100, overpaidDebtAmount: 40 },
    { _id: 'source', orderId: 'later', staffOpenid: 'staff', status: 'available', amount: 40, originalAmount: 40 }
  ] })
  const context = { db, crypto, now, parseDateValue: value => new Date(value) }
  Object.assign(context, require('../../cloudfunctions/api/services/staffDebt')(context))
  Object.assign(context, require('../../cloudfunctions/api/services/refundEarnings')(context))
  await context.offsetStaffDebt('staff')
  await context.adjustStaffEarningsForRefund('original', 10, 100, '', null, { refundId: 'partial', cumulativeRefundAmount: 50 })
  assert.equal(db.state.staff_earnings.find(row => row._id === 'debt').overpaidDebtAmount, 10)
  await context.adjustStaffEarningsForRefund('original', 50, 100, '', null, { refundId: 'full', cumulativeRefundAmount: 100 })
  const original = db.state.staff_earnings.find(row => row._id === 'debt')
  assert.equal(original.overpaidDebtAmount, 60)
  assert.equal(original.overpaidDebtRepaidAmount, 40)
  await context.adjustStaffEarningsForRefund('later', 40, 40, '', null, { refundId: 'later-full', cumulativeRefundAmount: 40 })
  assert.equal(db.state.staff_earnings.find(row => row._id === 'source').overpaidDebtAmount, 40)
  assert.equal(await context.getStaffDebt('staff'), 100)
})

test('full refund recomputes intern effective completions without blindly decrementing legacy counters', async () => {
  const refunded = { _id: 'refund', staffOpenid: 'staff', staffProfileId: 'profile', status: 'completed' }
  const db = createCollectionStore({ orders: [refunded,
    { _id: 'valid', staffOpenid: 'staff', status: 'completed', payAmount: 100 },
    { _id: 'old-refund', staffOpenid: 'staff', status: 'completed', paymentStatus: 'refunded' },
    { _id: 'cumulative', staffOpenid: 'staff', status: 'completed', payAmount: 100, refundedAmount: 100 }
  ], staff_profiles: [{ _id: 'profile', openid: 'staff', staffLevel: 'intern', completedOrderCount: 9, internCompletedOrderCount: 4 }] })
  const service = rewards(db)
  await db.runTransaction(tx => service.revokeOrderCompletionRewards(refunded, tx))
  assert.equal(db.state.staff_profiles[0].internCompletedOrderCount, 1)
  assert.equal(db.state.staff_profiles[0].completedOrderCount, 9)
})

test('full refund reverses actual rewards once, records spent reward debt and preserves reviews', async () => {
  const db = createCollectionStore({
    users: [{ _id: 'user', openid: 'client', points: 2, totalPoints: 120, completedOrderCount: 3, retroCardCount: 0 }],
    orders: [{ _id: 'order', clientOpenid: 'client', clientOrderCounted: true }],
    point_logs: [
      { _id: 'complete', openid: 'client', sourceType: 'order_complete', sourceId: 'order', delta: 20, multiplier: 2 },
      { _id: 'review', openid: 'client', sourceType: 'order_review', sourceId: 'order', delta: 10 }
    ],
    retro_card_logs: [{ _id: 'milestone', openid: 'client', sourceType: 'order_complete_milestone', sourceId: 'order', delta: 1 }],
    service_reviews: [{ _id: 'review', orderId: 'order', rating: 1, status: 'visible' }]
  })
  const service = rewards(db)
  const revoke = () => db.runTransaction(async tx => service.revokeOrderCompletionRewards((await tx.collection('orders').doc('order').get()).data, tx))
  await revoke()
  await revoke()
  const user = db.state.users[0]
  assert.equal(user.points, 0)
  assert.equal(user.pointsRewardDebt, 28)
  assert.equal(user.totalPoints, 90)
  assert.equal(user.memberLevel, 1)
  assert.equal(user.completedOrderCount, 2)
  assert.equal(user.retroCardRewardDebt, 1)
  assert.equal(db.state.service_reviews[0].rating, 1)
  await service.addPoints('client', 'user', 30, 'new_reward', 'next', '后续奖励')
  await service.grantRetroCards('client', 'user', 2, 'new_reward', 'next', '后续奖励')
  const refreshed = db.state.users[0]
  assert.equal(refreshed.points, 2)
  assert.equal(refreshed.totalPoints, 92)
  assert.equal(refreshed.pointsRewardDebt, 0)
  assert.equal(refreshed.retroCardCount, 1)
  assert.equal(refreshed.retroCardRewardDebt, 0)
  const log = db.state.point_logs.find(row => row.sourceType === 'new_reward')
  assert.equal(log.grantedDelta, 30)
  assert.equal(log.debtOffset, 28)
  assert.equal(log.delta, 2)
})
