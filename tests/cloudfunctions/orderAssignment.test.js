const test = require('node:test')
const assert = require('node:assert/strict')
const { createCollectionStore, loadCloudFunction } = require('./helpers')
const createContext = require('../../cloudfunctions/api/services/context')

const date = '2099-09-30'
function order(id, start = '10:00', end = '11:00') {
  return { _id: id, status: 'paid', paymentStatus: 'paid', staffOpenid: '', startTime: `${date} ${start}`, endTime: `${date} ${end}` }
}
function setup(orders = [order('a'), order('b')]) {
  const db = createCollectionStore({
    users: [
      { _id: 'user', openid: 'staff', status: 'active', roles: ['staff'] },
      { _id: 'user2', openid: 'staff2', status: 'active', roles: ['staff'] },
      { _id: 'admin', openid: 'admin', status: 'active', roles: ['admin'] }
    ],
    staff_profiles: [
      { _id: 'profile', openid: 'staff', auditStatus: 'approved', staffLevel: 'certified' },
      { _id: 'profile2', openid: 'staff2', auditStatus: 'approved', staffLevel: 'certified' }
    ],
    orders, order_timeline: [], platform_configs: []
  })
  const context = createContext({ db, cloud: {} })
  function assign(id, staff = 'staff', options = {}) {
    const expected = structuredClone(db.state.orders.find(o => o._id === id))
    const suffix = staff === 'staff' ? '' : '2'
    return context.assignOrderAtomically(id, expected, {
      staffUserId: `user${suffix}`, staffOpenid: staff, staffProfileId: `profile${suffix}`, status: 'assigned'
    }, options)
  }
  return { db, context, assign }
}

test('remaining-session reassignment freezes each worker rate and creates no duplicate ledger', async () => {
  const sessions = [
    { index: 1, status: 'completed', startTime: '2099-09-29 10:00', endTime: '2099-09-29 11:00', startedAt: '2099-09-29 10:00', finishedAt: '2099-09-29 11:00', staffOpenid: 'staff' },
    { index: 2, status: 'pending', startTime: `${date} 10:00`, endTime: `${date} 11:00`, commissionRate: 0.6 }
  ]
  const target = { ...order('relay'), status: 'day_completed', amount: 200, payAmount: 200, staffOpenid: 'staff', staffUserId: 'user', staffProfileId: 'profile', serviceSessions: sessions, lastCompletedSessionIndex: 1 }
  const { db, context, assign } = setup([target])
  db.state.staff_profiles[0].commissionRateOverride = 0.6
  db.state.staff_profiles[1].commissionRateOverride = 0.8
  await assign('relay', 'staff2', { admin: true })
  const relay = db.state.orders[0]
  assert.equal(relay.serviceSessions[0].staffOpenid, 'staff')
  assert.equal(relay.serviceSessions[0].commissionRate, 0.6)
  assert.equal(relay.serviceSessions[1].staffOpenid, 'staff2')
  assert.equal(relay.serviceSessions[1].commissionRate, 0.8)
  assert.equal(db.state.staff_earnings.length, 1)
  assert.equal(db.state.staff_earnings[0].amount, 60)
  db.state.staff_profiles[0].commissionRateOverride = 0.9
  db.state.staff_profiles[1].commissionRateOverride = 0.9
  relay.serviceSessions[1].status = 'completed'
  relay.serviceSessions[1].finishedAt = `${date} 11:00`
  await context.ensureStaffEarning(relay)
  await context.ensureStaffEarning(relay)
  assert.equal(db.state.staff_earnings.length, 2)
  assert.equal(db.state.staff_earnings.find(row => row.sessionIndex === 2).amount, 80)
  assert.equal(db.state.staff_earnings.find(row => row.sessionIndex === 2).staffOpenid, 'staff2')
  assert.equal(db.state.finance_logs.filter(row => row.action === 'staff_earning_created').length, 2)
  db.state.refunds = [{ _id: 'remaining', orderId: 'relay', status: 'success', refundAmount: 80, sessionRefunds: [{ index: 2, amount: 80 }] }]
  await context.adjustStaffEarningsForRefund('relay', 80, 200, '后续场次退款', null, { refundId: 'remaining', cumulativeRefundAmount: 80 })
  assert.equal(db.state.staff_earnings.find(row => row.sessionIndex === 1).amount, 60)
  assert.equal(db.state.staff_earnings.find(row => row.sessionIndex === 2).amount, 16)
  db.state.refunds.push({ _id: 'remaining-rest', orderId: 'relay', status: 'success', refundAmount: 20, sessionRefunds: [{ index: 2, amount: 20 }] })
  await context.adjustStaffEarningsForRefund('relay', 20, 200, '退还剩余违约金', null, { refundId: 'remaining-rest', cumulativeRefundAmount: 100 })
  assert.equal(db.state.staff_earnings.find(row => row.sessionIndex === 1).amount, 60)
  assert.equal(db.state.staff_earnings.find(row => row.sessionIndex === 2).amount, 0)
})

test('remaining-session reassignment refuses an existing whole-order ledger', async () => {
  const target = { ...order('relay'), status: 'day_completed', staffOpenid: 'staff', serviceSessions: [
    { index: 1, status: 'completed' }, { index: 2, status: 'pending', startTime: `${date} 10:00`, endTime: `${date} 11:00` }
  ] }
  const { db, assign } = setup([target])
  db.state.staff_earnings = [{ _id: 'legacy', orderId: 'relay', staffOpenid: 'staff', amount: 100, status: 'withdrawn' }]
  await assert.rejects(assign('relay', 'staff2', { admin: true }), /已有整单收益/)
  assert.equal(db.state.orders[0].staffOpenid, 'staff')
  assert.equal(db.state.staff_earnings.length, 1)
})

for (const status of ['assigned', 'on_the_way', 'paid']) {
  test(`${status} release clears pending session ownership and allows a new assignment`, async () => {
    const target = { ...order('release'), status, staffOpenid: 'staff', staffUserId: 'user', staffProfileId: 'profile',
      requestedStaffOpenid: 'staff', publishMode: 'direct', travelDeparted: true,
      activeSessionIndex: 1, activeSessionDate: date, currentSessionStartedAt: '',
      serviceSessions: [{ index: 1, status: 'pending', startTime: `${date} 10:00`, endTime: `${date} 11:00`,
        staffOpenid: 'staff', staffUserId: 'user', staffProfileId: 'profile', commissionRate: 0.6, settlementPayAmount: 100 }] }
    const { db, context, assign } = setup([target])
    const released = await context.updateOrderStatusWithScheduling('release', structuredClone(target), {
      status: 'paid', adminManualStatusRemark: '重新派单'
    })
    assert.equal(released.staffOpenid, '')
    assert.equal(released.requestedStaffOpenid, '')
    assert.equal(released.publishMode, 'open')
    assert.equal(released.travelDeparted, false)
    assert.equal(released.activeSessionIndex, 0)
    assert.equal(released.serviceSessions[0].staffOpenid, undefined)
    assert.equal(released.serviceSessions[0].commissionRate, undefined)
    assert.equal(released.serviceSessions[0].settlementPayAmount, undefined)
    assert.equal(released.assignmentReleaseHistory[0].staffOpenid, 'staff')
    assert.ok(db.state.users.find(row => row._id === 'user').staffAssignmentRevision)
    await assign('release', 'staff2', { admin: true })
    assert.equal(db.state.orders[0].staffOpenid, 'staff2')
  })
}

test('releasing ownership cannot erase an already completed session', async () => {
  const target = { ...order('release'), status: 'day_completed', staffOpenid: 'staff',
    serviceSessions: [{ index: 1, status: 'completed', staffOpenid: 'staff' }] }
  const { db, context } = setup([target])
  await assert.rejects(context.updateOrderStatusWithScheduling('release', structuredClone(target), { status: 'paid' }), /已履约场次/)
  assert.deepEqual(db.state.orders[0], target)
})

test('daily quota checks later dates of an incoming multi-day order', async () => {
  const sessions = ['2099-09-29', date].map((day, i) => ({ index: i + 1, date: day, startTime: `${day} 16:00`, endTime: `${day} 17:00`, status: 'pending' }))
  const target = { ...order('target'), startTime: sessions[0].startTime, endTime: sessions[1].endTime, serviceSessions: sessions }
  const existing = Array.from({ length: 6 }, (_, i) => ({ ...order(`existing_${i}`), status: 'completed', staffOpenid: 'staff' }))
  const { db, assign } = setup([target, ...existing])
  await assert.rejects(assign('target', 'staff', { enforceAcceptLimits: true }), /2099-09-30.*单日接单上限/)
  assert.equal(db.state.orders[0].status, 'paid')
})

test('daily quota counts completed later visits of existing multi-day orders', async () => {
  const existing = Array.from({ length: 6 }, (_, i) => ({ ...order(`existing_${i}`), status: 'completed', staffOpenid: 'staff',
    startTime: '2099-09-29 10:00', serviceSessions: [
      { index: 1, startTime: '2099-09-29 10:00', endTime: '2099-09-29 11:00', status: 'completed' },
      { index: 2, startTime: `${date} 10:00`, endTime: `${date} 11:00`, status: 'completed' }
    ] }))
  const { assign } = setup([order('target', '16:00', '17:00'), ...existing])
  await assert.rejects(assign('target', 'staff', { enforceAcceptLimits: true }), /单日接单上限/)
})

test('daily quota excludes cancelled visits and deleted orders', async () => {
  const existing = Array.from({ length: 6 }, (_, i) => ({ ...order(`existing_${i}`), status: 'completed', staffOpenid: 'staff',
    serviceSessions: [{ index: 1, startTime: `${date} 10:00`, endTime: `${date} 11:00`, status: 'cancelled' }] }))
  const deleted = { ...order('deleted'), status: 'completed', staffOpenid: 'staff', deletedAt: new Date() }
  const target = { ...order('target', '16:00', '17:00'), serviceLatitude: 31.2, serviceLongitude: 121.5 }
  const { db, context } = setup([target, ...existing, deleted])
  await context.assignOrderAtomically('target', target, {
    staffOpenid: 'staff', staffUserId: 'user', staffProfileId: 'profile', status: 'assigned',
    acceptLocationLatitude: 31.2, acceptLocationLongitude: 121.5
  }, { enforceAcceptLimits: true })
  assert.equal(db.state.orders[0].status, 'assigned')
})

test('daily assignment limit includes recent orders beyond 1000 historical completed rows', async () => {
  const history = Array.from({ length: 1105 }, (_, i) => ({ ...order(`a_old_${String(i).padStart(4, '0')}`), status: 'completed', staffOpenid: 'staff', startTime: '2098-01-01 10:00', endTime: '2098-01-01 11:00' }))
  const current = Array.from({ length: 6 }, (_, i) => ({ ...order(`z_today_${i}`), status: 'completed', staffOpenid: 'staff' }))
  const { db, assign } = setup([order('target'), ...history, ...current])
  await assert.rejects(() => assign('target', 'staff', { enforceAcceptLimits: true }), /单日接单上限/)
  assert.equal(db.state.orders[0].status, 'paid')
})

test('assignment aborts when transaction quota query is unavailable', async () => {
  const { db, assign } = setup([order('target')])
  const run = db.runTransaction
  db.runTransaction = fn => run(tx => fn({ collection(name) {
    const collection = tx.collection(name)
    if (name === 'orders') collection.where = () => { throw new Error('quota database unavailable') }
    return collection
  } }))
  await assert.rejects(() => assign('target', 'staff', { enforceAcceptLimits: true }), /quota database unavailable/)
  assert.equal(db.state.orders[0].status, 'paid')
  assert.equal((db.state.subscription_messages || []).length, 0)
})

// Unlike the shared serialized fake, this permits overlapping snapshots and retries on read/write conflicts.
function useOptimisticTransactions(db) {
  let retries = 0
  db.runTransaction = async callback => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const snapshot = createCollectionStore(structuredClone(db.state))
      const reads = new Map()
      const writes = []
      const result = await callback({ collection(name) {
        return { where(condition) { return snapshot.collection(name).where(condition) }, doc(id) {
          return {
            async get() {
              const item = snapshot.state[name]?.find(row => row._id === id)
              reads.set(`${name}/${id}`, { name, id, value: JSON.stringify(item) })
              return { data: structuredClone(item) }
            },
            async update({ data }) { writes.push({ name, id, data }); return { stats: { updated: 1 } } },
            async set({ data }) { writes.push({ name, id, data, replace: true }) }
          }
        } }
      } })
      const conflicted = [...reads.values()].some(({ name, id, value }) => JSON.stringify(db.state[name]?.find(row => row._id === id)) !== value)
      if (conflicted) { retries++; continue }
      for (const { name, id, data, replace } of writes) {
        const rows = db.state[name] || (db.state[name] = [])
        const index = rows.findIndex(row => row._id === id)
        if (replace && index < 0) rows.push({ ...data, _id: id })
        else if (replace) rows[index] = { ...data, _id: id }
        else Object.assign(rows[index], data)
      }
      return result
    }
    throw new Error('transaction retries exhausted')
  }
  return () => retries
}

test('two overlapping orders for one staff conflict even with parallel transaction snapshots', async () => {
  const { db, assign } = setup()
  const retries = useOptimisticTransactions(db)
  const results = await Promise.allSettled([assign('a'), assign('b', 'staff', { admin: true })])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  assert.match(results.find(r => r.status === 'rejected').reason.message, /该时间段已有订单/)
  assert.ok(retries() > 0)
  assert.equal(db.state.orders.filter(o => o.status === 'assigned').length, 1)
})

test('two staff competing for one order can only assign it once', async () => {
  const { db, assign } = setup([order('a')])
  useOptimisticTransactions(db)
  const results = await Promise.allSettled([assign('a'), assign('a', 'staff2')])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal(db.state.orders[0].status, 'assigned')
})

test('group assignment reads every paid household beyond unpaid history and excludes failed joins', async () => {
  const pending = Array.from({ length: 105 }, (_, i) => ({ ...order(`old_${String(i).padStart(3, '0')}`), groupBuyId: 'group', status: 'pending_pay', paymentStatus: 'unpaid' }))
  const paid = ['z_a', 'z_b'].map(id => ({ ...order(id), groupBuyId: 'group', groupBuyStatus: 'formed' }))
  const failed = { ...order('z_failed'), groupBuyId: 'group', groupBuyRefundRequired: true }
  const { db, assign } = setup([...pending, ...paid, failed])
  const result = await assign('z_a')
  assert.equal(result.bundledCount, 2)
  assert.ok(db.state.orders.filter(o => o._id === 'z_a' || o._id === 'z_b').every(o => o.staffOpenid === 'staff'))
  assert.equal(failed.staffOpenid, '')
  assert.equal(db.state.orders.filter(o => o.status === 'pending_pay').length, 105)
})

test('adjacent non-overlapping orders can both be assigned', async () => {
  const { db, assign } = setup([order('a'), order('b', '11:00', '12:00')])
  useOptimisticTransactions(db)
  await Promise.all([assign('a'), assign('b')])
  assert.ok(db.state.orders.every(o => o.status === 'assigned'))
})

test('competing direct booking creates retry the shared staff lock and cannot reserve the same slot twice', async () => {
  const { db, context } = setup([])
  Object.assign(db.state.staff_profiles[0], { serviceAddress: '阳光花园', serviceLatitude: 31.2, serviceLongitude: 121.5 })
  const retries = useOptimisticTransactions(db)
  const make = i => context.createOrderWithCouponLock({ collectionName: 'orders', openid: `client${i}`, order: {
    ...order(`direct${i}`), status: 'pending_pay', paymentStatus: 'unpaid', publishMode: 'direct',
    requestedStaffOpenid: 'staff', requestedStaffProfileId: 'profile', requestedStaffUserId: 'user',
    clientOpenid: `client${i}`, serviceAddress: '阳光花园', addressLatitude: 31.2, addressLongitude: 121.5, createdAt: context.now()
  } })
  const results = await Promise.allSettled([make(1), make(2)])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  assert.match(results.find(result => result.status === 'rejected').reason.message, /已有订单/)
  assert.ok(retries() > 0)
  assert.equal(db.state.orders.length, 1)
})

test('conflict after 100 active orders is detected while completed history is excluded', async () => {
  const history = Array.from({ length: 120 }, (_, i) => ({ ...order(`history${i}`), status: 'completed', staffOpenid: 'staff' }))
  const active = Array.from({ length: 105 }, (_, i) => ({ ...order(`active${String(i).padStart(3, '0')}`, '08:00', '09:00'), status: 'assigned', staffOpenid: 'staff' }))
  const conflict = { ...order('zzz'), status: 'day_completed', staffOpenid: 'staff' }
  const { db, context } = setup([...history, ...active, conflict])
  const rawCollection = db.collection
  db.collection = name => {
    const collection = rawCollection(name)
    if (name === 'orders') {
      const where = collection.where
      collection.where = condition => {
        assert.deepEqual(condition.status.$in, ['paid', 'assigned', 'on_the_way', 'in_service', 'day_completed'])
        return where.call(collection, condition)
      }
    }
    return collection
  }
  assert.equal((await context.findStaffOrderConflict('staff', order('candidate')))._id, 'zzz')
})

test('on-the-way orders block overlapping assignments and remain visible in availability', async () => {
  const traveling = { ...order('traveling'), status: 'on_the_way', staffOpenid: 'staff' }
  const { db, context, assign } = setup([traveling, order('candidate')])
  assert.equal((await context.findStaffOrderConflict('staff', order('candidate')))._id, 'traveling')
  await assert.rejects(() => context.validateStaffAvailability({ openid: 'staff' }, `${date} 10:00`, `${date} 11:00`), /该时间段已有订单/)
  await assert.rejects(() => assign('candidate'), /该时间段已有订单/)
  assert.equal(db.state.orders.find(item => item._id === 'candidate').status, 'paid')
  assert.equal(db.state.users[0].staffAssignmentRevision, undefined)
  const calendar = await context.buildStaffAvailability({ openid: 'staff' }, date, 1)
  assert.equal(calendar[0].busyOrders.length, 1)
  assert.equal(calendar[0].busyOrders[0].orderId, 'traveling')
})

test('on-the-way conflict checks preserve adjacent, self, deleted and same-group exemptions', async () => {
  const traveling = { ...order('traveling'), status: 'on_the_way', staffOpenid: 'staff', groupBuyId: 'group' }
  const { context } = setup([traveling])
  assert.equal(await context.findStaffOrderConflict('staff', order('adjacent', '11:00', '12:00')), null)
  assert.equal(await context.findStaffOrderConflict('staff', order('self'), 'traveling'), null)
  assert.equal(await context.findStaffOrderConflict('staff', { ...order('household'), groupBuyId: 'group' }), null)
  const deleted = setup([{ ...traveling, adminDeletedAt: '2099-09-01 00:00:00' }])
  assert.equal(await deleted.context.findStaffOrderConflict('staff', order('candidate')), null)
})

test('multi-day completed sessions do not block slots but remaining sessions do', async () => {
  const multi = { ...order('multi'), staffOpenid: 'staff', status: 'day_completed', serviceSessions: [
    { startTime: `${date} 08:00`, endTime: `${date} 09:00`, status: 'completed' },
    { startTime: `${date} 10:00`, endTime: `${date} 11:00`, status: 'pending' }
  ] }
  const { context } = setup([multi])
  assert.equal(await context.findStaffOrderConflict('staff', order('free', '08:00', '09:00')), null)
  assert.equal((await context.findStaffOrderConflict('staff', order('busy')))._id, 'multi')
  const calendar = await context.buildStaffAvailability({ openid: 'staff' }, date, 1)
  assert.equal(calendar[0].busyOrders.length, 1)
  assert.equal(calendar[0].busyOrders[0].startTime, `${date} 10:00`)
  assert.equal(calendar[0].dateKey, date)
  assert.equal(context.getDateKeyFromTime(`${date} 01:00`), date)
})

test('assignment rollback does not change staff revision or order on failed write', async () => {
  const { db, assign } = setup()
  const run = db.runTransaction
  db.runTransaction = callback => run(transaction => callback({ collection(name) {
    const collection = transaction.collection(name)
    if (name === 'orders') {
      const doc = collection.doc
      collection.doc = id => ({ ...doc(id), update: async () => { throw new Error('write failed') } })
    }
    return collection
  } }))
  await assert.rejects(assign('a'), /write failed/)
  assert.equal(db.state.orders[0].status, 'paid')
  assert.equal(db.state.users[0].staffAssignmentRevision, undefined)
})

test('transaction rejects changed order terms and revoked staff eligibility', async () => {
  for (const mutate of [db => { db.state.orders[0].startTime = `${date} 10:15` }, db => { db.state.staff_profiles[0].auditStatus = 'revoked' }]) {
    const { db, assign } = setup()
    const run = db.runTransaction
    db.runTransaction = callback => { mutate(db); return run(callback) }
    await assert.rejects(assign('a'))
    assert.equal(db.state.orders[0].status, 'paid')
  }
})

test('manual admin reactivation cannot bypass conflict checks', async () => {
  const { db } = setup([
    { ...order('a'), status: 'assigned', staffOpenid: 'staff' },
    { ...order('b'), status: 'cancelled', staffOpenid: 'staff' }
  ])
  const fn = loadCloudFunction('api', db, 'admin')
  const response = await fn.main({ module: 'admin', action: 'updateOrderStatus', data: { orderId: 'b', status: 'assigned', remark: 'restore' } })
  assert.equal(response.ok, false)
  assert.match(response.message, /该时间段已有订单/)
  assert.equal(db.state.orders[1].status, 'cancelled')
})

test('incomplete or invalid service times cannot be assigned', async () => {
  for (const patch of [{ endTime: '' }, { startTime: 'invalid' }, { endTime: `${date} 09:00` }]) {
    const { db, assign } = setup([{ ...order('a'), ...patch }])
    await assert.rejects(assign('a'), /服务时间不完整/)
    assert.equal(db.state.orders[0].status, 'paid')
  }
})

test('admin assignment checks every session of a multi-day order', async () => {
  const pending = { ...order('b'), startTime: '2099-09-29 10:00', endTime: '2099-09-29 11:00', serviceSessions: [
    { startTime: '2099-09-29 10:00', endTime: '2099-09-29 11:00', status: 'pending' },
    { startTime: `${date} 10:00`, endTime: `${date} 11:00`, status: 'pending' }
  ] }
  const { db } = setup([{ ...order('a'), status: 'assigned', staffOpenid: 'staff' }, pending])
  const fn = loadCloudFunction('api', db, 'admin')
  const response = await fn.main({ module: 'admin', action: 'assignOrder', data: { orderId: 'b', staffProfileId: 'profile' } })
  assert.equal(response.ok, false)
  assert.match(response.message, /该时间段已有订单/)
  assert.equal(db.state.orders[1].status, 'paid')
})

test('admin assigns every paid household and excludes unpaid joins', async () => {
  const group = { groupBuyId: 'group', groupBuyStatus: 'formed' }
  const { db } = setup([{ ...order('a'), ...group }, { ...order('b'), ...group }, { ...order('pending'), ...group, status: 'pending_pay', paymentStatus: 'unpaid' }])
  const api = loadCloudFunction('api', db, 'admin')
  const response = await api.main({ module: 'admin', action: 'assignOrder', data: { orderId: 'a', staffProfileId: 'profile' } })
  assert.equal(response.ok, true, response.message)
  assert.deepEqual(db.state.orders.map(o => o.status), ['assigned', 'assigned', 'pending_pay'])
  assert.ok(db.state.orders.slice(0, 2).every(o => o.staffOpenid === 'staff'))
})

test('assignment waits for every live group household refund instead of assigning an incomplete bundle', async () => {
  const group = { groupBuyId: 'group', groupBuyStatus: 'formed' }
  const { db, assign } = setup([{ ...order('a'), ...group }, { ...order('b'), ...group, paymentStatus: 'refunding' }])
  await assert.rejects(assign('a'), /退款.*处理|退款中/)
  assert.ok(db.state.orders.every(o => o.status === 'paid' && !o.staffOpenid))
  db.state.orders[1].paymentStatus = 'paid'
  assert.equal((await assign('a')).bundledCount, 2)
})

test('a failure on a sibling rolls back the entire group assignment', async () => {
  const group = { groupBuyId: 'group', groupBuyStatus: 'formed' }
  const { db, assign } = setup([{ ...order('a'), ...group }, { ...order('b'), ...group }])
  const run = db.runTransaction
  db.runTransaction = callback => run(tx => callback({ collection(name) {
    const collection = tx.collection(name)
    const doc = collection.doc
    collection.doc = id => {
      const ref = doc(id)
      return name === 'orders' && id === 'b' ? { ...ref, update: async () => { throw new Error('sibling write failed') } } : ref
    }
    return collection
  } }))
  await assert.rejects(assign('a'), /sibling write failed/)
  assert.ok(db.state.orders.every(o => o.status === 'paid' && !o.staffOpenid))
  assert.equal(db.state.users[0].staffAssignmentRevision, undefined)
})

test('competing staff on different households cannot split a group', async () => {
  const group = { groupBuyId: 'group', groupBuyStatus: 'formed' }
  const { db, assign } = setup([{ ...order('a'), ...group }, { ...order('b'), ...group }])
  const results = await Promise.allSettled([assign('a'), assign('b', 'staff2')])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal(new Set(db.state.orders.map(o => o.staffOpenid)).size, 1)
})
