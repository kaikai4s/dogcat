const { readDocuments, readOptionalDocument } = require('../utils/documentPages')

module.exports = function createService({ db, now, addPoints, grantRetroCards }) {
  async function revokeOrderCompletionRewards(order, tx) {
    if (order.completionRewardsRevokedAt) return
    const pointLogs = await readDocuments(tx, db.command, 'point_logs', { openid: order.clientOpenid, sourceId: order._id })
    const grants = pointLogs.filter(log => ['order_complete', 'order_review'].includes(log.sourceType) && Number(log.grantedDelta ?? log.delta) > 0)
    const granted = grants.reduce((sum, log) => sum + Number(log.grantedDelta ?? log.delta), 0)
    const credited = grants.reduce((sum, log) => sum + Math.max(0, Number(log.delta)), 0)
    const cardLogs = await readDocuments(tx, db.command, 'retro_card_logs', {
      openid: order.clientOpenid, sourceType: 'order_complete_milestone', sourceId: order._id
    })
    const cards = cardLogs.reduce((sum, log) => sum + Math.max(0, Number(log.grantedDelta ?? log.delta)), 0)
    const time = now()
    if (granted || cards || order.clientOrderCounted) {
      const users = await readDocuments(tx, db.command, 'users', { openid: order.clientOpenid }, 1)
      const user = users[0]
      if (!user) throw new Error('退款订单客户不存在，请核对权益账目')
      if (granted) await addPoints(user.openid, user._id, -granted, 'order_refund_reward_reversal', order._id, '订单全额退款，撤销完单及评价积分', {
        transaction: tx, rewardRevocation: true, totalPointsDeduction: credited
      })
      if (cards) await grantRetroCards(user.openid, user._id, -cards, 'order_refund_reward_reversal', order._id, '订单全额退款，撤销完单补签卡', {
        transaction: tx, rewardRevocation: true, idempotencyKey: `order_refund_reward_reversal:${order._id}`
      })
      if (order.clientOrderCounted) await tx.collection('users').doc(user._id).update({ data: {
        completedOrderCount: Math.max(0, Number(user.completedOrderCount || 0) - 1),
        completionRewardSequence: Math.max(Number(user.completionRewardSequence || 0), Number(user.completedOrderCount || 0), Number(order.completionOrdinal || 0)), updatedAt: time
      } })
    }
    if (order.staffProfileId) {
      const profile = await readOptionalDocument(tx, 'staff_profiles', order.staffProfileId)
      if (profile && profile.openid === order.staffOpenid) {
        const patch = { updatedAt: time }
        if (order.staffOrderCounted) patch.completedOrderCount = Math.max(0, Number(profile.completedOrderCount || 0) - 1)
        if (profile.staffLevel === 'intern') {
          const completed = await readDocuments(tx, db.command, 'orders', { staffOpenid: profile.openid, status: 'completed' })
          patch.internCompletedOrderCount = completed.filter(row => row._id !== order._id && !row.adminDeletedAt && !row.deletedAt &&
            row.paymentStatus !== 'refunded' && row.refundStatus !== 'full_refunded' && !row.completionRewardsRevokedAt &&
            !(Number(row.payAmount) > 0 && Math.round(Number(row.refundedAmount || 0) * 100) >= Math.round(Number(row.payAmount) * 100))).length
        }
        if (Object.keys(patch).length > 1) await tx.collection('staff_profiles').doc(profile._id).update({ data: patch })
      }
    }
    await tx.collection('orders').doc(order._id).update({ data: {
      completionRewardsRevokedAt: time, completionRevokedPoints: granted, completionRevokedRetroCards: cards, updatedAt: time
    } })
  }
  return { revokeOrderCompletionRewards }
}
