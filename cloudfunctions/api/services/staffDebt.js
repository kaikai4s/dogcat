const { readDocuments, readOptionalDocument } = require('../utils/documentPages')

module.exports = function createService({ db, crypto, now }) {
  const cents = value => {
    const number = Number(value || 0), result = Math.round(number * 100)
    if (!Number.isSafeInteger(result) || result < 0 || Math.abs(number * 100 - result) > 1e-6) throw new Error('待追回收益金额异常，请先核对账务')
    return result
  }
  const real = row => row.isMock !== true && row.paymentChannel !== 'mock'
  async function lockStaffFunds(tx, openid) {
    if (!openid) throw new Error('财务记录缺少宠托师归属')
    const id = crypto.createHash('sha256').update(openid).digest('hex').slice(0, 32)
    const previous = await readOptionalDocument(tx, 'staff_financial_locks', id)
    await tx.collection('staff_financial_locks').doc(id).set({ data: {
      staffOpenid: openid, revision: Number(previous?.revision || 0) + 1, updatedAt: now()
    } })
  }
  async function getStaffDebt(openid, reader = db) {
    const rows = await readDocuments(reader, db.command, 'staff_earnings', { staffOpenid: openid })
    return rows.filter(real).reduce((sum, row) => sum + cents(row.overpaidDebtAmount), 0) / 100
  }
  async function assertStaffDebtCleared(tx, openid) {
    await lockStaffFunds(tx, openid)
    const debt = await getStaffDebt(openid, tx)
    if (debt > 0) throw new Error(`尚有待追回收益 ¥${debt.toFixed(2)}，请先抵扣或结清欠款`)
  }
  async function offsetStaffDebt(openid) {
    if (!await getStaffDebt(openid)) return { offsetAmount: 0, debtAmount: 0 }
    let totalOffset = 0
    while (true) {
      const result = await db.runTransaction(async tx => {
      await lockStaffFunds(tx, openid)
      const rows = (await readDocuments(tx, db.command, 'staff_earnings', { staffOpenid: openid })).filter(real).map(row => ({ ...row }))
      const debts = rows.filter(row => cents(row.overpaidDebtAmount) > 0)
      if (!debts.length) return { offsetAmount: 0, debtAmount: 0 }
      const sources = rows.filter(row => row.status === 'available' && cents(row.amount) > 0 &&
        !row.withdrawRequestId && !row.frozenIncidentId && !row.pendingRefundIds?.length)
      let offset = 0, pairs = 0
      const time = now()
      for (const source of sources) {
        let balance = cents(source.amount), consumed = 0
        for (const debt of debts) {
          if (source._id === debt._id || !balance || pairs >= 40) continue
          const amount = Math.min(balance, cents(debt.overpaidDebtAmount))
          if (!amount) continue
          balance -= amount
          consumed += amount
          offset += amount
          const repaid = cents(debt.overpaidDebtRepaidAmount) + amount
          debt.overpaidDebtAmount = (cents(debt.overpaidDebtAmount) - amount) / 100
          debt.overpaidDebtRepaidAmount = repaid / 100
          await tx.collection('staff_earnings').doc(debt._id).update({ data: {
            overpaidDebtAmount: debt.overpaidDebtAmount, overpaidDebtRepaidAmount: repaid / 100,
            hasOverpaidDebt: debt.overpaidDebtAmount > 0, updatedAt: time
          } })
          const id = `debt_offset_${crypto.createHash('sha256').update(JSON.stringify([source._id, debt._id, repaid])).digest('hex').slice(0, 32)}`
          await tx.collection('finance_logs').doc(id).set({ data: {
            action: 'staff_debt_offset', targetType: 'staff_earning', targetId: source._id, staffOpenid: openid,
            amountDelta: 0, detail: { sourceEarningId: source._id, debtEarningId: debt._id, offsetAmount: amount / 100 }, createdAt: time
          } })
          pairs += 1
        }
        if (consumed) await tx.collection('staff_earnings').doc(source._id).update({ data: {
          originalAmount: source.originalAmount ?? (cents(source.amount) + cents(source.redeemedAmount) + cents(source.deductAmount) + cents(source.deductedAmount) + cents(source.debtOffsetAmount)) / 100,
          amount: balance / 100, debtOffsetAmount: (cents(source.debtOffsetAmount) + consumed) / 100,
          status: balance ? 'available' : 'debt_offset', updatedAt: time
        } })
        if (pairs >= 40) break
      }
      return { offsetAmount: offset / 100, debtAmount: debts.reduce((sum, row) => sum + cents(row.overpaidDebtAmount), 0) / 100, batchFull: pairs >= 40 }
      })
      totalOffset += Math.round(result.offsetAmount * 100)
      if (!result.batchFull || !result.offsetAmount || !result.debtAmount) {
        return { offsetAmount: totalOffset / 100, debtAmount: result.debtAmount }
      }
    }
  }
  return { lockStaffFunds, getStaffDebt, assertStaffDebtCleared, offsetStaffDebt }
}
