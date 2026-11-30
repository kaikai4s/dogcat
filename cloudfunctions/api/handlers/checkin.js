const crypto = require('crypto')
const { readOptionalDocument, readDocuments } = require('../utils/documentPages')
const { serviceVisit, checkinMatchesVisit, assertServiceVisit, matchesHistoricalSession } = require('../utils/checkinVisit')

module.exports = function createHandler(context) {
  const {
    CHECKIN_EVENT_TYPES,
    ORDER_STATUS,
    appendOrderClientMessage,
    appendOrderTimeline,
    buildMonthCalendar,
    calcDistanceKm,
    canStartOrderSession,
    checkImageSecurity,
    checkTextSecurity,
    claimCheckinReward,
    db,
    ensureMonthConfig,
    executeDailyCheckin,
    formatDistance,
    getMonthDays,
    getNextPendingServiceSession,
    getOrderForAccess,
    getUser,
    grantRetroCards,
    hasCheckinPhoto,
    hasCoordinate,
    isActiveCheckin,
    isValidSanitization,
    normalizeCheckinReward,
    normalizeMonthKey,
    now,
    toTimeValue,
    readScopedDocuments,
    requireStaffOrder,
    safeText,
    toCstParts,
    validateSanitizationMedia
  } = context
  return async function checkin(openid, action, data) {
    if (action === 'getMonthCalendar') {
      await getUser(openid)
      const monthKey = normalizeMonthKey(data.monthKey)
      return buildMonthCalendar(openid, monthKey)
    }
    if (action === 'getMyRetroCards') {
      const user = await getUser(openid)
      const logs = await readScopedDocuments('retro_card_logs', { openid }, 'createdAt', 'desc')
      return {
        retroCardCount: Number(user.retroCardCount || 0),
        completedOrderCount: Number(user.completedOrderCount || 0),
        logs
      }
    }
    if (action === 'checkinToday') {
      const result = await executeDailyCheckin(openid, { allowAlreadyCheckedIn: false })
      return {
        _id: result.checkinRecord._id,
        monthKey: result.checkinRecord.monthKey,
        dateKey: result.checkinRecord.dateKey,
        day: result.checkinRecord.day,
        rewardSnapshot: result.claimed.rewardSnapshot,
        pointsDelta: result.claimed.pointsDelta,
        couponId: result.claimed.couponId || '',
        retroCardCount: Number(result.user.retroCardCount || 0)
      }
    }
    if (action === 'retroCheckin') {
      const user = await getUser(openid)
      const todayInfo = toCstParts()
      const monthKey = normalizeMonthKey(data.monthKey || todayInfo.monthKey)
      const day = Math.max(Math.round(Number(data.day || 0)), 1)
      if (monthKey !== todayInfo.monthKey) throw new Error('当前仅支持补签本月日期')
      if (day >= todayInfo.dayNumber) throw new Error('只能补签今天之前的日期')
      if (day > getMonthDays(monthKey)) throw new Error('补签日期无效')
      const dateKey = `${monthKey}-${String(day).padStart(2, '0')}`
      const clientRequestId = safeText(data.clientRequestId).trim()
      if (clientRequestId) {
        const sameRequest = (await db.collection('user_checkins').where({ openid, clientRequestId }).limit(1).get()).data[0]
        if (sameRequest) return { ...sameRequest, retroCardCount: Number((await getUser(openid)).retroCardCount || 0) }
      }
      const existing = (await db.collection('user_checkins').where({ openid, dateKey }).limit(1).get()).data[0]
      if (existing) throw new Error(existing.status === 'processing' ? '补签处理中，请稍后刷新' : '该日期已签到')

      const time = now()
      const checkinId = `checkin_${openid}_${dateKey}`
      const attemptToken = `token_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
      let cardSpent = false
      let rewardClaimed = false
      let isPlaceholderCreated = false
      let claimed = null

      try {
        await db.collection('user_checkins').add({
          data: {
            _id: checkinId,
            userId: user._id,
            openid,
            monthKey,
            dateKey,
            day,
            clientRequestId,
            checkinType: 'retro',
            usedRetroCard: true,
            status: 'processing',
            attemptToken,
            rewardSnapshot: {},
            pointsDelta: 0,
            couponId: '',
            createdAt: time,
            updatedAt: time
          }
        })
        isPlaceholderCreated = true

        await grantRetroCards(openid, user._id, -1, 'retro_checkin', dateKey, `补签 ${dateKey} 消耗补签卡 1 张`)
        cardSpent = true

        const config = await ensureMonthConfig(monthKey)
        const reward = normalizeCheckinReward((config.days || []).find((item) => Number(item.day) === day) || {}, day)
        claimed = await claimCheckinReward(user, reward, { monthKey, dateKey, dayNumber: day }, 'retro', { idempotencyKey: checkinId })
        rewardClaimed = true

        await db.collection('user_checkins').doc(checkinId).update({
          data: {
            status: 'completed',
            rewardSnapshot: claimed.rewardSnapshot,
            pointsDelta: claimed.pointsDelta,
            couponId: claimed.couponId || '',
            updatedAt: now()
          }
        })

        return {
          _id: checkinId,
          monthKey,
          dateKey,
          day,
          rewardSnapshot: claimed.rewardSnapshot,
          pointsDelta: claimed.pointsDelta,
          couponId: claimed.couponId || '',
          retroCardCount: Number((await getUser(openid)).retroCardCount || 0)
        }
      } catch (error) {
        // 奖励已成功发放时，尝试恢复完成状态，绝不能删除占位
        if (rewardClaimed && claimed) {
          try {
            await db.collection('user_checkins').doc(checkinId).update({
              data: {
                status: 'completed',
                rewardSnapshot: claimed.rewardSnapshot,
                pointsDelta: claimed.pointsDelta,
                couponId: claimed.couponId || '',
                updatedAt: now()
              }
            })
            return {
              _id: checkinId,
              monthKey,
              dateKey,
              day,
              rewardSnapshot: claimed.rewardSnapshot,
              pointsDelta: claimed.pointsDelta,
              couponId: claimed.couponId || '',
              retroCardCount: Number((await getUser(openid)).retroCardCount || 0)
            }
          } catch (recoverErr) {
            // 恢复更新失败也保留占位，不能删除
          }
        }

        const locked = (await db.collection('user_checkins').where({ openid, dateKey }).limit(1).get()).data[0]
        // 核心：必须同时满足由本请求成功创建 (isPlaceholderCreated) 且 attemptToken 完全一致，才是自己的占位！
        const isOwnProcessing = Boolean(
          isPlaceholderCreated &&
          locked &&
          locked._id === checkinId &&
          locked.status === 'processing' &&
          locked.attemptToken === attemptToken
        )

        // 仅在卡已扣除且发奖未完成时退还补签卡
        if (cardSpent && !rewardClaimed) {
          try {
            await grantRetroCards(openid, user._id, 1, 'retro_checkin_rollback', `${dateKey}_${attemptToken}`, `补签 ${dateKey} 失败退回补签卡 1 张`, {
              idempotencyKey: `retro_rollback:${dateKey}:${attemptToken}`
            })
          } catch (rollbackErr) {
            // ignore rollback error
          }
        }

        // 核心：仅当是自己创建的占位且发奖未成功时，才清理自身的占位记录，防止误删别人的正在处理占位！
        if (isOwnProcessing && !rewardClaimed) {
          try {
            await db.collection('user_checkins').doc(checkinId).remove()
          } catch (rmErr) {
            // ignore remove error
          }
        }

        if (!isOwnProcessing && locked) {
          throw new Error(locked.status === 'processing' ? '补签处理中，请稍后刷新' : '该日期已签到')
        }
        throw error
      }
    }
    if (action === 'createCheckin') {
      const { user, order } = await requireStaffOrder(openid, data.orderId, '仅订单员工可打卡')
      const isSanitization = data.eventType === 'sanitization'
      if (isSanitization) {
        if (![ORDER_STATUS.ASSIGNED, ORDER_STATUS.ON_THE_WAY, ORDER_STATUS.DAY_COMPLETED].includes(order.status)) throw new Error('消毒打卡须在开始服务前完成')
        const session = getNextPendingServiceSession({ ...order, _id: data.orderId })
        if (!session || !(await canStartOrderSession({ ...order, _id: data.orderId }, session))) throw new Error('服务时间未到，可申请提前开始')
        if (data.isBackfilled === true) throw new Error('消毒打卡须现场拍照上传，不支持补传')
      } else if (order.status !== 'in_service') throw new Error('仅服务中可打卡')
      if (!data.eventType) throw new Error('请选择打卡类型')
      if (!CHECKIN_EVENT_TYPES.has(data.eventType)) throw new Error('打卡类型无效')
      if (!data.mediaFileId) throw new Error('请先上传打卡照片')
      const photoLabel = data.eventType === 'pet_beauty_photo' ? '美照' : '服务打卡照片'
      await checkImageSecurity(openid, data.mediaFileId, { scene: 3, label: photoLabel })
      const checkinRemark = safeText(data.remark || data.note).trim()
      if (checkinRemark.length > 200) throw new Error('打卡备注不能超过 200 字')
      if (checkinRemark && typeof checkTextSecurity === 'function') {
        await checkTextSecurity(openid, checkinRemark, { scene: 2, label: '打卡备注' })
      }
      const clientRequestId = safeText(data.clientRequestId).trim()
      if (clientRequestId) {
        const existing = await db.collection('checkin_logs').where({ orderId: data.orderId, clientRequestId }).limit(1).get()
        if (existing.data[0]) {
          if (isSanitization && (!isValidSanitization(existing.data[0], order) || existing.data[0].mediaFileId !== data.mediaFileId)) throw new Error('消毒打卡请求已失效，请重新拍照')
          if (isSanitization) await validateSanitizationMedia(data.mediaFileId, data.orderId, openid)
          const photo = existing.data[0]
          return { ...photo, canDelete: !isSanitization && !photo.deletedAt && checkinMatchesVisit(photo, order) }
        }
      }
      const latitude = Number(data.latitude || 0)
      const longitude = Number(data.longitude || 0)
      if (!hasCoordinate(latitude, longitude)) throw new Error('打卡定位无效')
      const orderLat = Number(order.serviceLatitude || order.addressLatitude || 0)
      const orderLng = Number(order.serviceLongitude || order.addressLongitude || 0)
      let distanceKm = null
      if (hasCoordinate(orderLat, orderLng)) {
        distanceKm = calcDistanceKm(latitude, longitude, orderLat, orderLng)
        const MAX_CHECKIN_DISTANCE_KM = 1.0
        if (distanceKm !== null && distanceKm > MAX_CHECKIN_DISTANCE_KM && (isSanitization || data.isBackfilled !== true)) {
          const distText = formatDistance(distanceKm)
          throw new Error(`打卡位置距离服务地址约 ${distText}，已超出服务现场范围，请到达客户服务现场后打卡`)
        }
      }
      const time = now()
      if (isSanitization) {
        await validateSanitizationMedia(data.mediaFileId, data.orderId, openid)
        const parts = data.mediaFileId.slice(data.mediaFileId.lastIndexOf('/') + 1).split('_')
        const uploadedAt = Number(parts[0])
        if (Number.isFinite(uploadedAt) && uploadedAt > 0 && (uploadedAt > time.getTime() + 60000 || time.getTime() - uploadedAt > 15 * 60 * 1000)) {
          throw new Error('消毒照片已过期，请重新现场拍照')
        }
        const reused = await db.collection('checkin_logs').where({ mediaFileId: data.mediaFileId }).limit(1).get()
        if (reused.data.length) throw new Error('消毒照片已使用，请重新现场拍照')
      }
      if (!isSanitization && data.isBackfilled === true && (order.serviceSessions || []).length > 1 && data.recordedAt == null) throw new Error('补传缺少本次服务打卡时间，请刷新订单后重新打卡')
      const recordedAt = isSanitization || data.recordedAt == null ? time : data.recordedAt
      const recordedTimestamp = toTimeValue(recordedAt)
      const visit = serviceVisit(order)
      if (!recordedTimestamp || recordedTimestamp > time.getTime() + 60000 ||
          (!isSanitization && toTimeValue(visit.startedAt) && recordedTimestamp < toTimeValue(visit.startedAt) - 60000)) throw new Error('打卡时间不属于本次服务，请刷新订单后重试')
      const checkin = { orderId: data.orderId, staffUserId: user._id, staffOpenid: openid, clientRequestId, eventType: data.eventType, mediaFileId: data.mediaFileId || '', watermarkedMediaFileId: '', latitude, longitude, distanceKm: distanceKm !== null ? Number(distanceKm.toFixed(3)) : null, serverTime: time, recordedAt, isBackfilled: data.isBackfilled === true, remark: checkinRemark, createdAt: time, updatedAt: time, deletedAt: null, deletedByOpenid: '' }
      checkin.accuracy = Number.isFinite(Number(data.accuracy)) ? Number(data.accuracy) : 0
      checkin.coordinateType = data.coordinateType === 'gcj02' ? 'gcj02' : 'unknown'
      checkin.locationSource = data.locationSource === 'gps' ? 'gps' : 'manual'
      if (isSanitization) {
        const pending = getNextPendingServiceSession(order)
        checkin.preStart = true
        checkin.sanitizationVersion = 1
        checkin.serviceSessionIndex = pending.index
        checkin.serviceSessionScheduledAt = pending.startTime
      } else {
        checkin.serviceSessionIndex = visit.index
        checkin.serviceSessionStartedAt = visit.startedAt
      }
      const identity = isSanitization ? ['sanitization', data.mediaFileId] : [data.orderId, clientRequestId]
      const checkinId = clientRequestId || isSanitization
        ? `photo_${crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 32)}`
        : `photo_${crypto.randomBytes(16).toString('hex')}`
      const saved = await db.runTransaction(async tx => {
        const current = await readOptionalDocument(tx, 'orders', data.orderId)
        if (!current || current.staffOpenid !== order.staffOpenid) throw new Error('订单归属已变化，请刷新订单')
        if (isSanitization) {
          if (![ORDER_STATUS.ASSIGNED, ORDER_STATUS.ON_THE_WAY, ORDER_STATUS.DAY_COMPLETED].includes(current.status)) throw new Error('订单状态已变化，请刷新订单')
          const before = getNextPendingServiceSession(order)
          const next = getNextPendingServiceSession(current)
          if (!next || Number(next.index) !== Number(before?.index) || toTimeValue(next.startTime) !== toTimeValue(before?.startTime) || !await canStartOrderSession(current, next)) throw new Error('服务场次已变化，请刷新订单')
        } else {
          if (current.status !== ORDER_STATUS.IN_SERVICE) throw new Error('仅服务中可打卡，订单状态已变化')
          // Other photos may change during moderation; only the service itself
          // must still be the one captured before validation began.
          assertServiceVisit(current, order)
        }
        const existing = await readOptionalDocument(tx, 'checkin_logs', checkinId)
        if (existing) {
          if (existing.orderId !== data.orderId || (isSanitization && existing.clientRequestId !== clientRequestId)) throw new Error('消毒照片已使用，请重新现场拍照')
          return { checkin: existing, created: false }
        }
        const photos = await readDocuments(tx, db.command, 'checkin_logs', { orderId: data.orderId, eventType: data.eventType })
        await tx.collection('checkin_logs').doc(checkinId).set({ data: checkin })
        await tx.collection('orders').doc(data.orderId).update({ data: { checkinRevision: Number(current.checkinRevision || 0) + 1, updatedAt: time } })
        return { checkin: { _id: checkinId, ...checkin }, created: true, shouldWriteTimeline: !photos.some(hasCheckinPhoto) }
      })
      const photoView = { ...saved.checkin, canDelete: !isSanitization && !saved.checkin.deletedAt && checkinMatchesVisit(saved.checkin, order) }
      if (!saved.created) return photoView
      if (saved.shouldWriteTimeline) await appendOrderTimeline(data.orderId, 'checkin', data.isBackfilled === true ? '服务打卡已补传' : '服务打卡', data.eventType, 'staff')

      const eventNameMap = {
        sanitization: '进门消毒',
        enter_door: '进入家门',
        leash_on: '佩戴牵引绳',
        pet_status: '毛孩子状态',
        return_home: '安全回到家',
        leave_door: '确认离家',
        feed: '添加粮食',
        water: '更换饮水',
        litter: '清理猫砂',
        clean: '现场清洁',
        medicine: '喂药照护',
        play: '陪伴玩耍',
        pet_beauty_photo: '毛孩子美照'
      }
      const actionLabel = eventNameMap[data.eventType] || '现场照料'
      const detailText = checkin.remark ? `${actionLabel}：${checkin.remark}` : `宠托师已完成${actionLabel}，现场照片已上传`
      try {
        await appendOrderClientMessage(order, {
          eventType: 'live_checkin',
          title: `【现场动态】${actionLabel}`,
          detail: detailText,
          mediaFileId: data.mediaFileId || '',
          remark: checkin.remark || '',
          actionType: data.eventType,
          actorRole: 'staff',
          unreadForClient: true,
          idempotencyKey: `live_checkin_${checkinId}`
        })
      } catch (liveMsgErr) {
        console.error('[createCheckin] appendOrderClientMessage live_checkin error:', liveMsgErr.message)
      }

      return photoView
    }
    if (action === 'deleteCheckin') {
      const { order } = await requireStaffOrder(openid, data.orderId, '仅订单员工可删除打卡照片')
      if (order.status !== 'in_service') throw new Error('仅服务中可删除打卡照片')
      const checkinId = safeText(data.checkinId).trim()
      if (!checkinId) throw new Error('请选择要删除的照片')
      return db.runTransaction(async tx => {
        const current = await readOptionalDocument(tx, 'orders', data.orderId)
        if (!current || current.status !== ORDER_STATUS.IN_SERVICE || current.staffOpenid !== order.staffOpenid) throw new Error('订单状态或归属已变化，仅服务中可删除打卡照片')
        assertServiceVisit(current, order)
        const checkin = await readOptionalDocument(tx, 'checkin_logs', checkinId)
        if (!checkin || checkin.orderId !== data.orderId) throw new Error('打卡照片不存在')
        if (checkin.eventType === 'sanitization') throw new Error('服务前消毒凭证不可删除')
        if (!checkinMatchesVisit(checkin, current)) throw new Error('仅可删除本次服务场次的打卡照片')
        if (checkin.deletedAt) return { _id: checkinId, deletedAt: checkin.deletedAt }
        const time = now()
        await tx.collection('checkin_logs').doc(checkinId).update({ data: { deletedAt: time, deletedByOpenid: openid, updatedAt: time } })
        await tx.collection('orders').doc(data.orderId).update({ data: { checkinRevision: Number(current.checkinRevision || 0) + 1, updatedAt: time } })
        return { _id: checkinId, deletedAt: time }
      })
    }
    if (action === 'listOrderCheckins') {
      const { user, order } = await getOrderForAccess(openid, data.orderId, { allowHistorical: true })
      const allLogs = await readScopedDocuments('checkin_logs', { orderId: data.orderId }, 'recordedAt', 'asc')
      const logs = order.historicalStaffView ? allLogs.filter(item => matchesHistoricalSession(item, order, openid)) : allLogs
      const canEdit = user.roles.includes('staff') && (order.staffOpenid === openid || order.staffUserId === user._id) && order.status === ORDER_STATUS.IN_SERVICE
      return logs.filter(isActiveCheckin).map(item => ({ ...item,
        canDelete: canEdit && item.eventType !== 'sanitization' && checkinMatchesVisit(item, order) }))
    }
    throw new Error('未知 checkin 操作')
  }
}
