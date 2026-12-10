module.exports = function createService({
  db,
  defaultHomeModules,
  normalizeStaffDepositConfig,
  normalizeStaffSuppliesConfig,
  normalizeStaffTrainingConfig,
  now,
  safeNumber,
  safeText
}) {
  function normalizeHomeHeroCarousel(carousel = {}) {
    const source = typeof carousel === 'object' && carousel !== null ? carousel : {}
    const rawItems = Array.isArray(source.items) ? source.items : []
    const items = rawItems
      .map((item, index) => {
        const type = item && item.type === 'video' ? 'video' : 'image'
        const fileId = safeText(item && item.fileId).trim()
        if (!fileId) return null
        return {
          id: safeText(item && item.id).trim() || `hero_${Date.now()}_${index}`,
          type,
          fileId,
          posterFileId: safeText(item && item.posterFileId).trim(),
          title: safeText(item && item.title).trim(),
          subtitle: safeText(item && item.subtitle).trim(),
          linkType: safeText(item && item.linkType).trim() || (item && item.linkUrl ? 'custom' : 'none'),
          linkUrl: safeText(item && (item.linkUrl || item.url || item.path)).trim(),
          linkTitle: safeText(item && item.linkTitle).trim(),
          enabled: item && item.enabled !== false,
          sort: safeNumber(item && item.sort) || (index + 1) * 10
        }
      })
      .filter(Boolean)
      .sort((a, b) => a.sort - b.sort)

    const interval = safeNumber(source.rotateIntervalMs || source.interval)
    const rotateIntervalMs = interval >= 1000 ? Math.min(interval, 30000) : 5000

    return {
      enabled: source.enabled === true,
      autoRotate: source.autoRotate !== false,
      rotateIntervalMs,
      items
    }
  }

  function normalizeHomePageConfig(homePage = {}) {
    const modules = homePage.modules || {}
    return {
      ctaTitle: safeText(homePage.ctaTitle).trim() || '立即预约上门宠护',
      ctaSubtitle: safeText(homePage.ctaSubtitle).trim() || '填写宠物和服务时间，平台认证宠托师快速响应。',
      ctaText: safeText(homePage.ctaText).trim() || '立即预约',
      nearbyTitle: safeText(homePage.nearbyTitle).trim() || '附近宠托师',
      repeatTitle: safeText(homePage.repeatTitle).trim() || '一键复购',
      couponTitle: safeText(homePage.couponTitle).trim() || '新人优惠',
      assuranceTitle: safeText(homePage.assuranceTitle).trim() || '平台保障',
      modules: Object.keys(defaultHomeModules).reduce((result, key) => ({
        ...result,
        [key]: modules[key] !== false
      }), {})
    }
  }

  function normalizeNoticeTicker(value = {}) {
    const source = value && typeof value === 'object' ? value : {}
    return { enabled: source.enabled === true,
      items: (Array.isArray(source.items) ? source.items : []).map((text) => safeText(text).trim()).filter(Boolean).slice(0, 10) }
  }

  function normalizePricingSurcharges(config = {}) {
    const source = typeof config === 'object' && config !== null ? config : {}
    const rawDates = Array.isArray(source.dateSurcharges) ? source.dateSurcharges : []
    const rawSlots = Array.isArray(source.timeSlotSurcharges) ? source.timeSlotSurcharges : []

    const dateSurcharges = rawDates.map((item, idx) => {
      if (!item) return null
      const date = safeText(item.date).trim()
      const surcharge = Number(item.surcharge ?? 0)
      if (!date || !Number.isFinite(surcharge) || surcharge < 0) return null
      return {
        id: safeText(item.id).trim() || `ds_${Date.now()}_${idx}`,
        date,
        name: safeText(item.name || item.tag).trim() || '特殊日期加价',
        surcharge: Math.round(surcharge * 100) / 100,
        enabled: item.enabled !== false
      }
    }).filter(Boolean)

    const timeSlotSurcharges = rawSlots.map((item, idx) => {
      if (!item) return null
      const startTime = safeText(item.startTime).trim()
      const endTime = safeText(item.endTime).trim()
      const surcharge = Number(item.surcharge ?? 0)
      if (!startTime || !endTime || !Number.isFinite(surcharge) || surcharge < 0) return null
      return {
        id: safeText(item.id).trim() || `ts_${Date.now()}_${idx}`,
        startTime,
        endTime,
        name: safeText(item.name || item.tag).trim() || '特殊时段加价',
        surcharge: Math.round(surcharge * 100) / 100,
        enabled: item.enabled !== false
      }
    }).filter(Boolean)

    return {
      enabled: source.enabled !== false,
      dateSurcharges,
      timeSlotSurcharges
    }
  }

  function normalizePetBeautyContestConfig(contest = {}, existingContest = {}) {
    const source = typeof contest === 'object' && contest !== null ? contest : {}
    const existing = typeof existingContest === 'object' && existingContest !== null ? existingContest : {}
    const posterFileId = safeText(source.posterFileId || source.posterUrl || existing.posterFileId || existing.posterUrl).trim()
    const posterUrl = safeText(source.posterUrl || existing.posterUrl || posterFileId).trim()
    const rawPrize = source.firstPrizeAmount !== undefined ? source.firstPrizeAmount : (source.rewardAmount !== undefined ? source.rewardAmount : (existing.firstPrizeAmount !== undefined ? existing.firstPrizeAmount : existing.rewardAmount))
    const firstPrizeAmount = Math.max(0, safeNumber(rawPrize !== undefined ? rawPrize : 500))
    const bannerTitle = safeText(source.bannerTitle || existing.bannerTitle).trim() || '最美爱宠月度大赛'
    const bannerSubtitle = safeText(source.bannerSubtitle || existing.bannerSubtitle).trim() || '晒出爱宠萌照 · 赢取月度现金大奖与全服专属头衔'
    const rulesSummary = safeText(source.rulesSummary || existing.rulesSummary).trim() || '每月评选 · 每日投1票 · 邀请新用户当日+1票 · 榜首享现金大奖'
    const detailedRules = safeText(source.detailedRules || existing.detailedRules).trim()
    const enableFrontendDisqualify = source.enableFrontendDisqualify === undefined
      ? (existing.enableFrontendDisqualify !== false)
      : source.enableFrontendDisqualify !== false
    return {
      enabled: source.enabled === undefined ? existing.enabled !== false : source.enabled !== false,
      enableFrontendDisqualify,
      firstPrizeAmount: Math.round(firstPrizeAmount * 100) / 100,
      rewardAmount: Math.round(firstPrizeAmount * 100) / 100,
      posterFileId,
      posterUrl,
      bannerTitle,
      bannerSubtitle,
      rulesSummary,
      detailedRules
    }
  }

  function pickPaymentSecret(payment, existingPayment, field, inputField) {
    const directValue = payment[field]
    const inputValue = inputField ? payment[inputField] : undefined
    if (inputValue !== undefined) {
      const normalized = safeText(inputValue).trim()
      return normalized || safeText(existingPayment[field]).trim()
    }
    if (directValue !== undefined) {
      const normalized = safeText(directValue).trim()
      return normalized || safeText(existingPayment[field]).trim()
    }
    return safeText(existingPayment[field]).trim()
  }

  function maskConfigured(value) {
    return safeText(value).trim() ? true : false
  }

  function maskSecret(value) {
    const text = safeText(value).trim()
    if (!text) return ''
    if (text.length <= 4) return '****'
    if (text.length <= 8) return `${text.slice(0, 2)}****${text.slice(-2)}`
    return `${text.slice(0, 4)}****${text.slice(-4)}`
  }

  function normalizeStaffZhimaConfig(zhima = {}) {
    const source = typeof zhima === 'object' && zhima !== null ? zhima : {}
    const rawMinScore = Number(source.minScore ?? 650)
    const minScore = Number.isFinite(rawMinScore) && rawMinScore >= 350 && rawMinScore <= 950 ? Math.round(rawMinScore) : 650
    return {
      enabled: source.enabled === true,
      minScore,
      rulesText: safeText(source.rulesText).trim() || '宠托师必须具备良好的信用记录，支付宝芝麻信用分达到门槛并上传信用分与实名主页截屏方可申请。',
      scoreTemplateUrl: safeText(source.scoreTemplateUrl || source.scoreTemplateFileId).trim(),
      profileTemplateUrl: safeText(source.profileTemplateUrl || source.profileTemplateFileId).trim()
    }
  }

  function normalizePaymentConfig(payment = {}, existingPayment = {}, includeSecrets = false) {
    const apiV3Key = pickPaymentSecret(payment, existingPayment, 'apiV3Key', 'apiV3KeyInput')
    const privateKey = pickPaymentSecret(payment, existingPayment, 'privateKey', 'privateKeyInput')
    const platformPublicKey = pickPaymentSecret(payment, existingPayment, 'platformPublicKey', 'platformPublicKeyInput')
    const certSerialNo = safeText(payment.certSerialNo ?? payment.merchantCertSerialNo ?? existingPayment.certSerialNo).trim()
    const rawMode = payment.mode ?? existingPayment.mode
    const normalized = {
      enabled: payment.enabled !== undefined ? payment.enabled !== false : existingPayment.enabled !== false,
      mode: rawMode === 'wechat' ? 'wechat' : 'mock',
      mchId: safeText(payment.mchId ?? existingPayment.mchId).trim(),
      appId: safeText(payment.appId ?? existingPayment.appId).trim(),
      notifyUrl: safeText(payment.notifyUrl ?? existingPayment.notifyUrl).trim(),
      certSerialNo,
      merchantCertSerialNo: certSerialNo,
      platformCertSerialNo: safeText(payment.platformCertSerialNo ?? existingPayment.platformCertSerialNo).trim(),
      refundEnabled: payment.refundEnabled !== undefined ? payment.refundEnabled !== false : existingPayment.refundEnabled !== false,
      allowMockInProduction: payment.allowMockInProduction !== undefined ? payment.allowMockInProduction === true : existingPayment.allowMockInProduction === true,
      apiV3KeyConfigured: maskConfigured(apiV3Key || process.env.WECHAT_PAY_API_V3_KEY),
      privateKeyConfigured: maskConfigured(privateKey || process.env.WECHAT_PAY_PRIVATE_KEY),
      platformPublicKeyConfigured: maskConfigured(platformPublicKey || process.env.WECHAT_PAY_PLATFORM_PUBLIC_KEY)
    }
    if (includeSecrets) {
      normalized.apiV3Key = apiV3Key
      normalized.privateKey = privateKey
      normalized.platformPublicKey = platformPublicKey
    }
    return normalized
  }

  function normalizeLogisticsConfig(logistics = {}, existingLogistics = {}, includeSecrets = false) {
    const rawAppCode = logistics.appCodeInput !== undefined ? logistics.appCodeInput : logistics.appCode
    const rawKey = logistics.keyInput !== undefined ? logistics.keyInput : logistics.key
    const appCode = (rawAppCode !== undefined ? safeText(rawAppCode).trim() : '') || safeText(existingLogistics.appCode).trim()
    const key = (rawKey !== undefined ? safeText(rawKey).trim() : '') || safeText(existingLogistics.key).trim()
    const rawJuheKey = logistics.juheKeyInput !== undefined ? logistics.juheKeyInput : logistics.juheKey
    const juheKey = (rawJuheKey !== undefined ? safeText(rawJuheKey).trim() : '') || safeText(existingLogistics.juheKey).trim()
    if (juheKey && !/^[a-zA-Z0-9_-]{16,128}$/.test(juheKey)) throw new Error('【物流设置】聚合数据 Key 格式不正确，请复制完整 Key')
    const customer = safeText(logistics.customer !== undefined ? logistics.customer : existingLogistics.customer).trim()
    const provider = safeText(logistics.provider || existingLogistics.provider || 'juhe').trim().toLowerCase()
    const enabled = logistics.enabled !== undefined ? logistics.enabled !== false : existingLogistics.enabled !== false

    const normalized = {
      enabled,
      provider: ['juhe', 'aliyun', 'kuaidi100'].includes(provider) ? provider : 'juhe',
      customer,
      juheKeyConfigured: maskConfigured(juheKey || process.env.JUHE_EXP_KEY),
      appCodeConfigured: maskConfigured(appCode || process.env.ALIYUN_LOGISTICS_APPCODE),
      keyConfigured: maskConfigured(key || process.env.KUAIDI100_KEY)
    }

    if (includeSecrets) {
      normalized.juheKey = juheKey
      normalized.appCode = appCode || process.env.ALIYUN_LOGISTICS_APPCODE || ''
      normalized.key = key || process.env.KUAIDI100_KEY || ''
    }

    return normalized
  }

  function normalizeSystemSettings(value = {}, options = {}) {
    const payment = value.payment || {}
    const existingPayment = options.existingPayment || {}
    const settlement = value.settlement || {}
    const subscription = value.subscription || {}
    const logistics = value.logistics || {}
    const reliability = value.reliability || {}
    const includeSecrets = options.includeSecrets === true
    const existingSettings = options.existingSettings || options.previousValue || {}
    const staffCancelMinutesInput = settlement.staffAcceptedCancelMinutes ?? existingSettings.settlement?.staffAcceptedCancelMinutes
    const staffDirectCancelMinutesInput = settlement.staffDirectAcceptedCancelMinutes ?? existingSettings.settlement?.staffDirectAcceptedCancelMinutes
    const rawStaffCancelMinutes = Number(staffCancelMinutesInput === '' || staffCancelMinutesInput == null ? 10 : staffCancelMinutesInput)
    const rawStaffDirectCancelMinutes = Number(staffDirectCancelMinutesInput === '' || staffDirectCancelMinutesInput == null ? 10 : staffDirectCancelMinutesInput)
    const rawQwenApiKey = value.qwenApiKeyInput !== undefined ? value.qwenApiKeyInput : value.qwenApiKey
    const qwenApiKey = (rawQwenApiKey !== undefined ? safeText(rawQwenApiKey).trim() : '') || safeText(existingSettings.qwenApiKey).trim()
    const qwenApiKeyConfigured = maskConfigured(qwenApiKey || process.env.DASHSCOPE_API_KEY || process.env.QWEN_API_KEY)
    let juheTelecomKey = safeText(existingSettings.juheTelecomKey).trim()
    if (value.juheTelecomKeyInput !== undefined) {
      juheTelecomKey = safeText(value.juheTelecomKeyInput).trim()
    } else if (value.juheTelecomKey !== undefined) {
      juheTelecomKey = safeText(value.juheTelecomKey).trim()
    }
    const juheTelecomKeyConfigured = maskSecret(juheTelecomKey || process.env.JUHE_TELECOM_KEY)

    const normalized = {
      maxPetsPerUser: Math.max(1, Math.min(100, Math.round(Number(value.maxPetsPerUser ?? existingSettings.maxPetsPerUser ?? 20)))),
      enableTestAddressMode: value.enableTestAddressMode === true,
      enableManor3d: value.enableManor3d !== undefined
        ? value.enableManor3d !== false
        : existingSettings.enableManor3d !== false,
      playground: require('./playground-world').dimensions(value.playground || existingSettings.playground || {}),
      playgroundGroupBuy: require('./playground-config').groupConfig(value.playgroundGroupBuy || existingSettings.playgroundGroupBuy),
      playgroundCare: require('./playground-config').careConfig(value.playgroundCare || existingSettings.playgroundCare),
      enablePetBreedAi: value.enablePetBreedAi !== false,
      qwenApiKeyConfigured,
      juheTelecomKeyConfigured,
      qwenModel: safeText(value.qwenModel).trim() || 'qwen3.5-flash',
      petBreedAiModel: safeText(value.petBreedAiModel || value.aiModel).trim() || 'hunyuan-t1-vision-20250916',
      staffTraining: normalizeStaffTrainingConfig(value.staffTraining),
      staffDeposit: normalizeStaffDepositConfig(value.staffDeposit),
      staffSupplies: normalizeStaffSuppliesConfig(value.staffSupplies),
      staffZhima: normalizeStaffZhimaConfig(value.staffZhima || existingSettings.staffZhima),
      invitation: {
        enabled: (value.invitation || value.userAssets || {}).enabled === true,
        rewardAmount: Math.round(Math.max(Number((value.invitation || value.userAssets || {}).rewardAmount || 0), 0) * 100) / 100,
        maxRewardPerUser: Math.round(Math.max(Number((value.invitation || value.userAssets || {}).maxRewardPerUser || 0), 0) * 100) / 100,
        userMinWithdrawAmount: Math.round(Math.max(Number((value.invitation || value.userAssets || {}).userMinWithdrawAmount ?? (value.invitation || value.userAssets || {}).minWithdrawAmount ?? 10), 0) * 100) / 100,
        commissionValidityDays: Math.max(Math.floor(Number((value.invitation || value.userAssets || {}).commissionValidityDays || 0)), 0),
        reimbursementMode: ['order_count', 'invite_count'].includes((value.invitation || value.userAssets || {}).reimbursementMode) ? (value.invitation || value.userAssets || {}).reimbursementMode : 'order_count',
        reimbursementOrderCount: Math.max(Math.round(Number((value.invitation || value.userAssets || {}).reimbursementOrderCount || 0)), 0),
        reimbursementInviteCount: Math.max(Math.round(Number((value.invitation || value.userAssets || {}).reimbursementInviteCount || 0)), 0),
        shareImageUrl: safeText((value.invitation || value.userAssets || {}).shareImageUrl).trim()
      },
      homeHeroCarousel: normalizeHomeHeroCarousel(value.homeHeroCarousel),
      homePage: normalizeHomePageConfig(value.homePage),
      noticeTicker: normalizeNoticeTicker(value.noticeTicker === undefined ? existingSettings.noticeTicker : value.noticeTicker),
      maintenance: Object.fromEntries(['petRanking', 'booking', 'invitation'].map(key =>
        [key, (value.maintenance?.[key] ?? existingSettings.maintenance?.[key]) === true])),
      payment: normalizePaymentConfig(payment, existingPayment, includeSecrets),
      settlement: {
        staffEarningsMode: (settlement.staffEarningsMode ?? existingSettings.settlement?.staffEarningsMode) === 'manual_redemption' ? 'manual_redemption' : 'withdrawal',
        staffCommissionRate: Math.min(Math.max(Number(settlement.staffCommissionRate ?? 0.7), 0), 1),
        settlementDelayDays: Math.max(Math.round(Number(settlement.settlementDelayDays ?? 1)), 0),
        minWithdrawAmount: Math.round(Math.max(Number(settlement.minWithdrawAmount ?? 10), 0) * 100) / 100,
        withdrawFeeRate: Math.min(Math.max(Number(settlement.withdrawFeeRate || 0), 0), 1),
        staffAcceptedCancelMinutes: Number.isFinite(rawStaffCancelMinutes)
          ? Math.max(0, Math.min(1440, Math.round(rawStaffCancelMinutes)))
          : 10,
        staffDirectAcceptedCancelMinutes: Number.isFinite(rawStaffDirectCancelMinutes)
          ? Math.max(0, Math.min(1440, Math.round(rawStaffDirectCancelMinutes)))
          : 10
      },
      subscription: {
        enabled: subscription.enabled === true,
        templates: {
          adminPendingAudit: safeText(subscription.templates && subscription.templates.adminPendingAudit).trim(),
          adminMallOrderPaid: safeText(subscription.templates && (subscription.templates.adminMallOrderPaid || subscription.templates.orderPaid)).trim(),
          orderPaid: safeText(subscription.templates && subscription.templates.orderPaid).trim(),
          orderAssigned: safeText(subscription.templates && subscription.templates.orderAssigned).trim(),
          staffDirectOrder: safeText(subscription.templates && subscription.templates.staffDirectOrder).trim(),
          staffPublicOrderGrab: safeText(subscription.templates && (subscription.templates.staffPublicOrderGrab || subscription.templates.staffNewPublicOrder)).trim(),
          orderAccepted: safeText(subscription.templates && subscription.templates.orderAccepted).trim(),
          staffDeparture: safeText(subscription.templates && subscription.templates.staffDeparture).trim(),
          serviceProgress: safeText(subscription.templates && subscription.templates.serviceProgress).trim(),
          serviceStart: safeText(subscription.templates && subscription.templates.serviceStart).trim(),
          serviceFinish: safeText(subscription.templates && subscription.templates.serviceFinish).trim(),
          remoteUnlock: safeText(subscription.templates && subscription.templates.remoteUnlock).trim(),
          refundResult: safeText(subscription.templates && subscription.templates.refundResult).trim(),
          orderCancelled: safeText(subscription.templates && subscription.templates.orderCancelled).trim(),
          staffCancellation: safeText(subscription.templates && (subscription.templates.staffCancellation || subscription.templates.orderCancelled)).trim(),
          disputeUpdate: safeText(subscription.templates && subscription.templates.disputeUpdate).trim(),
          withdrawResult: safeText(subscription.templates && subscription.templates.withdrawResult).trim(),
          upcomingServiceReminder: safeText(subscription.templates && (subscription.templates.upcomingServiceReminder || subscription.templates.serviceReminder)).trim(),
          orderChat: safeText(subscription.templates && (subscription.templates.orderChat || subscription.templates.unreadMessage)).trim()
        }
      },
      reliability: {
        enableOfflineQueue: reliability.enableOfflineQueue !== false,
        maxTrackBatchSize: Math.min(Math.max(Math.round(Number(reliability.maxTrackBatchSize || 50)), 1), 200),
        maxRetryTimes: Math.min(Math.max(Math.round(Number(reliability.maxRetryTimes || 5)), 0), 20)
      },
      officialAccount: {
        enabled: (value.officialAccount || {}).enabled !== false,
        name: safeText((value.officialAccount || {}).name || (value.customerService || {}).officialAccountName).trim() || 'Dovelin 多芙琳宠物上门服务',
        appId: safeText((value.officialAccount || {}).appId).trim(),
        originalId: safeText((value.officialAccount || {}).originalId).trim(),
        qrCodeUrl: safeText((value.officialAccount || {}).qrCodeUrl).trim(),
        followGuideText: safeText((value.officialAccount || {}).followGuideText).trim() || '关注官方微信服务号，第一时间接收订单进展、履约打卡提醒与专属福利推送。',
        enableFollowBar: (value.officialAccount || {}).enableFollowBar === true
      },
      customerService: {
        phone: safeText((value.customerService || {}).phone).trim(),
        wechatId: safeText((value.customerService || {}).wechatId).trim(),
        workHours: safeText((value.customerService || {}).workHours).trim() || '每天 9:00-21:00',
        officialAccountName: safeText((value.officialAccount || {}).name || (value.customerService || {}).officialAccountName).trim() || 'Dovelin 多芙琳宠物上门服务'
      },
      checkinShare: {
        title: safeText((value.checkinShare || {}).title).trim() || '来签到领福利，补签卡也能拿',
        imageUrl: safeText((value.checkinShare || {}).imageUrl).trim()
      },
      generalShare: {
        imageUrl: safeText(((value.generalShare === undefined ? existingSettings.generalShare : value.generalShare) || {}).imageUrl).trim()
      },
      pricingSurcharges: normalizePricingSurcharges(value.pricingSurcharges),
      logistics: normalizeLogisticsConfig(logistics, existingSettings.logistics, includeSecrets),
      petBeautyContest: normalizePetBeautyContestConfig(value.petBeautyContest, existingSettings.petBeautyContest)
    }

    if (includeSecrets) {
      normalized.qwenApiKey = qwenApiKey
      normalized.juheTelecomKey = juheTelecomKey
    }

    return normalized
  }

  async function getSystemSettings(options = {}) {
    const res = await db.collection('platform_configs').where({ key: 'system_settings' }).limit(1).get()
    const normalized = normalizeSystemSettings(res.data[0] ? res.data[0].value : {}, options)
    const world = require('./playground-world')
    const saved = await world.read(db, world.CONFIG_ID)
    if (saved) normalized.playground = world.dimensions(saved)
    return normalized
  }

  async function releasePendingEarningsImmediately(time) {
    let cursor = ''
    while (true) {
      const where = { status: 'pending' }
      if (cursor && db.command && typeof db.command.gt === 'function') where._id = db.command.gt(cursor)
      const rows = (await db.collection('staff_earnings').where(where).orderBy('_id', 'asc').limit(100).get().catch(() => ({ data: [] }))).data || []
      for (const earning of rows) {
        if (earning.isMock === true || earning.paymentChannel === 'mock' || earning.status === 'mock_settled' || earning.withdrawRequestId || earning.frozenIncidentId) continue
        await db.collection('staff_earnings').where({ _id: earning._id, status: 'pending' }).update({ data: { status: 'available', availableAt: time, updatedAt: time } }).catch(() => {})
      }
      if (rows.length < 100) break
      cursor = rows[rows.length - 1]._id
    }
  }

  async function saveSystemSettings(settings) {
    const generalShareImage = safeText(settings.generalShare && settings.generalShare.imageUrl).trim()
    if (generalShareImage && !/^(cloud:\/\/|https:\/\/)/.test(generalShareImage)) {
      throw new Error('【通用分享封面】请上传有效的云存储图片')
    }
    if (settings.noticeTicker) {
      const items = settings.noticeTicker.items
      if (!Array.isArray(items) || items.length > 10 || items.some((text) => typeof text !== 'string' || !text.trim() || text.trim().length > 120)) {
        throw new Error('【消息滚动栏】最多发布10条，每条需为1至120字')
      }
      if (settings.noticeTicker.enabled && !items.length) throw new Error('【消息滚动栏】开启前请添加消息')
    }
    if (settings.staffDeposit) {
      const amount = Number(settings.staffDeposit.amount ?? 0)
      // 先验证基本条件，避免 amountYuanToFen 抛出通用错误
      if (!Number.isFinite(amount) || amount < 0) {
        throw new Error('【保证金设置】保证金金额必须是有效的非负数')
      }
      if (Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-7) {
        throw new Error('【保证金设置】保证金金额最多两位小数')
      }
      if (settings.staffDeposit.enabled === true && amount <= 0) {
        throw new Error('【保证金设置】启用保证金时金额必须大于0')
      }
      // 验证金额转换为分是否安全
      const amountFen = Math.round(amount * 100)
      if (!Number.isSafeInteger(amountFen)) {
        throw new Error('【保证金设置】金额过大，请输入合理的金额')
      }
    }
    if (settings.settlement) {
      if (settings.settlement.staffEarningsMode !== undefined && !['withdrawal', 'manual_redemption'].includes(settings.settlement.staffEarningsMode)) throw new Error('【结算设置】收益方式无效')
      const commissionRate = Number(settings.settlement.staffCommissionRate ?? 0.7)
      const settlementDelayDays = Number(settings.settlement.settlementDelayDays ?? 1)
      const minWithdrawAmount = Number(settings.settlement.minWithdrawAmount ?? 10)
      const withdrawFeeRate = Number(settings.settlement.withdrawFeeRate || 0)
      if (!Number.isFinite(commissionRate) || commissionRate < 0 || commissionRate > 1) {
        throw new Error('【结算设置】宠托师订单收益分成比例必须在 0-1 之间')
      }
      if (!Number.isFinite(settlementDelayDays) || settlementDelayDays < 0 || Math.floor(settlementDelayDays) !== settlementDelayDays) {
        throw new Error('【结算设置】订单完成后可提现天数必须是非负整数')
      }
      if (!Number.isFinite(minWithdrawAmount) || minWithdrawAmount < 0 || Math.abs(minWithdrawAmount * 100 - Math.round(minWithdrawAmount * 100)) > 1e-7) {
        throw new Error('【结算设置】宠托师单次最低提现金额必须是最多两位小数的非负金额')
      }
      if (!Number.isSafeInteger(Math.round(minWithdrawAmount * 100))) {
        throw new Error('【结算设置】宠托师单次最低提现金额过大')
      }
      if (!Number.isFinite(withdrawFeeRate) || withdrawFeeRate < 0 || withdrawFeeRate > 1) {
        throw new Error('【结算设置】提现手续费比例必须在 0-1 之间')
      }
    }
    const invitation = settings.invitation || settings.userAssets || {}
    const invitationAmounts = [invitation.rewardAmount, invitation.maxRewardPerUser, invitation.userMinWithdrawAmount]
    if (invitationAmounts.some((value) => value !== undefined && (!Number.isFinite(Number(value)) || Number(value) < 0 || !Number.isSafeInteger(Math.round(Number(value) * 100)) || Math.abs(Number(value) * 100 - Math.round(Number(value) * 100)) > 1e-7))) {
      throw new Error('【邀请活动设置】收益、个人累计上限和最低提现金额必须是最多两位小数的非负金额')
    }
    if (invitation.commissionValidityDays !== undefined && invitation.commissionValidityDays !== null && invitation.commissionValidityDays !== '') {
      const days = Number(invitation.commissionValidityDays)
      if (!Number.isFinite(days) || days < 0 || !Number.isInteger(days)) {
        throw new Error('【邀请活动设置】佣金有效期天数必须为非负整数')
      }
    }
    if (settings.staffZhima && settings.staffZhima.enabled) {
      const minScore = Number(settings.staffZhima.minScore)
      if (!Number.isFinite(minScore) || minScore < 350 || minScore > 950) {
        throw new Error('【宠托师芝麻信用】最低准入信用分必须在 350 至 950 之间')
      }
    }
    if (settings.petBeautyContest) {
      const prize = Number(settings.petBeautyContest.firstPrizeAmount ?? settings.petBeautyContest.rewardAmount ?? 0)
      if (!Number.isFinite(prize) || prize < 0 || Math.abs(prize * 100 - Math.round(prize * 100)) > 1e-7) {
        throw new Error('【最美宠物大赛设置】第一名奖金必须是最多两位小数的非负金额')
      }
      if (!Number.isSafeInteger(Math.round(prize * 100))) {
        throw new Error('【最美宠物大赛设置】第一名奖金金额过大')
      }
    }
    const time = now()
    const existing = await db.collection('platform_configs').where({ key: 'system_settings' }).limit(1).get()
    const previousValue = existing.data[0] ? existing.data[0].value : {}
    const value = normalizeSystemSettings(settings, { includeSecrets: true, existingSettings: previousValue, existingPayment: previousValue.payment || {} })
    if (value.staffSupplies.shippingEnabled && (
      !Number.isFinite(value.staffSupplies.supplyFeeAmount) ||
      value.staffSupplies.supplyFeeAmount <= 0 ||
      !value.staffDeposit.enabled ||
      value.staffSupplies.supplyFeeAmount >= value.staffDeposit.amount
    )) throw new Error('【首次用品寄送】用品费用必须大于0且小于已启用的保证金金额')
    if (settings.playground) {
      const world = require('./playground-world')
      await db.runTransaction(async tx => {
        const { _id: configDocumentId, ...previous } = await world.read(tx, world.CONFIG_ID) || {}
        if (value.playground.width < (previous.usedWidth || 0) || value.playground.height < (previous.usedHeight || 0)) throw new Error('地面缩小后会超出已有房屋范围，请保留已有宅基地')
        await tx.collection('pet_playground_plots').doc(world.CONFIG_ID).set({ data: { ...previous, ...value.playground } })
      })
    }
    const payload = { key: 'system_settings', value, updatedAt: time }
    if (existing.data[0]) {
      await db.collection('platform_configs').doc(existing.data[0]._id).update({ data: payload })
      if (Number(value.settlement && value.settlement.settlementDelayDays) === 0) await releasePendingEarningsImmediately(time)
      return { _id: existing.data[0]._id, ...payload }
    }
    const created = await db.collection('platform_configs').add({ data: { ...payload, createdAt: time } })
    if (Number(value.settlement && value.settlement.settlementDelayDays) === 0) await releasePendingEarningsImmediately(time)
    return { _id: created._id, ...payload, createdAt: time }
  }

  return {
    normalizeHomeHeroCarousel,
    normalizeHomePageConfig,
    pickPaymentSecret,
    maskConfigured,
    normalizePaymentConfig,
    normalizePricingSurcharges,
    normalizePetBeautyContestConfig,
    normalizeStaffZhimaConfig,
    normalizeSystemSettings,
    getSystemSettings,
    saveSystemSettings
  }
}
