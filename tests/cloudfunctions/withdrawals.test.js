const test = require('node:test')
const assert = require('node:assert/strict')
const { createCollectionStore } = require('./helpers')
const createService = require('../../cloudfunctions/api/services/withdrawals')
const validation = require('../../cloudfunctions/api/utils/validation')

function setup(count = 2) {
  const db = createCollectionStore({
    staff_earnings: Array.from({ length: count }, (_, i) => ({ _id: `e${String(i).padStart(3, '0')}`, staffOpenid: 'staff', status: 'available', amount: 10 })),
    withdraw_requests: [], finance_logs: []
  })
  const service = createService({
    db, crypto: require('node:crypto'), ...validation,
    ...require('../../cloudfunctions/api/services/staffDebt')({ db, crypto: require('node:crypto'), now: () => new Date() }),
    findByClientRequestId: async () => null,
    getUser: async () => ({}), refreshStaffEarnings: async () => {},
    getSystemSettings: async () => ({ settlement: { minWithdrawAmount: 10 } }), now: () => new Date()
  })
  const originalCreate = service.createWithdrawRequest
  const wrappedCreate = (openid, data = {}) => {
    return originalCreate(openid, {
      accountName: data.accountName !== undefined ? data.accountName : '测试宠托师',
      accountNo: data.accountNo !== undefined ? data.accountNo : '6222021234567890',
      ...data
    })
  }
  return { db, ...service, createWithdrawRequest: wrappedCreate, rawCreateWithdrawRequest: originalCreate }
}

test('concurrent withdrawal requests can reserve each earning only once', async () => {
  const { db, createWithdrawRequest } = setup()
  const results = await Promise.allSettled([
    createWithdrawRequest('staff', { clientRequestId: 'a' }),
    createWithdrawRequest('staff', { clientRequestId: 'b' })
  ])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  assert.equal(db.state.withdraw_requests.length, 1)
  assert.equal(db.state.finance_logs.length, 1)
  assert.ok(db.state.staff_earnings.every(e => e.status === 'withdrawing' && e.withdrawRequestId === db.state.withdraw_requests[0]._id))
})

test('withdrawal rules expose the configured minimum and the user-facing timing policy', async () => {
  const { db } = setup()
  const service = createService({
    db, crypto: require('node:crypto'), ...validation,
    ...require('../../cloudfunctions/api/services/staffDebt')({ db, crypto: require('node:crypto'), now: () => new Date() }),
    findByClientRequestId: async () => null,
    getUser: async () => ({}), refreshStaffEarnings: async () => {},
    getSystemSettings: async () => ({ settlement: { minWithdrawAmount: 18, settlementDelayDays: 2 } }), now: () => new Date()
  })
  const rules = require('../../cloudfunctions/api/services/withdrawalRules').buildWithdrawalRules({ minAmount: 18, settlementDelayDays: 2, source: 'staff' })
  assert.equal(rules.minAmountText, '¥18.00')
  assert.equal(rules.singleMaxAmountText, '¥200.00')
  assert.match(rules.settlementText, /2天/)
  assert.match(rules.auditTimeText, /审核时间/)
})

test('concurrent duplicate IDs and retries return the same committed request', async () => {
  const { db, createWithdrawRequest } = setup()
  const [first, duplicate] = await Promise.all([
    createWithdrawRequest('staff', { clientRequestId: 'same' }),
    createWithdrawRequest('staff', { clientRequestId: 'same' })
  ])
  const retry = await createWithdrawRequest('staff', { clientRequestId: 'same' })
  assert.equal(first._id, duplicate._id)
  assert.equal(first._id, retry._id)
  assert.equal(db.state.withdraw_requests.length, 1)
  assert.equal(db.state.finance_logs.length, 1)
})

for (const failingCollection of ['staff_earnings', 'finance_logs']) {
  test(`failure in ${failingCollection} rolls back request, earnings and log`, async () => {
    const { db, createWithdrawRequest } = setup()
    const originalRun = db.runTransaction
    db.runTransaction = callback => originalRun(transaction => callback({ collection(name) {
      const collection = transaction.collection(name)
      const doc = collection.doc
      collection.doc = id => {
        const record = doc(id)
        if (name === failingCollection && (name !== 'staff_earnings' || id === 'e001')) {
          record.update = record.set = async () => { throw new Error('injected write failure') }
        }
        return record
      }
      return collection
    } }))
    await assert.rejects(createWithdrawRequest('staff', {}), /injected write failure/)
    assert.equal(db.state.withdraw_requests.length, 0)
    assert.equal(db.state.finance_logs.length, 0)
    assert.ok(db.state.staff_earnings.every(e => e.status === 'available'))
  })
}

test('invalid amounts and oversized batches cannot freeze earnings', async () => {
  const { db, createWithdrawRequest } = setup(51)
  for (const amount of [NaN, Infinity, -1, 0, 'bad']) {
    await assert.rejects(createWithdrawRequest('staff', { amount }), /提现金额不正确/)
  }
  await assert.rejects(createWithdrawRequest('staff', {}), /最多包含50笔/)
  assert.equal(db.state.withdraw_requests.length, 0)
  assert.ok(db.state.staff_earnings.every(e => e.status === 'available'))
  const request = await createWithdrawRequest('staff', { amount: 20 })
  assert.equal(request.amount, 20)
  assert.equal(request.earningIds.length, 2)
})

test('partial amount cannot silently withdraw a larger indivisible earning', async () => {
  const { db, rawCreateWithdrawRequest } = setup()
  await assert.rejects(
    rawCreateWithdrawRequest('staff', { payoutChannel: 'wechat_wallet', amount: 5 }),
    /整笔申请/
  )
  assert.equal(db.state.withdraw_requests.length, 0)
  assert.ok(db.state.staff_earnings.every((earning) => earning.status === 'available'))
})

test('transaction revalidates ownership and amount before any writes', async () => {
  for (const mutation of [{ staffOpenid: 'other' }, { amount: 99 }, { status: 'frozen' }, { withdrawRequestId: 'other' }, { frozenIncidentId: 'incident' }]) {
    const { db, createWithdrawRequest } = setup()
    const originalRun = db.runTransaction
    db.runTransaction = callback => {
      db.state.staff_earnings[1] = { ...db.state.staff_earnings[1], ...mutation }
      return originalRun(callback)
    }
    await assert.rejects(createWithdrawRequest('staff', {}), /收益状态已变化/)
    assert.equal(db.state.withdraw_requests.length, 0)
    assert.equal(db.state.staff_earnings[0].status, 'available')
  }
})

test('transaction callback retry does not duplicate request or finance log', async () => {
  const { db, createWithdrawRequest } = setup()
  const run = db.runTransaction
  db.runTransaction = async callback => {
    const discarded = createCollectionStore(structuredClone(db.state))
    await callback({ collection: discarded.collection })
    return run(callback)
  }
  await createWithdrawRequest('staff', { clientRequestId: 'retried' })
  assert.equal(db.state.withdraw_requests.length, 1)
  assert.equal(db.state.finance_logs.length, 1)
})

test('accountName and accountNo validation prevents invalid withdrawal requests', async () => {
  const { rawCreateWithdrawRequest } = setup()
  await assert.rejects(
    rawCreateWithdrawRequest('staff', { accountName: '', accountNo: '6222021234567890' }),
    /请填写正确的提现收款人姓名/
  )
  await assert.rejects(
    rawCreateWithdrawRequest('staff', { accountName: 'a', accountNo: '6222021234567890' }),
    /请填写正确的提现收款人姓名/
  )
  await assert.rejects(
    rawCreateWithdrawRequest('staff', { accountName: '测试宠托师', accountNo: '' }),
    /请填写正确的提现收款账号/
  )
  await assert.rejects(
    rawCreateWithdrawRequest('staff', { accountName: '测试宠托师', accountNo: '123' }),
    /请填写正确的提现收款账号/
  )
})

test('wechat wallet withdrawals do not require a bank account number', async () => {
  const { db, rawCreateWithdrawRequest } = setup()
  const request = await rawCreateWithdrawRequest('staff', {
    payoutChannel: 'wechat_wallet',
    clientRequestId: 'wechat_wallet_without_account'
  })
  assert.equal(request.payoutChannel, 'wechat_wallet')
  assert.equal(request.recipientOpenid, 'staff')
  assert.equal(request.accountName, '')
  assert.equal(request.accountNo, '')
  assert.equal(db.state.withdraw_requests[0].payoutChannel, 'wechat_wallet')
})

test('wechat wallet withdrawals enforce the backend ten-fen to 200 yuan range', async () => {
  const { db, rawCreateWithdrawRequest } = setup(21)
  await assert.rejects(
    rawCreateWithdrawRequest('staff', { payoutChannel: 'wechat_wallet', amount: 0.001 }),
    /提现金额不正确/
  )
  await assert.rejects(
    rawCreateWithdrawRequest('staff', { payoutChannel: 'wechat_wallet', amount: 0.07 }),
    /单笔最低.*0.10/
  )
  await assert.rejects(
    rawCreateWithdrawRequest('staff', { payoutChannel: 'wechat_wallet', amount: 200.01 }),
    /不能超过.*200/
  )
  // Omitting the amount means "withdraw all"; the final selected earnings are still capped.
  await assert.rejects(
    rawCreateWithdrawRequest('staff', { payoutChannel: 'wechat_wallet' }),
    /不能超过.*200/
  )
  assert.equal(db.state.withdraw_requests.length, 0)
  assert.ok(db.state.staff_earnings.every((earning) => earning.status === 'available'))
})

test('withdrawing all seven-fen earnings is blocked before reserving any money', async () => {
  const { db, rawCreateWithdrawRequest } = setup(1)
  db.state.staff_earnings[0].amount = 0.07
  await assert.rejects(rawCreateWithdrawRequest('staff', { payoutChannel: 'wechat_wallet' }), /单笔最低.*0.10/)
  assert.equal(db.state.withdraw_requests.length, 0)
  assert.equal(db.state.staff_earnings[0].status, 'available')
})

test('mock payment earnings cannot be withdrawn and are excluded from withdrawal requests', async () => {
  // 1. 只有 mock 收益，申请提现直接被拒绝
  const db1 = createCollectionStore({
    staff_earnings: [
      { _id: 'mock_e1', staffOpenid: 'staff', status: 'available', amount: 50, isMock: true, paymentChannel: 'mock' },
      { _id: 'mock_e2', staffOpenid: 'staff', status: 'mock_settled', amount: 50, isMock: true, paymentChannel: 'mock' }
    ],
    withdraw_requests: [], finance_logs: []
  })
  const service1 = createService({
    db: db1, crypto: require('node:crypto'), ...validation,
    ...require('../../cloudfunctions/api/services/staffDebt')({ db: db1, crypto: require('node:crypto'), now: () => new Date() }),
    findByClientRequestId: async () => null,
    getUser: async () => ({}), refreshStaffEarnings: async () => {},
    getSystemSettings: async () => ({ settlement: { minWithdrawAmount: 10 } }), now: () => new Date()
  })
  await assert.rejects(
    service1.createWithdrawRequest('staff', { accountName: '张三', accountNo: '6222021234567890' }),
    /暂无可提现收益/
  )
  assert.equal(db1.state.withdraw_requests.length, 0)

  // 2. 真实收益与 mock 收益共存，只提取真实收益
  const db2 = createCollectionStore({
    staff_earnings: [
      { _id: 'mock_e1', staffOpenid: 'staff', status: 'available', amount: 50, isMock: true, paymentChannel: 'mock' },
      { _id: 'real_e1', staffOpenid: 'staff', status: 'available', amount: 30, isMock: false, paymentChannel: 'wechat' }
    ],
    withdraw_requests: [], finance_logs: []
  })
  const service2 = createService({
    db: db2, crypto: require('node:crypto'), ...validation,
    ...require('../../cloudfunctions/api/services/staffDebt')({ db: db2, crypto: require('node:crypto'), now: () => new Date() }),
    findByClientRequestId: async () => null,
    getUser: async () => ({}), refreshStaffEarnings: async () => {},
    getSystemSettings: async () => ({ settlement: { minWithdrawAmount: 10 } }), now: () => new Date()
  })
  const req = await service2.createWithdrawRequest('staff', { accountName: '张三', accountNo: '6222021234567890' })
  assert.equal(req.amount, 30)
  assert.deepEqual(req.earningIds, ['real_e1'])
  assert.equal(db2.state.staff_earnings.find(e => e._id === 'real_e1').status, 'withdrawing')
  assert.equal(db2.state.staff_earnings.find(e => e._id === 'mock_e1').status, 'available') // mock 收益未被锁定或扣减

  // 3. 事务二次校验：若有人试图将 mock 收益混入，事务强制拒绝
  const db3 = createCollectionStore({
    staff_earnings: [
      { _id: 'tampered_e1', staffOpenid: 'staff', status: 'available', amount: 30, isMock: false, paymentChannel: 'wechat' }
    ],
    withdraw_requests: [], finance_logs: []
  })
  const service3 = createService({
    db: db3, crypto: require('node:crypto'), ...validation,
    ...require('../../cloudfunctions/api/services/staffDebt')({ db: db3, crypto: require('node:crypto'), now: () => new Date() }),
    findByClientRequestId: async () => null,
    getUser: async () => ({}), refreshStaffEarnings: async () => {},
    getSystemSettings: async () => ({ settlement: { minWithdrawAmount: 10 } }), now: () => new Date()
  })
  const origRun = db3.runTransaction
  db3.runTransaction = callback => {
    db3.state.staff_earnings[0].isMock = true
    return origRun(callback)
  }
  await assert.rejects(
    service3.createWithdrawRequest('staff', { accountName: '张三', accountNo: '6222021234567890' }),
    /收益状态已变化或包含不可提现的模拟测试收益/
  )
})

