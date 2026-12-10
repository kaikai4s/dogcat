const { formatBeijingDate } = require('../../../utils/format')
const { callFunction, showError, setCachedSystemSettings, getCloudEnv } = require('../../../utils/cloud')
const { uploadImage } = require('../../../utils/image-upload')
const { subscriptionTemplateIssue } = require('../../../utils/subscription-options')
const { paymentKeyInputIssue } = require('./payment-config')

const quizOptionValues = ['A', 'B', 'C', 'D', 'E', 'F']
const requiredSupplyItems = ['一次性手套', '一次性口罩', '一次性鞋套', '宠物安全消毒用品']

const defaultSupplyItemObjects = [
  { id: 'supply_gloves', name: '一次性手套', description: '佩戴防接触感染，足量自备', purchaseUrl: '', enabled: true },
  { id: 'supply_mask', name: '一次性口罩', description: '规范防护，入户全程佩戴', purchaseUrl: '', enabled: true },
  { id: 'supply_shoes', name: '一次性鞋套', description: '进门即穿戴，保护家庭卫生', purchaseUrl: '', enabled: true },
  { id: 'supply_disinfectant', name: '安全宠物消毒用品', description: '宠物专用安全无毒，进门及工具消毒', purchaseUrl: '', enabled: true }
]

function normalizeLogisticsConfig(value = {}) {
  return { enabled: value.enabled !== false, provider: value.provider || 'juhe',
    juheKeyConfigured: value.juheKeyConfigured || '', juheKeyInput: '',
    appCodeConfigured: value.appCodeConfigured || '', appCodeInput: '',
    keyConfigured: value.keyConfigured || '', keyInput: '', customer: value.customer || '' }
}

// Amounts use yuan in the existing settings/API; require exact positive cents.
function validAmount(value, allowZero = false) {
  const text = String(value).trim()
  const amount = Number(text)
  return /^\d+(\.\d{1,2})?$/.test(text) && Number.isFinite(amount) &&
    Number.isSafeInteger(Math.round(amount * 100)) && (allowZero ? amount >= 0 : amount > 0)
}

function validReimbursementCount(value) {
  const count = Number(value)
  const validType = typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value.trim()))
  return validType && Number.isSafeInteger(count) && count >= 0
}

function normalizeStaffZhima(zhima = {}) {
  const minScoreNum = Number(zhima.minScore)
  return {
    enabled: zhima.enabled === true,
    minScore: Number.isFinite(minScoreNum) && minScoreNum >= 350 && minScoreNum <= 950 ? Math.round(minScoreNum) : 650,
    rulesText: zhima.rulesText || '宠托师必须具备良好的信用记录，支付宝芝麻信用分达到门槛并上传信用分与实名主页截屏方可申请。',
    scoreTemplateUrl: String(zhima.scoreTemplateUrl || zhima.scoreTemplateFileId || '').trim(),
    profileTemplateUrl: String(zhima.profileTemplateUrl || zhima.profileTemplateFileId || '').trim(),
    scoreTemplateTempUrl: String(zhima.scoreTemplateTempUrl || '').trim(),
    profileTemplateTempUrl: String(zhima.profileTemplateTempUrl || '').trim()
  }
}

function normalizeStaffDeposit(deposit = {}) {
  return {
    ...deposit,
    enabled: deposit.enabled === true && validAmount(deposit.amount),
    amount: validAmount(deposit.amount, true) ? Number(deposit.amount) : 0,
    rulesText: deposit.rulesText || '保证金金额以平台配置为准，首次用品寄送与费用由宠托师另行确认。',
    refundRulesText: deposit.refundRulesText || '未确认或未发货的首次用品不收取费用；已发货的按确认时费用及减免审核结果结算，可退余额以审核明细为准。',
    forfeitRulesText: deposit.forfeitRulesText || '违规没收须有依据和记录；首次用品费用单列，不计入违规没收。'
  }
}

function defaultTransferScenes(transfer = {}) {
  const rawScenes = transfer.scenes || {}
  const commissionSceneId = rawScenes.commission?.sceneId || transfer.sceneId || '1005'
  const commissionPerception = rawScenes.commission?.userRecvPerception || transfer.userRecvPerception || '佣金报酬'
  const commission = {
    sceneId: commissionSceneId,
    userRecvPerception: commissionPerception,
    sceneReportInfos: Array.isArray(rawScenes.commission?.sceneReportInfos) && rawScenes.commission.sceneReportInfos.length
      ? rawScenes.commission.sceneReportInfos
      : (Array.isArray(transfer.sceneReportInfos) && transfer.sceneReportInfos.length
          ? transfer.sceneReportInfos
          : [
              { info_type: '岗位类型', info_content: '宠托师' },
              { info_type: '报酬说明', info_content: '宠托师上门服务收益提现' }
            ])
  }
  const marketing = {
    sceneId: rawScenes.marketing?.sceneId || commissionSceneId,
    userRecvPerception: rawScenes.marketing?.userRecvPerception || '佣金报酬',
    sceneReportInfos: Array.isArray(rawScenes.marketing?.sceneReportInfos) && rawScenes.marketing.sceneReportInfos.length
      ? rawScenes.marketing.sceneReportInfos
      : [
          { info_type: '岗位类型', info_content: '平台推广顾问' },
          { info_type: '报酬说明', info_content: '邀请好友推广佣金提现' }
        ]
  }
  const reimbursement = {
    sceneId: rawScenes.reimbursement?.sceneId || commissionSceneId,
    userRecvPerception: rawScenes.reimbursement?.userRecvPerception || '报销款',
    sceneReportInfos: Array.isArray(rawScenes.reimbursement?.sceneReportInfos) && rawScenes.reimbursement.sceneReportInfos.length
      ? rawScenes.reimbursement.sceneReportInfos
      : [
          { info_type: '岗位类型', info_content: '宠托师' },
          { info_type: '报酬说明', info_content: '一次性服务用品采购报销' }
        ]
  }
  return { commission, marketing, reimbursement }
}

function normalizeStaffSupplies(supplies = {}) {
  let items = Array.isArray(supplies.items) && supplies.items.length
    ? supplies.items.map((item, idx) => ({
        id: item.id || `supply_${idx + 1}`,
        name: String(item.name || '').trim(),
        description: String(item.description || '').trim(),
        purchaseUrl: String(item.purchaseUrl || '').trim(),
        enabled: item.enabled !== false
      })).filter((i) => i.name)
    : (Array.isArray(supplies.requiredItems) ? supplies.requiredItems : requiredSupplyItems).map((name, idx) => {
        const defaultObj = defaultSupplyItemObjects.find((d) => d.name === name)
        return {
          id: `supply_${idx + 1}`,
          name: String(name || '').trim(),
          description: defaultObj ? defaultObj.description : '',
          purchaseUrl: '',
          enabled: true
        }
      }).filter((i) => i.name)

  if (!items.some((i) => i.name.includes('鞋套'))) {
    items.splice(2, 0, { id: 'supply_shoes', name: '一次性鞋套', description: '进门即穿戴，保护家庭卫生', purchaseUrl: '', enabled: true })
  }

  const requiredItems = items.filter((i) => i.enabled).map((i) => i.name)

  return {
    ...supplies,
    reimbursementEnabled: supplies.reimbursementEnabled === true,
    shippingEnabled: supplies.shippingEnabled === true,
    supplyFeeAmount: validAmount(supplies.supplyFeeAmount, true) ? Number(supplies.supplyFeeAmount) : 0,
    reimbursementAmount: validAmount(supplies.reimbursementAmount, true) ? Number(supplies.reimbursementAmount) : (validAmount(supplies.maxReimbursementAmount, true) ? Number(supplies.maxReimbursementAmount) : 200),
    reimbursementMode: ['order_count', 'invite_count', 'either'].includes(supplies.reimbursementMode) ? supplies.reimbursementMode : 'order_count',
    reimbursementOrderCount: Math.max(0, Number(supplies.reimbursementOrderCount || 0)),
    reimbursementInviteCount: Math.max(0, Number(supplies.reimbursementInviteCount || 0)),
    purchaseRequired: supplies.purchaseRequired === true,
    items,
    requiredItems: requiredItems.length ? requiredItems : [...requiredSupplyItems],
    auditNotice: supplies.auditNotice || '视频审核必须检查手套、口罩、鞋套、宠物安全消毒用品。严格考核可能不通过；未正式认证不报销。仅正式认证后首次申请可报销，实习阶段不可申请。',
    transfer: {
      enabled: false,
      sceneId: '',
      userRecvPerception: '',
      platformDailyMaxAmount: '',
      maxAmount: '',
      recipientDailyMaxAmount: '',
      sceneReportInfos: [],
      ...(supplies.transfer || {}),
      scenes: defaultTransferScenes(supplies.transfer || {})
    }
  }
}

function normalizeInvitationConfig(invitation = {}) {
  return {
    ...invitation,
    enabled: invitation.enabled === true,
    rewardAmount: validAmount(invitation.rewardAmount, true) ? Number(invitation.rewardAmount) : 0,
    maxRewardPerUser: validAmount(invitation.maxRewardPerUser, true) ? Number(invitation.maxRewardPerUser) : 0,
    userMinWithdrawAmount: validAmount(invitation.userMinWithdrawAmount, true) ? Number(invitation.userMinWithdrawAmount) : 10,
    commissionValidityDays: Math.max(0, Math.floor(Number(invitation.commissionValidityDays || 0))),
    reimbursementMode: invitation.reimbursementMode === 'invite_count' ? 'invite_count' : 'order_count',
    reimbursementOrderCount: Math.max(0, Number(invitation.reimbursementOrderCount || 0)),
    reimbursementInviteCount: Math.max(0, Number(invitation.reimbursementInviteCount || 0)),
    shareImageUrl: invitation.shareImageUrl || '',
    shareImageTempUrl: invitation.shareImageTempUrl || ''
  }
}

const CAROUSEL_LINK_PRESETS = [
  { label: '不跳转（仅展示图片/视频）', value: 'none', url: '', title: '' },
  { label: '快速预约服务', value: 'booking', url: '/pages/client/orders/create/index', title: '去预约' },
  { label: '附近宠托师', value: 'sitters', url: '/pages/client/sitters/list/index', title: '找宠托师' },
  { label: '积分商城', value: 'points', url: '/pages/client/points/index', title: '积分商城' },
  { label: '宠物用品商城', value: 'mall', url: '/pages/client/mall/list/index', title: '逛商城' },
  { label: '领券中心', value: 'coupons', url: '/pages/client/coupons/list/index', title: '领优惠券' },
  { label: '幸运大转盘抽奖', value: 'lottery', url: '/pages/client/lottery/index', title: '去抽奖' },
  { label: '最美宠物评选', value: 'petBeauty', url: '/pages/client/pet-beauty/activity/index', title: '去参赛' },
  { label: 'AI 宠护管家', value: 'aiAssistant', url: '/pages/client/ai-assistant/index', title: '体验 AI' },
  { label: '我的订单中心', value: 'orders', url: '/pages/client/orders/list/index', title: '我的订单' },
  { label: '我的宠物档案', value: 'pets', url: '/pages/client/pets/list/index', title: '宠物档案' },
  { label: '平台服务与保障', value: 'agreement', url: '/pages/common/agreement/index', title: '服务保障' },
  { label: '自定义页面路径', value: 'custom', url: '', title: '查看详情' }
]

function getLinkPresetIndex(url, linkType) {
  const cleanUrl = String(url || '').trim()
  if (!cleanUrl && (!linkType || linkType === 'none')) return 0
  const found = CAROUSEL_LINK_PRESETS.findIndex((p) => p.url && cleanUrl.startsWith(p.url))
  if (found > 0) return found
  if (linkType && linkType !== 'none') {
    const byType = CAROUSEL_LINK_PRESETS.findIndex((p) => p.value === linkType)
    if (byType > 0) return byType
  }
  return cleanUrl ? CAROUSEL_LINK_PRESETS.length - 1 : 0
}

function createEmptyItem() {
  return {
    id: `hero_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    type: 'image',
    fileId: '',
    posterFileId: '',
    title: '',
    subtitle: '',
    linkType: 'none',
    linkUrl: '',
    linkTitle: '',
    enabled: true,
    sort: 10,
    tempUrl: '',
    posterTempUrl: ''
  }
}

function createEmptyTrainingVideo(index = 0) {
  return {
    key: `training_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    title: '',
    description: '',
    durationText: '',
    durationSeconds: 0,
    durationFileId: '',
    fileId: '',
    posterFileId: '',
    enabled: true,
    sort: (index + 1) * 10,
    tempUrl: '',
    posterTempUrl: ''
  }
}

function normalizePaymentConfig(payment = {}) {
  // Never render returned credentials, even if an older backend omits redaction.
  const { apiV3Key, privateKey, merchantPrivateKey, platformPublicKey, ...publicPayment } = payment
  return {
    ...publicPayment,
    enabled: payment.enabled !== false,
    mode: payment.mode === 'wechat' ? 'wechat' : 'mock',
    mchId: payment.mchId || '',
    appId: payment.appId || '',
    notifyUrl: payment.notifyUrl || '',
    certSerialNo: payment.certSerialNo || payment.merchantCertSerialNo || '',
    platformCertSerialNo: payment.platformCertSerialNo || '',
    refundEnabled: payment.refundEnabled !== false,
    allowMockInProduction: payment.allowMockInProduction === true,
    apiV3KeyConfigured: payment.apiV3KeyConfigured === true,
    privateKeyConfigured: payment.privateKeyConfigured === true,
    platformPublicKeyConfigured: payment.platformPublicKeyConfigured === true,
    apiV3KeyInput: '',
    privateKeyInput: '',
    platformPublicKeyInput: ''
  }
}

function normalizeSettlementConfig(settlement = {}) {
  const cancelMinutesInput = settlement.staffAcceptedCancelMinutes
  const rawStaffCancelMinutes = Number(cancelMinutesInput === undefined || cancelMinutesInput === '' || cancelMinutesInput === null ? 10 : cancelMinutesInput)
  const directCancelMinutesInput = settlement.staffDirectAcceptedCancelMinutes
  const rawStaffDirectCancelMinutes = Number(directCancelMinutesInput === undefined || directCancelMinutesInput === '' || directCancelMinutesInput === null ? 10 : directCancelMinutesInput)
  return {
    ...settlement,
    staffEarningsMode: settlement.staffEarningsMode === 'manual_redemption' ? 'manual_redemption' : 'withdrawal',
    staffCommissionRate: Number(settlement.staffCommissionRate === undefined ? 0.7 : settlement.staffCommissionRate),
    settlementDelayDays: Number(settlement.settlementDelayDays === undefined ? 1 : settlement.settlementDelayDays),
    minWithdrawAmount: Number(settlement.minWithdrawAmount === undefined ? 10 : settlement.minWithdrawAmount),
    withdrawFeeRate: Number(settlement.withdrawFeeRate || 0),
    staffAcceptedCancelMinutes: Number.isFinite(rawStaffCancelMinutes)
      ? Math.max(0, Math.min(1440, Math.round(rawStaffCancelMinutes)))
      : 10,
    staffDirectAcceptedCancelMinutes: Number.isFinite(rawStaffDirectCancelMinutes)
      ? Math.max(0, Math.min(1440, Math.round(rawStaffDirectCancelMinutes)))
      : 10
  }
}

function normalizeSubscriptionConfig(subscription = {}) {
  const templates = subscription.templates || {}
  return {
    ...subscription,
    enabled: subscription.enabled === true,
    templates: {
      ...templates,
      adminPendingAudit: templates.adminPendingAudit || '',
      adminMallOrderPaid: templates.adminMallOrderPaid || templates.orderPaid || '',
      orderPaid: templates.orderPaid || '',
      orderAssigned: templates.orderAssigned || '',
      staffDirectOrder: templates.staffDirectOrder || '',
      staffPublicOrderGrab: templates.staffPublicOrderGrab || '',
      orderAccepted: templates.orderAccepted || '',
      staffDeparture: templates.staffDeparture || '',
      serviceStart: templates.serviceStart || '',
      serviceProgress: templates.serviceProgress || '',
      serviceFinish: templates.serviceFinish || '',
      remoteUnlock: templates.remoteUnlock || '',
      refundResult: templates.refundResult || '',
      orderCancelled: templates.orderCancelled || '',
      staffCancellation: templates.staffCancellation || '',
      disputeUpdate: templates.disputeUpdate || '',
      withdrawResult: templates.withdrawResult || '',
      upcomingServiceReminder: templates.upcomingServiceReminder || templates.serviceReminder || '',
      orderChat: templates.orderChat || ''
    }
  }
}

function normalizeReliabilityConfig(reliability = {}) {
  return {
    ...reliability,
    enableOfflineQueue: reliability.enableOfflineQueue !== false,
    maxTrackBatchSize: Number(reliability.maxTrackBatchSize || 50),
    maxRetryTimes: Number(reliability.maxRetryTimes || 5)
  }
}

function normalizeCustomerServiceConfig(customerService = {}, officialAccount = {}) {
  return {
    ...customerService,
    phone: customerService.phone || '',
    wechatId: customerService.wechatId || '',
    workHours: customerService.workHours || '每天 9:00-21:00',
    officialAccountName: (officialAccount && officialAccount.name) || customerService.officialAccountName || 'Dovelin 多芙琳宠物上门服务'
  }
}

function normalizeOfficialAccountConfig(officialAccount = {}, customerService = {}) {
  const source = officialAccount || {}
  const name = String(source.name || (customerService && customerService.officialAccountName) || '').trim() || 'Dovelin 多芙琳宠物上门服务'
  return {
    enabled: source.enabled !== false,
    name,
    appId: String(source.appId || '').trim(),
    originalId: String(source.originalId || '').trim(),
    qrCodeUrl: String(source.qrCodeUrl || '').trim(),
    qrCodeTempUrl: source.qrCodeUrl && /^https?:\/\//.test(source.qrCodeUrl) ? source.qrCodeUrl : '',
    followGuideText: String(source.followGuideText || '').trim() || '关注官方微信服务号，第一时间接收订单进展、履约打卡提醒与专属福利推送。',
    enableFollowBar: source.enableFollowBar === true
  }
}

function normalizeCheckinShareConfig(checkinShare = {}) {
  return {
    ...checkinShare,
    title: checkinShare.title || '来签到领福利，补签卡也能拿',
    imageUrl: checkinShare.imageUrl || '',
    imageTempUrl: checkinShare.imageUrl && /^https?:\/\//.test(checkinShare.imageUrl) ? checkinShare.imageUrl : ''
  }
}

function normalizeGeneralShareConfig(generalShare = {}) {
  const imageUrl = String(generalShare.imageUrl || '').trim()
  return { imageUrl, imageTempUrl: /^https?:\/\//.test(imageUrl) ? imageUrl : '' }
}

function normalizeNoticeTicker(value = {}) {
  return { enabled: value.enabled === true, items: Array.isArray(value.items) ? value.items.slice() : [] }
}

function createEmptyQuizQuestion() {
  const id = `q_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
  return {
    id,
    type: 'single',
    question: '',
    options: [
      { value: 'A', label: '' },
      { value: 'B', label: '' },
      { value: 'C', label: '' }
    ],
    answer: 'A'
  }
}

function formatFileSize(size) {
  if (!size) return ''
  return size >= 1024 * 1024 ? `${(size / 1024 / 1024).toFixed(1)}MB` : `${Math.ceil(size / 1024)}KB`
}

function getUploadErrorMessage(error, label, maxSizeText) {
  const message = (error && (error.errMsg || error.message)) || ''
  if (/size|exceed|too large|oversize|最大|大小|limit/i.test(message)) {
    return `${label}上传失败：压缩后的文件仍超过云存储限制，请重新压缩后再上传${maxSizeText ? `（建议不超过 ${maxSizeText}）` : ''}`
  }
  return `${label}上传失败：${message || '请检查文件大小、格式或网络后重试'}`
}

function normalizeStaffTrainingConfig(training = {}) {
  const sourceQuiz = Array.isArray(training.quiz) ? training.quiz : []
  const sourceVideos = Array.isArray(training.videos) ? training.videos : []
  const guide = training.videoAuditGuide || {}
  return {
    ...training,
    passScore: Math.min(Math.max(Math.round(Number(training.passScore || 80)), 1), 100),
    videoPassPercent: Number.isInteger(Number(training.videoPassPercent)) && Number(training.videoPassPercent) >= 1 && Number(training.videoPassPercent) <= 100 ? Number(training.videoPassPercent) : 80,
    videoAuditGuide: {
      wechatId: (guide.wechatId || 'pet-service-admin').trim(),
      remarkTemplate: (guide.remarkTemplate || '宠托师审核 + 姓名 + 手机号').trim(),
      description: (guide.description || '请添加平台审核微信并按备注格式发送信息，管理员完成线上视频审核后会在后台更新结果。').trim(),
      requiredItemsNotice: (guide.requiredItemsNotice || '视频通话审核必备用品（须提前自备）：一次性手套、一次性口罩、一次性鞋套安全宠物消毒用品。').trim(),
      strictWarning: (guide.strictWarning || '温馨提醒：平台对审核员有严格要求，存在不通过的风险。备齐物资为必备前提，但不代表必然通过；如因其他原因未正式通过认证，平台不予报销宠物用品。成为认证宠托师后可申请首次用品报销，每人仅限首次申请，后续用品自备且不报销。').trim()
    },
    quiz: sourceQuiz.map((item, index) => {
      const options = (Array.isArray(item.options) ? item.options : []).slice(0, quizOptionValues.length).map((option, optionIndex) => ({
        ...option,
        value: quizOptionValues[optionIndex],
        label: option.label || ''
      }))
      while (options.length < 2) options.push({ value: quizOptionValues[options.length], label: '' })
      const answer = options.some((option) => option.value === item.answer) ? item.answer : options[0].value
      return {
        ...item,
        id: item.id || `q${index + 1}`,
        type: 'single',
        question: item.question || '',
        options,
        answer
      }
    }),
    videos: sourceVideos.map((item, index) => ({
      ...item,
      key: item.key || `training_${index + 1}`,
      title: item.title || '',
      description: item.description || '',
      durationText: item.durationText || '',
      fileId: item.fileId || '',
      posterFileId: item.posterFileId || '',
      enabled: item.enabled !== false,
      sort: Number(item.sort) || (index + 1) * 10,
      tempUrl: item.tempUrl || '',
      posterTempUrl: item.posterTempUrl || ''
    })).sort((a, b) => a.sort - b.sort)
  }
}

function normalizePricingSurcharges(config = {}) {
  const source = config || {}
  const dateSurcharges = Array.isArray(source.dateSurcharges) ? source.dateSurcharges : []
  const timeSlotSurcharges = Array.isArray(source.timeSlotSurcharges) ? source.timeSlotSurcharges : []
  return {
    enabled: source.enabled !== false,
    dateSurcharges: dateSurcharges.map((d, i) => ({
      id: d.id || `ds_${Date.now()}_${i}`,
      date: String(d.date || '').trim(),
      name: String(d.name || d.tag || '特殊日期加价').trim(),
      surcharge: Number(d.surcharge || 0),
      enabled: d.enabled !== false
    })).filter((d) => d.date),
    timeSlotSurcharges: timeSlotSurcharges.map((s, i) => ({
      id: s.id || `ts_${Date.now()}_${i}`,
      startTime: String(s.startTime || '').trim(),
      endTime: String(s.endTime || '').trim(),
      name: String(s.name || s.tag || '特殊时段加价').trim(),
      surcharge: Number(s.surcharge || 0),
      enabled: s.enabled !== false
    })).filter((s) => s.startTime && s.endTime)
  }
}

function normalizeCarouselConfig(carousel = {}) {
  const source = carousel || {}
  const rotateIntervalMs = Number(source.rotateIntervalMs || 5000)
  const rotateIntervalSec = Math.max(Math.round(rotateIntervalMs / 1000), 1)
  const items = Array.isArray(source.items) ? source.items : []
  const normalizedItems = items.map((item, index) => ({
    ...item,
    id: item.id || `hero_${Date.now()}_${index}`,
    type: item.type === 'video' ? 'video' : 'image',
    fileId: item.fileId || '',
    posterFileId: item.posterFileId || '',
    title: item.title || '',
    subtitle: item.subtitle || '',
    linkType: item.linkType || (item.linkUrl ? 'custom' : 'none'),
    linkUrl: item.linkUrl || '',
    linkTitle: item.linkTitle || '',
    enabled: item.enabled !== false,
    sort: Number(item.sort) || (index + 1) * 10,
    tempUrl: '',
    posterTempUrl: ''
  })).sort((a, b) => a.sort - b.sort)

  return {
    ...source,
    enabled: source.enabled === true,
    autoRotate: source.autoRotate !== false,
    rotateIntervalMs: rotateIntervalSec * 1000,
    rotateIntervalSec,
    items: normalizedItems
  }
}

const homeModuleOptions = [
  { key: 'quickBooking', label: '核心预约 CTA' },
  { key: 'nearbySitters', label: '附近宠托师入口' },
  { key: 'repeatBooking', label: '再次预约' },
  { key: 'hotServices', label: '热门服务卡' },
  { key: 'newbieCoupon', label: '新人优惠' },
  { key: 'featuredSitters', label: '精选宠托师' },
  { key: 'platformAssurance', label: '平台保障' },
  { key: 'historyStats', label: '服务安心指数' },
  { key: 'lottery', label: '抽奖活动横幅' },
  { key: 'petBeautyActivity', label: '最美宠物活动' }
]

function normalizeHomePageConfig(homePage = {}) {
  const modules = homePage.modules || {}
  return {
    ...homePage,
    ctaTitle: homePage.ctaTitle || '立即预约上门宠护',
    ctaSubtitle: homePage.ctaSubtitle || '填写宠物和服务时间，平台认证宠托师快速响应。',
    ctaText: homePage.ctaText || '立即预约',
    nearbyTitle: homePage.nearbyTitle || '附近宠托师',
    repeatTitle: homePage.repeatTitle || '一键复购',
    couponTitle: homePage.couponTitle || '新人优惠',
    assuranceTitle: homePage.assuranceTitle || '平台保障',
    modules: homeModuleOptions.reduce((result, item) => ({ ...result, [item.key]: modules[item.key] !== false }), { ...modules })
  }
}

function normalizePetBeautyContestConfig(contest = {}) {
  const source = contest || {}
  const rawPrize = source.firstPrizeAmount !== undefined ? source.firstPrizeAmount : source.rewardAmount
  const firstPrizeAmount = Number(rawPrize === undefined || rawPrize === '' ? 500 : rawPrize)
  return {
    enabled: source.enabled !== false,
    enableFrontendDisqualify: source.enableFrontendDisqualify !== false,
    firstPrizeAmount: Number.isFinite(firstPrizeAmount) ? Math.max(0, firstPrizeAmount) : 500,
    rewardAmount: Number.isFinite(firstPrizeAmount) ? Math.max(0, firstPrizeAmount) : 500,
    posterFileId: String(source.posterFileId || source.posterUrl || '').trim(),
    posterUrl: String(source.posterUrl || source.posterFileId || '').trim(),
    posterTempUrl: source.posterTempUrl || '',
    bannerTitle: String(source.bannerTitle || '最美爱宠月度大赛').trim(),
    bannerSubtitle: String(source.bannerSubtitle || '晒出爱宠萌照 · 赢取月度现金大奖与全服专属头衔').trim(),
    rulesSummary: String(source.rulesSummary || '每月评选 · 每日免费投1票 · 榜首专享现金奖与全服荣誉').trim(),
    detailedRules: String(source.detailedRules || '').trim()
  }
}

function buildSettingSummary(settings = {}) {
  const payment = settings.payment || normalizePaymentConfig()
  const subscription = settings.subscription || normalizeSubscriptionConfig()
  const petBeautyContest = settings.petBeautyContest || normalizePetBeautyContestConfig()
  const templates = subscription.templates || {}
  const configuredTemplateCount = Object.keys(templates).filter(key => !subscriptionTemplateIssue(templates[key])).length
  const carousel = settings.homeHeroCarousel || normalizeCarouselConfig()
  const carouselItems = carousel.items || []
  const enabledCarouselCount = carouselItems.filter((item) => item.enabled !== false).length
  const homePage = settings.homePage || normalizeHomePageConfig()
  const modules = homePage.modules || {}
  const enabledModuleCount = homeModuleOptions.filter((item) => modules[item.key] !== false).length
  const customerService = settings.customerService || normalizeCustomerServiceConfig()
  const officialAccount = settings.officialAccount || normalizeOfficialAccountConfig(settings.officialAccount, customerService)
  const checkinShare = settings.checkinShare || normalizeCheckinShareConfig()
  const generalShare = settings.generalShare || normalizeGeneralShareConfig()
  const noticeTicker = settings.noticeTicker || normalizeNoticeTicker()
  const settlement = settings.settlement || normalizeSettlementConfig()
  const reliability = settings.reliability || normalizeReliabilityConfig()
  const staffTraining = settings.staffTraining || normalizeStaffTrainingConfig()
  const quiz = staffTraining.quiz || []
  const videos = staffTraining.videos || []
  const enabledVideoCount = videos.filter((item) => item.enabled !== false).length

  return {
    debug: settings.enableTestAddressMode ? '测试地址模式已开启' : '测试地址模式已关闭',
    manor3d: settings.enableManor3d === false ? '前台 3D 庄园已关闭' : '前台 3D 庄园已开启',
    petBreedAi: settings.enablePetBreedAi === false ? '前台宠物档案 AI 识别已关闭' : '前台宠物档案 AI 识别已开启',
    payment: `${payment.enabled ? '支付已启用' : '支付已关闭'} · ${payment.mode === 'wechat' ? '微信支付' : '模拟支付'} · ${payment.refundEnabled ? '退款已启用' : '退款已关闭'}`,
    subscription: `${subscription.enabled ? '订阅已启用' : '订阅已关闭'} · 已配置 ${configuredTemplateCount} 个模板`,
    customerService: `${customerService.phone || '未配置电话'} · ${customerService.workHours || '未配置时间'}`,
    officialAccount: `${officialAccount.enabled ? '服务号已启用' : '服务号已停用'} · ${officialAccount.name || '未配置名称'} · ${officialAccount.qrCodeUrl ? '已上传二维码' : '未传二维码'}`,
    checkinShare: `${checkinShare.title || '未配置标题'} · ${checkinShare.imageUrl ? '已配置封面' : '未配置封面'}`,
    generalShare: generalShare.imageUrl ? '已配置通用封面' : '使用默认封面',
    noticeTicker: `${noticeTicker.enabled ? '展示中' : '已关闭'} · ${noticeTicker.items.length} 条消息`,
    maintenance: ['petRanking', 'booking', 'invitation'].filter(key => settings.maintenance?.[key] === true).length + '/3 项维护中',
    settlementReliability: `${settlement.staffEarningsMode === 'manual_redemption' ? '后台兑换' : '自主提现'} · 分成 ${Math.round(Number(settlement.staffCommissionRate || 0) * 100)}% · 普通单免责 ${settlement.staffAcceptedCancelMinutes} 分钟 · 指定单免责 ${settlement.staffDirectAcceptedCancelMinutes} 分钟 · 完单 ${settlement.settlementDelayDays} 天后可提现 · 最低 ¥${Number(settlement.minWithdrawAmount || 0).toFixed(2)}`,
    carousel: `${carousel.enabled ? '轮播已启用' : '轮播已关闭'} · ${enabledCarouselCount}/${carouselItems.length} 个素材启用`,
    homePage: `${enabledModuleCount}/${homeModuleOptions.length} 个模块启用 · ${homePage.ctaTitle || '未配置标题'}`,
    petBeautyContest: `${petBeautyContest.enabled === false ? '即将开始 · 无现金奖金' : '已开启 · 月度冠军 ¥' + petBeautyContest.firstPrizeAmount} · ${petBeautyContest.enableFrontendDisqualify !== false ? '前台下架开启' : '前台下架关闭'} · ${petBeautyContest.posterUrl ? '已配海报' : '默认海报'}`,
    petProfileLimit: `每位用户上限 ${Number(settings.maxPetsPerUser || 20)} 只`,
    staffTraining: `观看达 ${staffTraining.videoPassPercent}% · 及格 ${staffTraining.passScore} 分 · ${quiz.length} 道题 · ${enabledVideoCount}/${videos.length} 视频 · 审核微信: ${(staffTraining.videoAuditGuide && staffTraining.videoAuditGuide.wechatId) || '未配置'}`,
    pricingSurcharges: (settings.pricingSurcharges && settings.pricingSurcharges.enabled !== false)
      ? `${((settings.pricingSurcharges && settings.pricingSurcharges.dateSurcharges) || []).filter((d) => d.enabled !== false).length} 个日期加价 · ${((settings.pricingSurcharges && settings.pricingSurcharges.timeSlotSurcharges) || []).filter((s) => s.enabled !== false).length} 个时段加价`
      : '特殊加价已停用',
    realNameVerification: settings.juheTelecomKeyConfigured ? `已配置密钥 (${settings.juheTelecomKeyConfigured})` : '未配置 (开发/Mock模式)',
    configuredTemplateCount,
    enabledCarouselCount,
    carouselCount: carouselItems.length,
    enabledModuleCount,
    moduleCount: homeModuleOptions.length
  }
}

Page({
  data: {
    logisticsProviderLabels: ['聚合数据（常用快递查询）', '阿里云', '快递100'],
    loaded: false,
    defaultQuizBank: [],
    quizBankRows: [],
    quizBankOpen: false,
    quizBankKeyword: '',
    quizBankSelection: [],
    quizBankSelectedCount: 0,
    quizEditorId: '',
    requiredItemsText: '',
    sceneReportInfosText: '[]',
    todayDate: formatBeijingDate(),
    newDateRule: { date: '', name: '', surcharge: '' },
    newTimeSlotRule: { startTime: '07:00', endTime: '09:00', name: '', surcharge: '' },
    settings: {
      staffDeposit: normalizeStaffDeposit(),
      staffSupplies: normalizeStaffSupplies(),
      staffZhima: normalizeStaffZhima(),
      enableTestAddressMode: false,
      enableManor3d: true,
      enablePetBreedAi: true,
      juheTelecomKeyConfigured: '',
      juheTelecomKeyInput: '',
      logistics: normalizeLogisticsConfig(),
      payment: normalizePaymentConfig(),
      settlement: normalizeSettlementConfig(),
      invitation: normalizeInvitationConfig(),
      subscription: normalizeSubscriptionConfig(),
      reliability: normalizeReliabilityConfig(),
      customerService: normalizeCustomerServiceConfig(),
      officialAccount: normalizeOfficialAccountConfig(),
      checkinShare: normalizeCheckinShareConfig(),
      generalShare: normalizeGeneralShareConfig(),
      noticeTicker: normalizeNoticeTicker(),
      maintenance: { petRanking: false, booking: false, invitation: false },
      homeHeroCarousel: normalizeCarouselConfig(),
      homePage: normalizeHomePageConfig(),
      petBeautyContest: normalizePetBeautyContestConfig(),
      maxPetsPerUser: 20,
      staffTraining: normalizeStaffTrainingConfig(),
      pricingSurcharges: normalizePricingSurcharges()
    },
    homeModuleOptions,
    settingSummary: buildSettingSummary({
      enableTestAddressMode: false,
      enableManor3d: true,
      enablePetBreedAi: true,
      logistics: normalizeLogisticsConfig(),
      payment: normalizePaymentConfig(),
      settlement: normalizeSettlementConfig(),
      subscription: normalizeSubscriptionConfig(),
      reliability: normalizeReliabilityConfig(),
      customerService: normalizeCustomerServiceConfig(),
      officialAccount: normalizeOfficialAccountConfig(),
      checkinShare: normalizeCheckinShareConfig(),
      generalShare: normalizeGeneralShareConfig(),
      noticeTicker: normalizeNoticeTicker(),
      maintenance: { petRanking: false, booking: false, invitation: false },
      homeHeroCarousel: normalizeCarouselConfig(),
      homePage: normalizeHomePageConfig(),
      petBeautyContest: normalizePetBeautyContestConfig(),
      maxPetsPerUser: 20,
      staffTraining: normalizeStaffTrainingConfig(),
      pricingSurcharges: normalizePricingSurcharges()
    }),
    showSettingModal: false,
    activeSettingPanel: '',
    subscriptionDeliveries: [],
    subscriptionDeliveriesExpanded: false,
    deliveryCursor: '',
    deliveryHasMore: false,
    deliveryLoading: false,
    deliveryStatusIndex: 0,
    deliveryStatusLabels: ['失败', '跳过', '待发送', '已发送'],
    deliveryStatuses: ['failed', 'skipped', 'queued', 'sent'],
    showCarouselEditor: false,
    editingIndex: -1,
    editingItem: createEmptyItem(),
    carouselLinkPresets: CAROUSEL_LINK_PRESETS,
    carouselLinkPresetLabels: CAROUSEL_LINK_PRESETS.map((p) => p.label),
    selectedLinkPresetIndex: 0,
    uploadingMedia: false,
    uploadingPoster: false,
    uploadingCheckinShareImage: false,
    uploadingInvitationShareImage: false,
    uploadingGeneralShareImage: false,
    uploadingOfficialAccountQrCode: false,
    uploadingTrainingVideo: false,
    uploadingTrainingPoster: false,
    uploadingPetBeautyPoster: false,
    disqualifyInputId: '',
    activeTransferTab: 'commission',
    transferSceneTexts: {
      commission: '',
      marketing: '',
      reimbursement: ''
    },
    saving: false
  },

  onShow() {
    if (!this.data.showSettingModal && !this.data.uploadingInvitationShareImage && !this.data.uploadingCheckinShareImage && !this.data.uploadingGeneralShareImage) this.load()
  },

  load() {
    callFunction('admin', 'getSystemSettings')
      .then((settings) => {
        const normalized = {
          ...settings,
          playground: settings.playground || { width: 2240, height: 2240 },
          staffDeposit: normalizeStaffDeposit(settings.staffDeposit),
          staffSupplies: normalizeStaffSupplies(settings.staffSupplies),
          staffZhima: normalizeStaffZhima(settings.staffZhima),
          staffZhima: normalizeStaffZhima(settings.staffZhima),
          enableTestAddressMode: settings.enableTestAddressMode === true,
          enableManor3d: settings.enableManor3d !== false,
          enablePetBreedAi: settings.enablePetBreedAi !== false,
          juheTelecomKeyConfigured: settings.juheTelecomKeyConfigured || '',
          juheTelecomKeyInput: '',
          logistics: normalizeLogisticsConfig(settings.logistics),
          payment: normalizePaymentConfig(settings.payment),
          settlement: normalizeSettlementConfig(settings.settlement),
          invitation: normalizeInvitationConfig(settings.invitation),
          subscription: normalizeSubscriptionConfig(settings.subscription),
          reliability: normalizeReliabilityConfig(settings.reliability),
          customerService: normalizeCustomerServiceConfig(settings.customerService),
          officialAccount: normalizeOfficialAccountConfig(settings.officialAccount, settings.customerService),
          checkinShare: normalizeCheckinShareConfig(settings.checkinShare),
          generalShare: normalizeGeneralShareConfig(settings.generalShare),
          noticeTicker: normalizeNoticeTicker(settings.noticeTicker),
          maintenance: settings.maintenance || { petRanking: false, booking: false, invitation: false },
          homeHeroCarousel: normalizeCarouselConfig(settings.homeHeroCarousel),
          homePage: normalizeHomePageConfig(settings.homePage),
          petBeautyContest: normalizePetBeautyContestConfig(settings.petBeautyContest),
          staffTraining: normalizeStaffTrainingConfig(settings.staffTraining),
          pricingSurcharges: normalizePricingSurcharges(settings.pricingSurcharges)
        }
        const scenes = normalized.staffSupplies.transfer.scenes || defaultTransferScenes(normalized.staffSupplies.transfer)
        const transferSceneTexts = {
          commission: JSON.stringify(scenes.commission?.sceneReportInfos || [], null, 2),
          marketing: JSON.stringify(scenes.marketing?.sceneReportInfos || [], null, 2),
          reimbursement: JSON.stringify(scenes.reimbursement?.sceneReportInfos || [], null, 2)
        }
        const activeTab = this.data.activeTransferTab || 'commission'
        this.setData({
          loaded: true,
          defaultQuizBank: settings.staffTrainingQuestionBank || this.data.defaultQuizBank,
          requiredItemsText: normalized.staffSupplies.requiredItems.join('\n'),
          transferSceneTexts,
          sceneReportInfosText: transferSceneTexts[activeTab] || transferSceneTexts.commission
        })
        setCachedSystemSettings(normalized)
        this.setData({ settings: normalized, settingSummary: buildSettingSummary(normalized) }, () => {
          this.resolveMediaUrls(normalized.homeHeroCarousel.items)
          this.resolveTrainingVideoUrls(normalized.staffTraining.videos)
          this.resolveCheckinShareImageUrl(normalized.checkinShare.imageUrl)
          this.resolveInvitationShareImageUrl(normalized.invitation.shareImageUrl)
          this.resolveGeneralShareImageUrl(normalized.generalShare.imageUrl)
          this.resolveOfficialAccountQrCodeUrl(normalized.officialAccount.qrCodeUrl)
          this.resolvePetBeautyPosterUrl(normalized.petBeautyContest.posterFileId)
        })
      })
      .catch(showError)
  },

  loadSubscriptionDeliveries(e) {
    if (this.data.deliveryLoading) return
    const append = !!(e && e.currentTarget && e.currentTarget.dataset.more)
    if (!this.data.adminSuper && !this.data.adminPermissions?.admin_listSubscriptionDeliveries) return Promise.resolve()
    this.setData({ deliveryLoading: true })
    return callFunction('admin', 'listSubscriptionDeliveries', { status: this.data.deliveryStatuses[this.data.deliveryStatusIndex], cursor: append ? this.data.deliveryCursor : '' })
      .then(result => this.setData({ subscriptionDeliveries: append ? [...this.data.subscriptionDeliveries, ...result.list] : result.list,
        deliveryCursor: result.cursor, deliveryHasMore: result.hasMore }))
      .catch(showError).finally(() => this.setData({ deliveryLoading: false }))
  },
  changeDeliveryStatus(e) {
    if (this.data.deliveryLoading) return
    this.setData({ deliveryStatusIndex: Number(e.detail.value), deliveryCursor: '', deliveryHasMore: false, subscriptionDeliveries: [], subscriptionDeliveriesExpanded: false })
    this.loadSubscriptionDeliveries()
  },
  toggleSubscriptionDeliveries() {
    this.setData({ subscriptionDeliveriesExpanded: !this.data.subscriptionDeliveriesExpanded })
  },
  retrySubscriptionDelivery(e) {
    const id = e.currentTarget.dataset.id
    wx.showModal({ title: '重新发送通知', content: '通知将重新进入发送队列，请先确认模板配置和用户订阅额度。', success: result => {
      if (!result.confirm) return
      callFunction('admin', 'retrySubscriptionDelivery', { id })
        .then(() => { wx.showToast({ title: '已加入队列', icon: 'success' }); this.loadSubscriptionDeliveries() }).catch(showError)
    } })
  },

  resolveMediaUrls(items = []) {
    const fileIds = []
    items.forEach((item) => {
      if (item.fileId) fileIds.push(item.fileId)
      if (item.posterFileId) fileIds.push(item.posterFileId)
    })
    const uniqueIds = Array.from(new Set(fileIds))
    if (!uniqueIds.length) return

    wx.cloud.getTempFileURL({
      fileList: uniqueIds,
      success: (res) => {
        const urlMap = {}
        ;(res.fileList || []).forEach((f) => {
          if (f.fileID && f.tempFileURL) urlMap[f.fileID] = f.tempFileURL
        })
        const updatedItems = items.map((item) => ({
          ...item,
          tempUrl: urlMap[item.fileId] || item.tempUrl || '',
          posterTempUrl: urlMap[item.posterFileId] || item.posterTempUrl || ''
        }))
        this.setData({ ['settings.homeHeroCarousel.items']: updatedItems })
      }
    })
  },

  resolveTrainingVideoUrls(videos = []) {
    const fileIds = []
    videos.forEach((item) => {
      if (item.fileId) fileIds.push(item.fileId)
      if (item.posterFileId) fileIds.push(item.posterFileId)
    })
    const uniqueIds = Array.from(new Set(fileIds))
    if (!uniqueIds.length) return

    wx.cloud.getTempFileURL({
      fileList: uniqueIds,
      success: (res) => {
        const urlMap = {}
        ;(res.fileList || []).forEach((f) => {
          if (f.fileID && f.tempFileURL) urlMap[f.fileID] = f.tempFileURL
        })
        const currentVideos = this.data.settings.staffTraining.videos || []
        const updatedVideos = currentVideos.map((item) => ({
          ...item,
          tempUrl: item.fileId ? (urlMap[item.fileId] || item.tempUrl || item.fileId) : '',
          posterTempUrl: item.posterFileId ? (urlMap[item.posterFileId] || item.posterTempUrl || item.posterFileId) : ''
        }))
        this.setData({ ['settings.staffTraining.videos']: updatedVideos })
      },
      fail: () => {
        const currentVideos = this.data.settings.staffTraining.videos || []
        this.setData({
          ['settings.staffTraining.videos']: currentVideos.map((item) => ({
            ...item,
            tempUrl: item.fileId ? (item.tempUrl || item.fileId) : '',
            posterTempUrl: item.posterFileId ? (item.posterTempUrl || item.posterFileId) : ''
          }))
        })
      }
    })
  },

  resolveCheckinShareImageUrl(imageUrl) {
    if (!imageUrl) {
      this.setData({ ['settings.checkinShare.imageTempUrl']: '' })
      return
    }
    if (/^https?:\/\//.test(imageUrl)) {
      this.setData({ ['settings.checkinShare.imageTempUrl']: imageUrl })
      return
    }
    wx.cloud.getTempFileURL({
      fileList: [imageUrl],
      success: (res) => {
        const file = res.fileList && res.fileList[0]
        this.setData({ ['settings.checkinShare.imageTempUrl']: (file && file.tempFileURL) || '' })
      }
    })
  },

  refreshSettingSummary() {
    this.setData({ settingSummary: buildSettingSummary(this.data.settings) })
  },

  openSettingModal(e) {
    const panel = e.currentTarget.dataset.panel
    if (!panel) return
    this.setData({ showSettingModal: true, activeSettingPanel: panel,
      ...(panel === 'subscription' ? { subscriptionDeliveriesExpanded: false } : {}) })
  },

  closeSettingModal() {
    this.setData({ showSettingModal: false, activeSettingPanel: '', showCarouselEditor: false })
    this.refreshSettingSummary()
  },

  noop() {},

  logisticsProviderChange(e) {
    if (!this.data.adminSuper) return
    const provider = ['juhe', 'aliyun', 'kuaidi100'][Number(e.detail.value)]
    if (provider) this.setData({ 'settings.logistics.provider': provider })
  },
  logisticsEnabledChange(e) {
    if (this.data.adminSuper) this.setData({ 'settings.logistics.enabled': e.detail.value === true })
  },
  logisticsInput(e) {
    if (!this.data.adminSuper) return
    const field = e.currentTarget.dataset.field
    if (['juheKeyInput', 'keyInput', 'appCodeInput', 'customer'].includes(field)) this.setData({ ['settings.logistics.' + field]: e.detail.value.trim() })
  },

  inputJuheKey(e) {
    const val = (e && e.detail && e.detail.value !== undefined) ? e.detail.value : (e || '')
    this.setData({ ['settings.juheTelecomKeyInput']: val })
  },

  pasteJuheKey() {
    wx.getClipboardData({
      success: (res) => {
        const text = String(res.data || '').trim()
        if (!text) {
          wx.showToast({ title: '剪贴板内容为空', icon: 'none' })
          return
        }
        this.setData({ ['settings.juheTelecomKeyInput']: text })
        wx.showToast({ title: '已粘贴 Key', icon: 'success' })
      },
      fail: () => {
        wx.showToast({ title: '未能读取剪贴板，请长按输入框粘贴', icon: 'none' })
      }
    })
  },

  clearJuheKeyInput() {
    this.setData({ ['settings.juheTelecomKeyInput']: '' })
  },

  setJuheKeyClearMode() {
    this.setData({ ['settings.juheTelecomKeyInput']: 'CLEAR' })
    wx.showToast({ title: '已设为清空，点击保存即可生效', icon: 'none' })
  },

  toggleTestAddressMode(e) {
    this.setData({ ['settings.enableTestAddressMode']: e.detail.value })
  },

  togglePetBreedAi(e) {
    this.setData({ ['settings.enablePetBreedAi']: e.detail.value })
  },

  toggleManor3d(e) {
    if (this.data.adminSuper === false) return
    this.setData({ ['settings.enableManor3d']: e.detail.value === true })
  },

  toggleCarouselEnabled(e) {
    this.setData({ ['settings.homeHeroCarousel.enabled']: e.detail.value })
  },

  addSupplyItem() {
    const items = [...(this.data.settings.staffSupplies.items || [])]
    items.push({
      id: `supply_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      name: '',
      description: '',
      purchaseUrl: '',
      enabled: true
    })
    this.setData({ 'settings.staffSupplies.items': items })
  },

  removeSupplyItem(e) {
    const index = Number(e.currentTarget.dataset.index)
    const items = [...(this.data.settings.staffSupplies.items || [])]
    if (items.length <= 1) {
      wx.showToast({ title: '至少保留一项必备用品', icon: 'none' })
      return
    }
    items.splice(index, 1)
    const requiredItems = items.filter((i) => i.enabled).map((i) => i.name).filter(Boolean)
    this.setData({
      'settings.staffSupplies.items': items,
      requiredItemsText: requiredItems.join('\n')
    })
  },

  inputSupplyItem(e) {
    const index = Number(e.currentTarget.dataset.index)
    const field = e.currentTarget.dataset.field
    const value = e.detail.value
    const items = [...(this.data.settings.staffSupplies.items || [])]
    if (!items[index]) return
    items[index] = { ...items[index], [field]: value }
    const requiredItems = items.filter((i) => i.enabled).map((i) => i.name).filter(Boolean)
    this.setData({
      'settings.staffSupplies.items': items,
      requiredItemsText: requiredItems.join('\n')
    })
  },

  toggleSupplyItem(e) {
    const index = Number(e.currentTarget.dataset.index)
    const items = [...(this.data.settings.staffSupplies.items || [])]
    if (!items[index]) return
    items[index] = { ...items[index], enabled: e.detail.value }
    const requiredItems = items.filter((i) => i.enabled).map((i) => i.name).filter(Boolean)
    this.setData({
      'settings.staffSupplies.items': items,
      requiredItemsText: requiredItems.join('\n')
    })
  },

  toggleCarouselAutoRotate(e) {
    this.setData({ ['settings.homeHeroCarousel.autoRotate']: e.detail.value })
  },

  inputIntervalSec(e) {
    const sec = Math.max(Number(e.detail.value || 5), 1)
    this.setData({
      ['settings.homeHeroCarousel.rotateIntervalSec']: sec,
      ['settings.homeHeroCarousel.rotateIntervalMs']: sec * 1000
    })
  },

  togglePaymentEnabled(e) {
    this.setData({ ['settings.payment.enabled']: e.detail.value })
  },

  paymentModeChange(e) {
    this.setData({ ['settings.payment.mode']: e.detail.value === 'wechat' ? 'wechat' : 'mock' })
  },

  toggleRefundEnabled(e) {
    this.setData({ ['settings.payment.refundEnabled']: e.detail.value })
  },

  toggleAllowMockInProduction(e) {
    this.setData({ ['settings.payment.allowMockInProduction']: e.detail.value })
  },

  paymentInput(e) {
    const field = e.currentTarget.dataset.field
    this.setData({ [`settings.payment.${field}`]: e.detail.value })
  },

  toggleStaffEarningsMode(e) {
    this.setData({ 'settings.settlement.staffEarningsMode': e.detail.value ? 'manual_redemption' : 'withdrawal' })
  },

  settlementInput(e) {
    const field = e.currentTarget.dataset.field
    const value = String(e.detail.value || '')
    if (field === 'settlementDelayDays' || field === 'staffAcceptedCancelMinutes' || field === 'staffDirectAcceptedCancelMinutes') {
      if (!/^\d*$/.test(value)) return
    } else if (!/^\d*(\.\d{0,2})?$/.test(value)) {
      return
    }
    this.setData({ [`settings.settlement.${field}`]: value })
  },

  reliabilityInput(e) {
    const field = e.currentTarget.dataset.field
    this.setData({ [`settings.reliability.${field}`]: Number(e.detail.value || 0) })
  },

  customerServiceInput(e) {
    const field = e.currentTarget.dataset.field
    this.setData({ [`settings.customerService.${field}`]: e.detail.value })
  },

  officialAccountInput(e) {
    const field = e.currentTarget.dataset.field
    const value = e.detail.value
    const updates = { [`settings.officialAccount.${field}`]: value }
    if (field === 'name') {
      updates['settings.customerService.officialAccountName'] = value
    }
    this.setData(updates)
  },

  toggleOfficialAccountEnabled(e) {
    this.setData({ 'settings.officialAccount.enabled': !!e.detail.value })
  },

  toggleOfficialAccountFollowBar(e) {
    this.setData({ 'settings.officialAccount.enableFollowBar': !!e.detail.value })
  },

  chooseOfficialAccountQrCodeImage() {
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      success: (res) => {
        const file = res.tempFiles && res.tempFiles[0]
        if (!file || !file.tempFilePath) return
        const filePath = file.tempFilePath
        const ext = filePath.includes('.') ? filePath.substring(filePath.lastIndexOf('.')) : '.jpg'
        const cloudPath = `official_account/qr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`

        this.setData({ uploadingOfficialAccountQrCode: true })
        wx.showLoading({ title: '上传二维码...' })
        wx.cloud.uploadFile({
          cloudPath,
          filePath,
          success: (upload) => {
            const fileId = upload.fileID
            wx.cloud.getTempFileURL({
              fileList: [fileId],
              success: (tempRes) => {
                wx.hideLoading()
                const tempFile = tempRes.fileList && tempRes.fileList[0]
                this.setData({
                  ['settings.officialAccount.qrCodeUrl']: fileId,
                  ['settings.officialAccount.qrCodeTempUrl']: (tempFile && tempFile.tempFileURL) || filePath,
                  uploadingOfficialAccountQrCode: false
                })
                wx.showToast({ title: '二维码上传成功' })
              },
              fail: () => {
                wx.hideLoading()
                this.setData({
                  ['settings.officialAccount.qrCodeUrl']: fileId,
                  ['settings.officialAccount.qrCodeTempUrl']: filePath,
                  uploadingOfficialAccountQrCode: false
                })
                wx.showToast({ title: '二维码上传成功' })
              }
            })
          },
          fail: (err) => {
            wx.hideLoading()
            this.setData({ uploadingOfficialAccountQrCode: false })
            showError(err)
          }
        })
      }
    })
  },

  removeOfficialAccountQrCode() {
    this.setData({
      'settings.officialAccount.qrCodeUrl': '',
      'settings.officialAccount.qrCodeTempUrl': ''
    })
  },

  previewOfficialAccountQrCode() {
    const url = this.data.settings.officialAccount.qrCodeTempUrl || this.data.settings.officialAccount.qrCodeUrl
    if (!url) return
    wx.previewImage({ current: url, urls: [url] })
  },

  resolveOfficialAccountQrCodeUrl(fileId) {
    if (!fileId || typeof fileId !== 'string' || !fileId.startsWith('cloud://')) return
    wx.cloud.getTempFileURL({
      fileList: [fileId],
      success: (res) => {
        const item = res.fileList && res.fileList[0]
        if (item && item.tempFileURL) {
          this.setData({ 'settings.officialAccount.qrCodeTempUrl': item.tempFileURL })
        }
      }
    })
  },

  resolveInvitationShareImageUrl(imageUrl) {
    if (!imageUrl) {
      this.setData({ ['settings.invitation.shareImageTempUrl']: '' })
      return
    }
    if (/^https?:\/\//.test(imageUrl)) {
      this.setData({ ['settings.invitation.shareImageTempUrl']: imageUrl })
      return
    }
    wx.cloud.getTempFileURL({
      fileList: [imageUrl],
      success: (res) => {
        const file = res.fileList && res.fileList[0]
        this.setData({ ['settings.invitation.shareImageTempUrl']: (file && file.tempFileURL) || '' })
      }
    })
  },

  resolveGeneralShareImageUrl(imageUrl) {
    if (!imageUrl) {
      this.setData({ 'settings.generalShare.imageTempUrl': '' })
      return
    }
    if (/^https?:\/\//.test(imageUrl)) {
      this.setData({ 'settings.generalShare.imageTempUrl': imageUrl })
      return
    }
    wx.cloud.getTempFileURL({
      fileList: [imageUrl],
      success: (res) => {
        const file = res.fileList && res.fileList[0]
        if (this.data.settings.generalShare.imageUrl === imageUrl) {
          this.setData({ 'settings.generalShare.imageTempUrl': (file && file.tempFileURL) || '' })
        }
      }
    })
  },

  chooseGeneralShareImage() { this.uploadShareCover('generalShare') },

  removeGeneralShareImage() {
    this.setData({ 'settings.generalShare.imageUrl': '', 'settings.generalShare.imageTempUrl': '' })
  },

  previewGeneralShareImage() {
    const url = this.data.settings.generalShare.imageTempUrl
    if (url) wx.previewImage({ current: url, urls: [url] })
  },

  chooseInvitationShareImage() { this.uploadShareCover('invitation') },

  removeInvitationShareImage() {
    this.setData({
      ['settings.invitation.shareImageUrl']: '',
      ['settings.invitation.shareImageTempUrl']: ''
    })
  },

  previewInvitationShareImage() {
    const url = this.data.settings.invitation.shareImageTempUrl || this.data.settings.invitation.shareImageUrl
    if (!url) return
    wx.previewImage({ current: url, urls: [url] })
  },

  checkinShareInput(e) {
    const field = e.currentTarget.dataset.field
    this.setData({ [`settings.checkinShare.${field}`]: e.detail.value })
  },

  chooseCheckinShareImage() { this.uploadShareCover('checkinShare') },

  toggleNoticeTicker(e) { this.setData({ 'settings.noticeTicker.enabled': e.detail.value }) },
  addNoticeTickerItem() {
    const items = this.data.settings.noticeTicker.items
    if (items.length >= 10) return showError(new Error('最多发布10条消息'))
    this.setData({ 'settings.noticeTicker.items': [...items, ''] })
  },
  noticeTickerInput(e) {
    const index = Number(e.currentTarget.dataset.index)
    this.setData({ [`settings.noticeTicker.items[${index}]`]: e.detail.value })
  },
  removeNoticeTickerItem(e) {
    const index = Number(e.currentTarget.dataset.index)
    this.setData({ 'settings.noticeTicker.items': this.data.settings.noticeTicker.items.filter((_, i) => i !== index) })
  },

  uploadShareCover(section) {
    const coverFields = {
      invitation: { loadingKey: 'uploadingInvitationShareImage', cloudPath: 'invitation_share', urlKey: 'shareImageUrl', tempKey: 'shareImageTempUrl' },
      checkinShare: { loadingKey: 'uploadingCheckinShareImage', cloudPath: 'checkin_share', urlKey: 'imageUrl', tempKey: 'imageTempUrl' },
      generalShare: { loadingKey: 'uploadingGeneralShareImage', cloudPath: 'general_share', urlKey: 'imageUrl', tempKey: 'imageTempUrl' }
    }
    const fields = coverFields[section]
    if (!fields) return
    const { loadingKey, cloudPath: pathPrefix, urlKey, tempKey } = fields
    if (this.data[loadingKey]) return
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      success: async (res) => {
        const file = res.tempFiles && res.tempFiles[0]
        const filePath = file && (file.tempFilePath || file.path)
        if (!filePath) return showError(new Error('请选择有效图片'))
        const cloudPath = `${pathPrefix}/${Date.now()}_${Math.random().toString(36).slice(2, 8)}.jpg`
        this.setData({ [loadingKey]: true })
        wx.showLoading({ title: '上传封面...' })
        try {
          const upload = await uploadImage({ cloudPath, filePath, config: { env: getCloudEnv() } })
          if (!upload || !upload.fileID) throw new Error('封面上传失败，请重试')
          this.setData({ [`settings.${section}.${urlKey}`]: upload.fileID, [`settings.${section}.${tempKey}`]: filePath })
          wx.showToast({ title: '封面上传成功，请保存设置', icon: 'none' })
          wx.cloud.getTempFileURL({ fileList: [upload.fileID], config: { env: getCloudEnv() }, success: (result) => {
            const temp = result.fileList && result.fileList[0]
            if (temp && temp.tempFileURL && this.data.settings[section][urlKey] === upload.fileID) {
              this.setData({ [`settings.${section}.${tempKey}`]: temp.tempFileURL })
            }
          } })
        } catch (error) { showError(error) }
        finally { wx.hideLoading(); this.setData({ [loadingKey]: false }) }
      },
      fail: (err) => {
        const errMsg = (err && err.errMsg) || ''
        if (errMsg.includes('cancel')) return
        showError(err)
      }
    })
  },

  toggleOfflineQueue(e) {
    this.setData({ ['settings.reliability.enableOfflineQueue']: e.detail.value })
  },

  toggleSubscriptionEnabled(e) {
    this.setData({ ['settings.subscription.enabled']: e.detail.value })
  },

  subscriptionTemplateInput(e) {
    const field = e.currentTarget.dataset.field
    this.setData({ [`settings.subscription.templates.${field}`]: e.detail.value })
  },

  homePageInput(e) {
    const field = e.currentTarget.dataset.field
    this.setData({ [`settings.homePage.${field}`]: e.detail.value })
  },

  toggleHomeModule(e) {
    const key = e.currentTarget.dataset.key
    this.setData({ [`settings.homePage.modules.${key}`]: e.detail.value })
  },

  togglePetBeautyContest(e) {
    if (!this.data.adminSuper) return
    this.setData({ 'settings.petBeautyContest.enabled': e.detail.value === true })
  },
  toggleFrontendDisqualify(e) {
    if (!this.data.adminSuper) return
    this.setData({ 'settings.petBeautyContest.enableFrontendDisqualify': e.detail.value === true })
  },
  toggleMaintenance(e) {
    if (!this.data.adminSuper) return
    const key = e.currentTarget.dataset.key
    if (!['petRanking', 'booking', 'invitation'].includes(key)) return
    this.setData({ [`settings.maintenance.${key}`]: e.detail.value === true })
  },

  petBeautyContestInput(e) {
    const field = e.currentTarget.dataset.field
    if (!field) return
    this.setData({ [`settings.petBeautyContest.${field}`]: e.detail.value })
  },

  choosePetBeautyPoster() {
    if (typeof wx === 'undefined' || typeof wx.chooseMedia !== 'function') return
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      success: (res) => {
        const file = res.tempFiles && res.tempFiles[0]
        if (!file || !file.tempFilePath) return
        const filePath = file.tempFilePath
        const ext = filePath.includes('.') ? filePath.substring(filePath.lastIndexOf('.')) : '.jpg'
        const cloudPath = `pet_beauty/posters/${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`

        this.setData({ uploadingPetBeautyPoster: true })
        wx.showLoading({ title: '上传海报...' })
        wx.cloud.uploadFile({
          cloudPath,
          filePath,
          success: (upload) => {
            const fileId = upload.fileID
            wx.cloud.getTempFileURL({
              fileList: [fileId],
              success: (tempRes) => {
                wx.hideLoading()
                const tempFile = tempRes.fileList && tempRes.fileList[0]
                this.setData({
                  ['settings.petBeautyContest.posterFileId']: fileId,
                  ['settings.petBeautyContest.posterUrl']: fileId,
                  ['settings.petBeautyContest.posterTempUrl']: (tempFile && tempFile.tempFileURL) || filePath,
                  uploadingPetBeautyPoster: false
                })
                wx.showToast({ title: '海报上传成功' })
              },
              fail: () => {
                wx.hideLoading()
                this.setData({
                  ['settings.petBeautyContest.posterFileId']: fileId,
                  ['settings.petBeautyContest.posterUrl']: fileId,
                  ['settings.petBeautyContest.posterTempUrl']: filePath,
                  uploadingPetBeautyPoster: false
                })
                wx.showToast({ title: '海报上传成功' })
              }
            })
          },
          fail: (err) => {
            wx.hideLoading()
            this.setData({ uploadingPetBeautyPoster: false })
            showError(err)
          }
        })
      }
    })
  },

  removePetBeautyPoster() {
    this.setData({
      ['settings.petBeautyContest.posterFileId']: '',
      ['settings.petBeautyContest.posterUrl']: '',
      ['settings.petBeautyContest.posterTempUrl']: ''
    })
    wx.showToast({ title: '已恢复默认海报', icon: 'none' })
  },

  previewPetBeautyPoster() {
    const url = this.data.settings?.petBeautyContest?.posterTempUrl || this.data.settings?.petBeautyContest?.posterUrl
    if (url && typeof wx !== 'undefined' && typeof wx.previewImage === 'function') {
      wx.previewImage({ current: url, urls: [url] })
    }
  },

  resolvePetBeautyPosterUrl(fileId) {
    if (!fileId || typeof fileId !== 'string' || !fileId.startsWith('cloud://')) return
    if (typeof wx === 'undefined' || !wx.cloud || typeof wx.cloud.getTempFileURL !== 'function') return
    wx.cloud.getTempFileURL({
      fileList: [fileId],
      success: (res) => {
        const item = res.fileList && res.fileList[0]
        if (item && item.tempFileURL) {
          this.setData({ ['settings.petBeautyContest.posterTempUrl']: item.tempFileURL })
        }
      }
    })
  },

  maxPetsPerUserInput(e) {
    const val = Math.max(1, Math.min(100, parseInt(e.detail.value, 10) || 1))
    this.setData({
      'settings.maxPetsPerUser': val,
      'settingSummary.petProfileLimit': `每位用户上限 ${val} 只`
    })
  },

  inputDisqualifyId(e) {
    this.setData({ disqualifyInputId: e.detail.value })
  },

  submitDisqualifyPet() {
    const inputId = (this.data.disqualifyInputId || '').trim()
    if (!inputId) {
      wx.showToast({ title: '请输入宠物专属ID或宠物ID', icon: 'none' })
      return
    }
    wx.showModal({
      title: '取消参赛资格确认',
      content: `确定取消宠物【${inputId}】的参赛资格并从大赛榜单下架吗？`,
      confirmColor: '#e54d42',
      confirmText: '确认下架',
      success: (res) => {
        if (res.confirm) {
          wx.showLoading({ title: '正在下架...' })
          callFunction('petBeauty', 'disqualifyPetBeautyCandidate', {
            petId: inputId,
            reason: '管理员后台治理违规/AI网图宠物下架'
          }).then((result) => {
            wx.hideLoading()
            wx.showModal({
              title: '下架成功',
              content: `已成功取消【${result.name || inputId}】的参赛资格，该宠物已从最美宠物大赛榜单中移除。`,
              showCancel: false
            })
            this.setData({ disqualifyInputId: '' })
          }).catch((err) => {
            wx.hideLoading()
            showError(err)
          })
        }
      }
    })
  },

  toggleQuizEditor(e) {
    const id = e.currentTarget.dataset.id
    this.setData({ quizEditorId: this.data.quizEditorId === id ? '' : id })
  },

  updateQuizBankRows() {
    const keyword = this.data.quizBankKeyword.trim().toLowerCase()
    const selected = new Set(this.data.quizBankSelection)
    const existing = new Set((this.data.settings.staffTraining.quiz || []).map(q => q.id))
    this.setData({ quizBankRows: this.data.defaultQuizBank
      .filter(q => !keyword || `${q.question} ${q.category || '基础规范'}`.toLowerCase().includes(keyword))
      .map(q => ({ ...q, checked: selected.has(q.id), included: existing.has(q.id) })),
      quizBankSelectedCount: selected.size })
  },

  openQuizBank() {
    if (!this.data.defaultQuizBank.length) return wx.showToast({ title: '题库未加载，请重新加载设置', icon: 'none' })
    this.setData({ quizBankOpen: !this.data.quizBankOpen, quizBankKeyword: '', quizBankSelection: [] })
    this.updateQuizBankRows()
  },

  quizBankSearch(e) {
    this.setData({ quizBankKeyword: e.detail.value })
    this.updateQuizBankRows()
  },

  toggleQuizBankQuestion(e) {
    const id = e.currentTarget.dataset.id
    if (!this.data.defaultQuizBank.some(q => q.id === id) || (this.data.settings.staffTraining.quiz || []).some(q => q.id === id)) return
    const selected = new Set(this.data.quizBankSelection)
    if (selected.has(id)) selected.delete(id)
    else selected.add(id)
    this.setData({ quizBankSelection: [...selected] })
    this.updateQuizBankRows()
  },

  selectAllQuizBank() {
    const selected = new Set(this.data.quizBankSelection)
    this.data.quizBankRows.forEach(q => { if (!q.included) selected.add(q.id) })
    this.setData({ quizBankSelection: [...selected] })
    this.updateQuizBankRows()
  },

  addSelectedDefaultQuestions() {
    const quiz = this.data.settings.staffTraining.quiz || []
    const ids = new Set(quiz.map(q => q.id))
    const selected = new Set(this.data.quizBankSelection)
    const additions = this.data.defaultQuizBank.filter(q => selected.has(q.id) && !ids.has(q.id))
    if (!additions.length) return wx.showToast({ title: '请选择尚未加入的题目', icon: 'none' })
    this.setData({ ['settings.staffTraining.quiz']: [...quiz, ...JSON.parse(JSON.stringify(additions))],
      ['settings.staffTraining.quizBankVersion']: 2, quizBankOpen: false, quizBankSelection: [], quizBankSelectedCount: 0 })
    wx.showToast({ title: `已加入${additions.length}道，保存后生效`, icon: 'none' })
  },

  useAllDefaultQuestions() {
    if (!this.data.defaultQuizBank.length) return
    wx.showModal({ title: '使用全部默认题目',
      content: `将用${this.data.defaultQuizBank.length}道默认单选题替换当前试卷，未保存的自定义题目会被移除。确认后仍需保存设置。`,
      success: result => {
        if (!result.confirm) return
        this.setData({ ['settings.staffTraining.quiz']: JSON.parse(JSON.stringify(this.data.defaultQuizBank)),
          ['settings.staffTraining.quizBankVersion']: 2, quizEditorId: '', quizBankOpen: false,
          quizBankSelection: [], quizBankSelectedCount: 0 })
      }
    })
  },

  trainingPassScoreInput(e) {
    const passScore = Math.min(Math.max(Math.round(Number(e.detail.value || 80)), 1), 100)
    this.setData({ ['settings.staffTraining.passScore']: passScore })
  },

  trainingVideoPassPercentInput(e) {
    this.setData({ ['settings.staffTraining.videoPassPercent']: e.detail.value })
  },

  trainingAuditGuideInput(e) {
    const field = e.currentTarget.dataset.field
    const value = e.detail.value
    this.setData({ [`settings.staffTraining.videoAuditGuide.${field}`]: value })
  },

  addQuizQuestion() {
    const quiz = [...(this.data.settings.staffTraining.quiz || [])]
    const question = createEmptyQuizQuestion()
    quiz.push(question)
    this.setData({ ['settings.staffTraining.quiz']: quiz, quizEditorId: question.id })
  },

  deleteQuizQuestion(e) {
    const index = Number(e.currentTarget.dataset.index)
    const quiz = [...(this.data.settings.staffTraining.quiz || [])]
    if (quiz.length <= 1) {
      wx.showToast({ title: '至少保留 1 道题', icon: 'none' })
      return
    }
    quiz.splice(index, 1)
    this.setData({ ['settings.staffTraining.quiz']: quiz })
  },

  quizQuestionInput(e) {
    const index = Number(e.currentTarget.dataset.index)
    this.setData({ [`settings.staffTraining.quiz[${index}].question`]: e.detail.value })
  },

  quizOptionInput(e) {
    const questionIndex = Number(e.currentTarget.dataset.questionIndex)
    const optionIndex = Number(e.currentTarget.dataset.optionIndex)
    this.setData({ [`settings.staffTraining.quiz[${questionIndex}].options[${optionIndex}].label`]: e.detail.value })
  },

  quizAnswerChange(e) {
    const index = Number(e.currentTarget.dataset.index)
    this.setData({ [`settings.staffTraining.quiz[${index}].answer`]: e.detail.value })
  },

  addQuizOption(e) {
    const index = Number(e.currentTarget.dataset.index)
    const quiz = [...(this.data.settings.staffTraining.quiz || [])]
    const question = quiz[index]
    if (!question) return
    const options = [...(question.options || [])]
    if (options.length >= quizOptionValues.length) {
      wx.showToast({ title: '最多 6 个选项', icon: 'none' })
      return
    }
    options.push({ value: quizOptionValues[options.length], label: '' })
    quiz[index] = { ...question, options }
    this.setData({ ['settings.staffTraining.quiz']: quiz })
  },

  deleteQuizOption(e) {
    const questionIndex = Number(e.currentTarget.dataset.questionIndex)
    const optionIndex = Number(e.currentTarget.dataset.optionIndex)
    const quiz = [...(this.data.settings.staffTraining.quiz || [])]
    const question = quiz[questionIndex]
    if (!question) return
    const options = [...(question.options || [])]
    if (options.length <= 2) {
      wx.showToast({ title: '至少保留 2 个选项', icon: 'none' })
      return
    }
    const correctIndex = options.findIndex(option => option.value === question.answer)
    options.splice(optionIndex, 1)
    const normalizedOptions = options.map((option, index) => ({ ...option, value: quizOptionValues[index] }))
    const answer = correctIndex === optionIndex ? normalizedOptions[0].value
      : quizOptionValues[correctIndex > optionIndex ? correctIndex - 1 : correctIndex] || normalizedOptions[0].value
    quiz[questionIndex] = { ...question, options: normalizedOptions, answer }
    this.setData({ ['settings.staffTraining.quiz']: quiz })
  },

  addTrainingVideo() {
    const videos = [...(this.data.settings.staffTraining.videos || [])]
    videos.push(createEmptyTrainingVideo(videos.length))
    this.setData({ ['settings.staffTraining.videos']: videos })
  },

  deleteTrainingVideo(e) {
    const index = Number(e.currentTarget.dataset.index)
    const videos = [...(this.data.settings.staffTraining.videos || [])]
    videos.splice(index, 1)
    this.setData({ ['settings.staffTraining.videos']: videos })
  },

  trainingVideoInput(e) {
    const index = Number(e.currentTarget.dataset.index)
    const field = e.currentTarget.dataset.field
    let value = e.detail.value
    if (field === 'sort') value = Number(value) || 0
    this.setData({ [`settings.staffTraining.videos[${index}].${field}`]: value })
  },

  toggleTrainingVideoEnabled(e) {
    const index = Number(e.currentTarget.dataset.index)
    this.setData({ [`settings.staffTraining.videos[${index}].enabled`]: e.detail.value })
  },

  chooseTrainingVideoFile(e) {
    if (this.data.uploadingTrainingVideo || this.data.uploadingTrainingPoster) return
    const index = Number(e.currentTarget.dataset.index)
    const videoKey = this.data.settings.staffTraining.videos[index]?.key
    if (!videoKey) return
    wx.chooseMedia({
      count: 1,
      mediaType: ['video'],
      maxDuration: 600,
      sourceType: ['album', 'camera'],
      success: async (res) => {
        if (!this.data.settings.staffTraining.videos.some(video => video.key === videoKey)) return
        const file = res.tempFiles && res.tempFiles[0]
        if (!file || !file.tempFilePath) return
        if (file.size && file.size > 200 * 1024 * 1024) {
          wx.showModal({ title: '视频过大', content: `当前压缩后大小约 ${formatFileSize(file.size)}，培训视频不能超过 200MB，请继续压缩后再上传。`, showCancel: false })
          return
        }
        const filePath = file.tempFilePath
        this.setData({ uploadingTrainingVideo: true })
        wx.showLoading({ title: '上传视频...' })
        const metadata = await new Promise((resolve) => {
          if (!wx.getVideoInfo) return resolve(file)
          try { wx.getVideoInfo({ src: filePath, success: resolve, fail: () => resolve(file) }) } catch (_) { resolve(file) }
        })
        const durationSeconds = Number.isFinite(Number(metadata.duration)) && Number(metadata.duration) > 0 ? Number(metadata.duration) : 0
        const ext = filePath.includes('.') ? filePath.substring(filePath.lastIndexOf('.')) : '.mp4'
        const cloudPath = `staff_training/videos/${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`
        wx.cloud.uploadFile({
          cloudPath,
          filePath,
          success: (upload) => {
            const fileId = upload.fileID
            wx.cloud.getTempFileURL({
              fileList: [fileId],
              complete: (tempRes) => {
                wx.hideLoading()
                const fileInfo = tempRes && tempRes.fileList && tempRes.fileList[0]
                const url = (fileInfo && fileInfo.tempFileURL) || filePath
                const currentIndex = this.data.settings.staffTraining.videos.findIndex(video => video.key === videoKey)
                if (currentIndex < 0) {
                  this.setData({ uploadingTrainingVideo: false })
                  return
                }
                const current = this.data.settings.staffTraining.videos[currentIndex]
                this.setData({
                  [`settings.staffTraining.videos[${currentIndex}]`]: { ...current, fileId, tempUrl: url, durationSeconds, durationFileId: fileId },
                  uploadingTrainingVideo: false
                })
                wx.showToast({ title: '视频上传成功' })
              }
            })
          },
          fail: (err) => {
            wx.hideLoading()
            this.setData({ uploadingTrainingVideo: false })
            wx.showModal({ title: '上传失败', content: getUploadErrorMessage(err, '培训视频', '200MB'), showCancel: false })
          }
        })
      },
      fail: (err) => {
        const errMsg = (err && err.errMsg) || ''
        if (errMsg.includes('cancel')) return
        wx.showModal({ title: '选择失败', content: getUploadErrorMessage(err, '培训视频', '200MB'), showCancel: false })
      }
    })
  },

  chooseTrainingPosterFile(e) {
    if (this.data.uploadingTrainingVideo || this.data.uploadingTrainingPoster) return
    const index = Number(e.currentTarget.dataset.index)
    const videoKey = this.data.settings.staffTraining.videos[index]?.key
    if (!videoKey) return
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      success: (res) => {
        const file = res.tempFiles && res.tempFiles[0]
        if (!file || !file.tempFilePath) return
        if (file.size && file.size > 10 * 1024 * 1024) {
          wx.showModal({ title: '封面过大', content: `当前压缩后大小约 ${formatFileSize(file.size)}，封面图片不能超过 10MB，请继续压缩后再上传。`, showCancel: false })
          return
        }
        const filePath = file.tempFilePath
        const ext = filePath.includes('.') ? filePath.substring(filePath.lastIndexOf('.')) : '.jpg'
        const cloudPath = `staff_training/posters/${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`
        this.setData({ uploadingTrainingPoster: true })
        wx.showLoading({ title: '上传封面...' })
        wx.cloud.uploadFile({
          cloudPath,
          filePath,
          success: (upload) => {
            const fileId = upload.fileID
            wx.cloud.getTempFileURL({
              fileList: [fileId],
              complete: (tempRes) => {
                wx.hideLoading()
                const fileInfo = tempRes && tempRes.fileList && tempRes.fileList[0]
                const url = (fileInfo && fileInfo.tempFileURL) || filePath
                const currentIndex = this.data.settings.staffTraining.videos.findIndex(video => video.key === videoKey)
                if (currentIndex < 0) {
                  this.setData({ uploadingTrainingPoster: false })
                  return
                }
                const current = this.data.settings.staffTraining.videos[currentIndex]
                this.setData({
                  [`settings.staffTraining.videos[${currentIndex}]`]: { ...current, posterFileId: fileId, posterTempUrl: url },
                  uploadingTrainingPoster: false
                })
                wx.showToast({ title: '封面上传成功' })
              }
            })
          },
          fail: (err) => {
            wx.hideLoading()
            this.setData({ uploadingTrainingPoster: false })
            wx.showModal({ title: '上传失败', content: getUploadErrorMessage(err, '视频封面', '10MB'), showCancel: false })
          }
        })
      },
      fail: (err) => {
        const errMsg = (err && err.errMsg) || ''
        if (errMsg.includes('cancel')) return
        wx.showModal({ title: '选择失败', content: getUploadErrorMessage(err, '视频封面', '10MB'), showCancel: false })
      }
    })
  },

  startAddItem() {
    const items = this.data.settings.homeHeroCarousel.items || []
    if (items.length >= 5) {
      wx.showToast({ title: '最多支持添加 5 个轮播素材', icon: 'none' })
      return
    }
    const nextSort = (items.length + 1) * 10
    const newItem = createEmptyItem()
    newItem.sort = nextSort
    this.setData({
      editingIndex: -1,
      editingItem: newItem,
      selectedLinkPresetIndex: 0,
      showCarouselEditor: true
    })
  },

  startEditItem(e) {
    const index = Number(e.currentTarget.dataset.index)
    const items = this.data.settings.homeHeroCarousel.items || []
    const item = items[index]
    if (item) {
      const presetIdx = getLinkPresetIndex(item.linkUrl, item.linkType)
      this.setData({
        editingIndex: index,
        editingItem: {
          ...item,
          linkType: item.linkType || (item.linkUrl ? 'custom' : 'none'),
          linkUrl: item.linkUrl || '',
          linkTitle: item.linkTitle || ''
        },
        selectedLinkPresetIndex: presetIdx,
        showCarouselEditor: true
      })
    }
  },

  cancelEditItem() {
    this.setData({
      editingIndex: -1,
      editingItem: createEmptyItem(),
      selectedLinkPresetIndex: 0,
      showCarouselEditor: false
    })
  },

  onLinkPresetChange(e) {
    const index = Number(e.detail.value) || 0
    const preset = CAROUSEL_LINK_PRESETS[index] || CAROUSEL_LINK_PRESETS[0]
    const currentItem = this.data.editingItem || {}
    const updates = {
      selectedLinkPresetIndex: index,
      ['editingItem.linkType']: preset.value
    }
    if (preset.value === 'none') {
      updates['editingItem.linkUrl'] = ''
      updates['editingItem.linkTitle'] = ''
    } else if (preset.value !== 'custom') {
      updates['editingItem.linkUrl'] = preset.url
      if (!currentItem.linkTitle || CAROUSEL_LINK_PRESETS.some((p) => p.title === currentItem.linkTitle)) {
        updates['editingItem.linkTitle'] = preset.title
      }
    } else {
      if (!currentItem.linkTitle) {
        updates['editingItem.linkTitle'] = '查看详情'
      }
    }
    this.setData(updates)
  },

  editingLinkUrlInput(e) {
    const value = e.detail.value
    const presetIdx = getLinkPresetIndex(value, this.data.editingItem.linkType)
    this.setData({
      ['editingItem.linkUrl']: value,
      selectedLinkPresetIndex: presetIdx
    })
  },

  typeChange(e) {
    const type = e.detail.value === 'video' ? 'video' : 'image'
    this.setData({
      ['editingItem.type']: type,
      ['editingItem.fileId']: '',
      ['editingItem.tempUrl']: ''
    })
  },

  editingInput(e) {
    const field = e.currentTarget.dataset.field
    let value = e.detail.value
    if (field === 'sort') value = Number(value) || 0
    this.setData({ [`editingItem.${field}`]: value })
  },

  toggleEditingEnabled(e) {
    this.setData({ ['editingItem.enabled']: e.detail.value })
  },

  chooseMediaFile() {
    wx.chooseMedia({
      count: 1,
      mediaType: ['image', 'video'],
      maxDuration: 60,
      sourceType: ['album', 'camera'],
      success: (res) => {
        const file = res.tempFiles && res.tempFiles[0]
        if (!file || !file.tempFilePath) return

        // 自动识别文件类型
        const isVideo = file.fileType === 'video' || file.tempFilePath.endsWith('.mp4') || file.tempFilePath.endsWith('.mov')
        const detectedType = isVideo ? 'video' : 'image'

        // 50MB 大小检查
        if (file.size && file.size > 50 * 1024 * 1024) {
          wx.showToast({ title: '文件大小不能超过 50MB', icon: 'none' })
          return
        }

        const filePath = file.tempFilePath
        const ext = isVideo ? '.mp4' : (filePath.includes('.') ? filePath.substring(filePath.lastIndexOf('.')) : '.jpg')
        const cloudPath = `hero_banners/${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`

        this.setData({
          uploadingMedia: true,
          ['editingItem.type']: detectedType
        })
        wx.showLoading({ title: '上传中...' })

        wx.cloud.uploadFile({
          cloudPath,
          filePath,
          success: (upload) => {
            const fileId = upload.fileID
            wx.cloud.getTempFileURL({
              fileList: [fileId],
              success: (tempRes) => {
                wx.hideLoading()
                const url = tempRes.fileList && tempRes.fileList[0] ? tempRes.fileList[0].tempFileURL : file.tempFilePath
                this.setData({
                  ['editingItem.fileId']: fileId,
                  ['editingItem.tempUrl']: url,
                  uploadingMedia: false
                })
                wx.showToast({ title: '素材上传成功' })
              },
              fail: () => {
                wx.hideLoading()
                this.setData({
                  ['editingItem.fileId']: fileId,
                  ['editingItem.tempUrl']: file.tempFilePath,
                  uploadingMedia: false
                })
                wx.showToast({ title: '素材上传成功' })
              }
            })
          },
          fail: (err) => {
            wx.hideLoading()
            this.setData({ uploadingMedia: false })
            showError(err)
          }
        })
      },
      fail: (err) => {
        const errMsg = (err && err.errMsg) || ''
        if (errMsg.includes('cancel')) return
        showError(err)
      }
    })
  },

  choosePosterFile() {
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      success: (res) => {
        const file = res.tempFiles && res.tempFiles[0]
        if (!file || !file.tempFilePath) return
        const filePath = file.tempFilePath
        const ext = filePath.includes('.') ? filePath.substring(filePath.lastIndexOf('.')) : '.jpg'
        const cloudPath = `hero_banners/poster_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`

        this.setData({ uploadingPoster: true })
        wx.showLoading({ title: '上传封面...' })
        wx.cloud.uploadFile({
          cloudPath,
          filePath,
          success: (upload) => {
            const fileId = upload.fileID
            wx.cloud.getTempFileURL({
              fileList: [fileId],
              success: (tempRes) => {
                wx.hideLoading()
                const url = tempRes.fileList && tempRes.fileList[0] ? tempRes.fileList[0].tempFileURL : ''
                this.setData({
                  ['editingItem.posterFileId']: fileId,
                  ['editingItem.posterTempUrl']: url,
                  uploadingPoster: false
                })
                wx.showToast({ title: '封面上传成功' })
              },
              fail: () => {
                wx.hideLoading()
                this.setData({ ['editingItem.posterFileId']: fileId, uploadingPoster: false })
                wx.showToast({ title: '封面上传成功' })
              }
            })
          },
          fail: (err) => {
            wx.hideLoading()
            this.setData({ uploadingPoster: false })
            showError(err)
          }
        })
      }
    })
  },

  saveEditingItem() {
    const item = { ...this.data.editingItem }
    if (!item.fileId) {
      wx.showToast({ title: '请先上传图片或视频', icon: 'none' })
      return
    }
    if (item.type === 'video' && !item.posterFileId) {
      wx.showToast({ title: '视频素材请传一张封面图', icon: 'none' })
      return
    }

    if (item.linkType && item.linkType !== 'none') {
      let cleanUrl = String(item.linkUrl || '').trim()
      if (cleanUrl && !cleanUrl.startsWith('/') && !cleanUrl.startsWith('http')) {
        cleanUrl = `/${cleanUrl}`
      }
      item.linkUrl = cleanUrl
    } else {
      item.linkType = 'none'
      item.linkUrl = ''
      item.linkTitle = ''
    }

    const items = [...(this.data.settings.homeHeroCarousel.items || [])]
    if (this.data.editingIndex >= 0) {
      items[this.data.editingIndex] = item
    } else {
      items.push(item)
    }
    items.sort((a, b) => a.sort - b.sort)

    this.setData({
      ['settings.homeHeroCarousel.items']: items,
      editingIndex: -1,
      editingItem: createEmptyItem(),
      selectedLinkPresetIndex: 0,
      showCarouselEditor: false
    })
    wx.showToast({ title: '素材已暂存，请点击底部“保存设置”' })
  },

  deleteItem(e) {
    const index = Number(e.currentTarget.dataset.index)
    const items = [...(this.data.settings.homeHeroCarousel.items || [])]
    items.splice(index, 1)
    this.setData({
      ['settings.homeHeroCarousel.items']: items,
      editingIndex: -1,
      editingItem: createEmptyItem(),
      showCarouselEditor: false
    })
  },

  toggleItemEnabled(e) {
    const index = Number(e.currentTarget.dataset.index)
    const key = `settings.homeHeroCarousel.items[${index}].enabled`
    this.setData({ [key]: e.detail.value })
  },

  staffPolicyInput(e) {
    this.setData({ [`settings.${e.currentTarget.dataset.field}`]: e.detail.value })
  },

  reimbursementModesChange(e) {
    const modes = e.detail.value || []
    const orderSelected = modes.includes('order_count')
    const inviteSelected = modes.includes('invite_count')
    this.setData({
      'settings.staffSupplies.reimbursementMode': orderSelected && inviteSelected ? 'either' : orderSelected ? 'order_count' : inviteSelected ? 'invite_count' : ''
    })
  },

  staffDepositToggle(e) {
    if (e.detail.value && !validAmount(this.data.settings.staffDeposit.amount)) {
      this.setData({ 'settings.staffDeposit.enabled': false })
      return showError(new Error('先设置大于 0、最多两位小数的有效保证金金额，再启用'))
    }
    this.setData({ 'settings.staffDeposit.enabled': e.detail.value })
  },

  switchTransferTab(e) {
    const tab = e.currentTarget.dataset.tab
    if (!tab || tab === this.data.activeTransferTab) return
    const prev = this.data.activeTransferTab || 'commission'
    const updatedTexts = {
      ...this.data.transferSceneTexts,
      [prev]: this.data.sceneReportInfosText
    }
    this.setData({
      activeTransferTab: tab,
      transferSceneTexts: updatedTexts,
      sceneReportInfosText: updatedTexts[tab] || ''
    })
  },

  transferSceneFieldInput(e) {
    const tab = e.currentTarget.dataset.tab || this.data.activeTransferTab || 'commission'
    const field = e.currentTarget.dataset.field
    const value = e.detail.value
    this.setData({
      [`settings.staffSupplies.transfer.scenes.${tab}.${field}`]: value
    })
    if (tab === 'commission') {
      if (field === 'sceneId') this.setData({ 'settings.staffSupplies.transfer.sceneId': value })
      if (field === 'userRecvPerception') this.setData({ 'settings.staffSupplies.transfer.userRecvPerception': value })
    }
  },

  policyTextInput(e) {
    const field = e.currentTarget.dataset.field || 'sceneReportInfosText'
    const val = e.detail.value
    this.setData({ [field]: val })
    if (field === 'sceneReportInfosText') {
      const tab = this.data.activeTransferTab || 'commission'
      this.setData({
        [`transferSceneTexts.${tab}`]: val
      })
    }
  },

  applySingleSceneMode() {
    const commissionSceneId = this.data.settings.staffSupplies?.transfer?.scenes?.commission?.sceneId ||
      this.data.settings.staffSupplies?.transfer?.sceneId || '1005'
    const commissionReports = [
      { info_type: '岗位类型', info_content: '宠托师' },
      { info_type: '报酬说明', info_content: '宠托师上门服务收益提现' }
    ]
    const marketingReports = [
      { info_type: '岗位类型', info_content: '平台推广顾问' },
      { info_type: '报酬说明', info_content: '邀请好友推广佣金提现' }
    ]
    const reimbursementReports = [
      { info_type: '岗位类型', info_content: '宠托师' },
      { info_type: '报酬说明', info_content: '一次性服务用品采购报销' }
    ]
    const activeTab = this.data.activeTransferTab || 'commission'
    const activeJson = activeTab === 'marketing'
      ? JSON.stringify(marketingReports, null, 2)
      : activeTab === 'reimbursement'
        ? JSON.stringify(reimbursementReports, null, 2)
        : JSON.stringify(commissionReports, null, 2)

    this.setData({
      'settings.staffSupplies.transfer.sceneId': commissionSceneId,
      'settings.staffSupplies.transfer.userRecvPerception': '劳务报酬',
      'settings.staffSupplies.transfer.scenes.commission.sceneId': commissionSceneId,
      'settings.staffSupplies.transfer.scenes.commission.userRecvPerception': '劳务报酬',
      'settings.staffSupplies.transfer.scenes.commission.sceneReportInfos': commissionReports,
      'settings.staffSupplies.transfer.scenes.marketing.sceneId': commissionSceneId,
      'settings.staffSupplies.transfer.scenes.marketing.userRecvPerception': '劳务报酬',
      'settings.staffSupplies.transfer.scenes.marketing.sceneReportInfos': marketingReports,
      'settings.staffSupplies.transfer.scenes.reimbursement.sceneId': commissionSceneId,
      'settings.staffSupplies.transfer.scenes.reimbursement.userRecvPerception': '报销款',
      'settings.staffSupplies.transfer.scenes.reimbursement.sceneReportInfos': reimbursementReports,
      'transferSceneTexts.commission': JSON.stringify(commissionReports, null, 2),
      'transferSceneTexts.marketing': JSON.stringify(marketingReports, null, 2),
      'transferSceneTexts.reimbursement': JSON.stringify(reimbursementReports, null, 2),
      sceneReportInfosText: activeJson
    })
    wx.showModal({
      title: '已开启单场景模式',
      content: `所有提现业务已统一绑定场景 ID: ${commissionSceneId}（佣金报酬场景）。按微信支付规范，收款感知统一设置为合规文案「劳务报酬」及「报销款」，可直接点击下方【保存全部设置】生效。`,
      showCancel: false
    })
  },

  fillTransferPreset(e) {
    const type = (e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.type) || this.data.activeTransferTab || 'commission'
    const commissionSceneId = this.data.settings.staffSupplies?.transfer?.scenes?.commission?.sceneId || this.data.settings.staffSupplies?.transfer?.sceneId || '1005'
    if (type === 'commission') {
      const template = [
        { info_type: '岗位类型', info_content: '宠托师' },
        { info_type: '报酬说明', info_content: '宠托师上门服务收益提现' }
      ]
      const json = JSON.stringify(template, null, 2)
      this.setData({
        'settings.staffSupplies.transfer.scenes.commission.sceneId': commissionSceneId,
        'settings.staffSupplies.transfer.scenes.commission.userRecvPerception': '劳务报酬',
        'settings.staffSupplies.transfer.sceneId': commissionSceneId,
        'settings.staffSupplies.transfer.userRecvPerception': '劳务报酬',
        sceneReportInfosText: json,
        'transferSceneTexts.commission': json
      })
      wx.showToast({ title: '已载入宠托师提现模板', icon: 'success' })
    } else if (type === 'reimbursement') {
      const template = [
        { info_type: '岗位类型', info_content: '宠托师' },
        { info_type: '报酬说明', info_content: '一次性服务用品采购报销' }
      ]
      const json = JSON.stringify(template, null, 2)
      this.setData({
        'settings.staffSupplies.transfer.scenes.reimbursement.sceneId': commissionSceneId,
        'settings.staffSupplies.transfer.scenes.reimbursement.userRecvPerception': '报销款',
        sceneReportInfosText: json,
        'transferSceneTexts.reimbursement': json
      })
      wx.showToast({ title: '已载入企业报销模板', icon: 'success' })
    } else if (type === 'marketing') {
      const template = [
        { info_type: '岗位类型', info_content: '平台推广顾问' },
        { info_type: '报酬说明', info_content: '邀请好友推广佣金提现' }
      ]
      const json = JSON.stringify(template, null, 2)
      this.setData({
        'settings.staffSupplies.transfer.scenes.marketing.sceneId': commissionSceneId,
        'settings.staffSupplies.transfer.scenes.marketing.userRecvPerception': '劳务报酬',
        sceneReportInfosText: json,
        'transferSceneTexts.marketing': json
      })
      wx.showToast({ title: '已载入推广佣金模板', icon: 'success' })
    }
  },

  save() {
    if (this.data.saving) return
    if (!this.data.loaded) return showError(new Error('请等待设置加载成功后再保存'))
    if (this.data.uploadingTrainingVideo || this.data.uploadingTrainingPoster || this.data.uploadingInvitationShareImage || this.data.uploadingCheckinShareImage || this.data.uploadingGeneralShareImage) {
      wx.showToast({ title: '请等待素材上传完成', icon: 'none' })
      return
    }
    const notices = this.data.settings.noticeTicker.items.map((item) => item.trim())
    if (notices.some((text) => !text || text.length > 120) || (this.data.settings.noticeTicker.enabled && !notices.length)) return showError(new Error('开启消息滚动栏须至少有一条消息，每条最多120字；请删除空白项'))
    const paymentIssue = paymentKeyInputIssue(this.data.settings.payment)
    if (paymentIssue) return showError(new Error(paymentIssue))
    const templates = this.data.settings.subscription.templates || {}
    const invalidKeys = Object.keys(templates).filter(key => String(templates[key] || '').trim() && subscriptionTemplateIssue(templates[key]))
    if (invalidKeys.length) return showError(new Error('【订阅消息设置】存在模板编号、占位值或格式错误的 ID。请从当前小程序「订阅消息 → 我的模板」复制完整 ID；暂未配置的项目请留空。'))
    const deposit = this.data.settings.staffDeposit
    if (!validAmount(deposit.amount, !deposit.enabled)) return showError(new Error('保证金金额须为有效金额，最多两位小数；启用时必须大于 0'))
    if (!validAmount(this.data.settings.staffSupplies.reimbursementAmount)) return showError(new Error('固定报销金额须为有效金额'))
    if (!validAmount(this.data.settings.staffSupplies.supplyFeeAmount, true)) return showError(new Error('首次用品费用须为有效金额'))
    if (this.data.settings.staffSupplies.shippingEnabled && (!Number(this.data.settings.staffSupplies.supplyFeeAmount) || Number(this.data.settings.staffSupplies.supplyFeeAmount) >= Number(deposit.amount))) return showError(new Error('启用平台寄送时，用品费用必须大于 0 且小于保证金'))
    if (!['order_count', 'invite_count', 'either'].includes(this.data.settings.staffSupplies.reimbursementMode)) return showError(new Error('请至少选择一种报销资格方式'))
    for (const [field, label] of [['reimbursementOrderCount', '需完成订单数量'], ['reimbursementInviteCount', '需邀请绑定人数']]) {
      if (!validReimbursementCount(this.data.settings.staffSupplies[field])) return showError(new Error(`${label}须为有效的非负整数，不设门槛请填写 0`))
    }
    if (!validAmount(this.data.settings.invitation.rewardAmount, true) || !validAmount(this.data.settings.invitation.maxRewardPerUser, true) || !validAmount(this.data.settings.invitation.userMinWithdrawAmount, true)) return showError(new Error('邀请收益、个人累计上限和用户最低提现金额须为有效金额'))
    const validityDaysVal = this.data.settings.invitation.commissionValidityDays
    if (validityDaysVal !== undefined && validityDaysVal !== '' && (!Number.isFinite(Number(validityDaysVal)) || Number(validityDaysVal) < 0 || !Number.isInteger(Number(validityDaysVal)))) {
      return showError(new Error('邀请佣金有效期须为非负整数，0 表示永不过期'))
    }

    const activeTab = this.data.activeTransferTab || 'commission'
    const allSceneTexts = {
      ...this.data.transferSceneTexts,
      [activeTab]: this.data.sceneReportInfosText
    }
    const parsedScenes = {}
    const tabNames = { commission: '宠托师提现', marketing: '邀请奖励', reimbursement: '用品报销' }
    for (const key of ['commission', 'marketing', 'reimbursement']) {
      const text = (allSceneTexts[key] || '').trim()
      let reports = []
      if (text) {
        try {
          reports = JSON.parse(text)
          if (!Array.isArray(reports) || reports.some(item => !item || typeof item.info_type !== 'string' || !item.info_type.trim() || typeof item.info_content !== 'string' || !item.info_content.trim())) {
            throw new Error()
          }
        } catch (err) {
          return showError(new Error(`【${tabNames[key]}】场景报备信息须为标准 JSON 数组，每项包含非空 info_type 和 info_content`))
        }
      }
      parsedScenes[key] = {
        sceneId: String(this.data.settings.staffSupplies.transfer?.scenes?.[key]?.sceneId || (key === 'commission' ? this.data.settings.staffSupplies.transfer.sceneId : '') || '').trim(),
        userRecvPerception: String(this.data.settings.staffSupplies.transfer?.scenes?.[key]?.userRecvPerception || (key === 'commission' ? this.data.settings.staffSupplies.transfer.userRecvPerception : '') || '').trim(),
        sceneReportInfos: reports
      }
    }
    const transfer = this.data.settings.staffSupplies.transfer
    if (transfer.enabled && (!parsedScenes.commission.sceneId || !parsedScenes.commission.userRecvPerception || !parsedScenes.commission.sceneReportInfos.length)) {
      return showError(new Error('启用商家转账时，【宠托师提现】主场景必须填写商户已获批的场景 ID、收款感知与对应报备信息'))
    }
    const items = (this.data.settings.staffSupplies.items || []).filter((item) => item.name && String(item.name).trim())
    const requiredItems = items.filter((i) => i.enabled).map((item) => String(item.name).trim())
    if (!requiredItems.length) return showError(new Error('请配置必备一次性用品，必须涵盖手套、口罩、鞋套和宠物安全消毒用品'))
    this.setData({
      'settings.staffDeposit.amount': Number(deposit.amount),
      'settings.staffSupplies.items': items,
      'settings.staffSupplies.requiredItems': requiredItems,
      'settings.staffSupplies.transfer.scenes': parsedScenes,
      'settings.staffSupplies.transfer.sceneId': parsedScenes.commission.sceneId,
      'settings.staffSupplies.transfer.userRecvPerception': parsedScenes.commission.userRecvPerception,
      'settings.staffSupplies.transfer.sceneReportInfos': parsedScenes.commission.sceneReportInfos
    })
    if (this.data.settings.staffZhima && this.data.settings.staffZhima.enabled) {
      const minScore = Number(this.data.settings.staffZhima.minScore)
      if (!Number.isFinite(minScore) || minScore < 350 || minScore > 950) {
        showError('【宠托师芝麻信用】最低准入信用分必须在 350 至 950 之间')
        return
      }
    }
    const videoPassPercent = Number(this.data.settings.staffTraining.videoPassPercent)
    if (!Number.isInteger(videoPassPercent) || videoPassPercent < 1 || videoPassPercent > 100) {
      return showError(new Error('培训视频观看通过比例必须为 1 至 100 的整数'))
    }
    const draftQuiz = this.data.settings.staffTraining.quiz || []
    if (!draftQuiz.length) return showError(new Error('培训答题至少保留1道题'))
    const ids = new Set()
    for (const [index, q] of draftQuiz.entries()) {
      if (!q.id || ids.has(q.id)) return showError(new Error(`第${index + 1}道题编号重复或缺失`))
      ids.add(q.id)
      if (!String(q.question || '').trim() || !Array.isArray(q.options) || q.options.length < 2 ||
        q.options.some(option => !String(option.label || '').trim()) || !q.options.some(option => option.value === q.answer)) {
        this.setData({ quizEditorId: q.id })
        return showError(new Error(`请补全第${index + 1}道题的题干、选项和正确答案`))
      }
    }
    this.setData({ saving: true })

    const carousel = this.data.settings.homeHeroCarousel || {}
    const itemsToSave = (carousel.items || []).map((item) => ({
      ...item,
      id: item.id,
      type: item.type,
      fileId: item.fileId,
      posterFileId: item.posterFileId || '',
      title: item.title || '',
      subtitle: item.subtitle || '',
      linkType: item.linkType || (item.linkUrl ? 'custom' : 'none'),
      linkUrl: String(item.linkUrl || '').trim(),
      linkTitle: String(item.linkTitle || '').trim(),
      enabled: item.enabled !== false,
      sort: Number(item.sort) || 10
    }))

    const invitation = this.data.settings.invitation || {}
    const checkinShare = this.data.settings.checkinShare || {}
    const staffTraining = this.data.settings.staffTraining || normalizeStaffTrainingConfig()
    const trainingVideos = (staffTraining.videos || []).map((item, index) => ({
      ...item,
      key: item.key || `training_${index + 1}`,
      title: item.title || '',
      description: item.description || '',
      durationText: item.durationText || '',
      fileId: item.fileId || '',
      posterFileId: item.posterFileId || '',
      enabled: item.enabled !== false,
      sort: Number(item.sort) || (index + 1) * 10
    }))
    const rawKeyInput = this.data.settings.juheTelecomKeyInput !== undefined ? String(this.data.settings.juheTelecomKeyInput).trim() : ''
    let keyInputToSubmit = undefined
    if (rawKeyInput === 'CLEAR') {
      keyInputToSubmit = ''
    } else if (rawKeyInput) {
      keyInputToSubmit = rawKeyInput
    }

    const payload = {
      ...this.data.settings,
      juheTelecomKeyInput: keyInputToSubmit,
      enableTestAddressMode: this.data.settings.enableTestAddressMode === true,
      enableManor3d: this.data.settings.enableManor3d !== false,
      enablePetBreedAi: this.data.settings.enablePetBreedAi !== false,
      payment: this.data.settings.payment,
      settlement: this.data.settings.settlement,
      subscription: this.data.settings.subscription,
      staffZhima: normalizeStaffZhima(this.data.settings.staffZhima),
      reliability: this.data.settings.reliability,
      customerService: this.data.settings.customerService,
      invitation: {
        ...invitation,
        commissionValidityDays: Math.max(0, Math.floor(Number(invitation.commissionValidityDays || 0))),
        shareImageUrl: invitation.shareImageUrl || '',
        shareImageTempUrl: ''
      },
      checkinShare: {
        ...checkinShare,
        title: checkinShare.title || '',
        imageUrl: checkinShare.imageUrl || ''
      },
      generalShare: { imageUrl: this.data.settings.generalShare.imageUrl || '' },
      homePage: this.data.settings.homePage,
      noticeTicker: { enabled: this.data.settings.noticeTicker.enabled, items: notices },
      maintenance: this.data.settings.maintenance,
      petBeautyContest: {
        ...this.data.settings.petBeautyContest,
        enabled: this.data.settings.petBeautyContest?.enabled !== false,
        enableFrontendDisqualify: this.data.settings.petBeautyContest?.enableFrontendDisqualify !== false,
        firstPrizeAmount: Number(this.data.settings.petBeautyContest?.firstPrizeAmount ?? 500),
        rewardAmount: Number(this.data.settings.petBeautyContest?.firstPrizeAmount ?? 500)
      },
      maxPetsPerUser: Math.max(1, Math.min(100, Math.round(Number(this.data.settings.maxPetsPerUser || 20)))),
      staffTraining: {
        ...staffTraining,
        passScore: staffTraining.passScore,
        videoPassPercent,
        quizBankVersion: 2,
        quiz: staffTraining.quiz || [],
        videos: trainingVideos,
        videoAuditGuide: staffTraining.videoAuditGuide || {}
      },
      homeHeroCarousel: {
        ...carousel,
        enabled: carousel.enabled === true,
        autoRotate: carousel.autoRotate !== false,
        rotateIntervalMs: Math.max(Number(carousel.rotateIntervalSec || 5), 1) * 1000,
        items: itemsToSave
      }
    }

    delete payload.staffTrainingQuestionBank
    callFunction('admin', 'saveSystemSettings', payload)
      .then((settings) => {
        const normalized = {
          ...settings,
          staffDeposit: normalizeStaffDeposit(settings.staffDeposit),
          staffSupplies: normalizeStaffSupplies(settings.staffSupplies),
          staffZhima: normalizeStaffZhima(settings.staffZhima),
          enableTestAddressMode: settings.enableTestAddressMode === true,
          enableManor3d: settings.enableManor3d !== false,
          enablePetBreedAi: settings.enablePetBreedAi !== false,
          logistics: normalizeLogisticsConfig(settings.logistics),
          payment: normalizePaymentConfig(settings.payment),
          settlement: normalizeSettlementConfig(settings.settlement),
          subscription: normalizeSubscriptionConfig(settings.subscription),
          reliability: normalizeReliabilityConfig(settings.reliability),
          customerService: normalizeCustomerServiceConfig(settings.customerService),
          officialAccount: normalizeOfficialAccountConfig(settings.officialAccount, settings.customerService),
          invitation: normalizeInvitationConfig(settings.invitation),
          checkinShare: normalizeCheckinShareConfig(settings.checkinShare),
          generalShare: normalizeGeneralShareConfig(settings.generalShare),
          noticeTicker: normalizeNoticeTicker(settings.noticeTicker),
          maintenance: settings.maintenance || { petRanking: false, booking: false, invitation: false },
          homeHeroCarousel: normalizeCarouselConfig(settings.homeHeroCarousel),
          homePage: normalizeHomePageConfig(settings.homePage),
          petBeautyContest: normalizePetBeautyContestConfig(settings.petBeautyContest),
          staffTraining: normalizeStaffTrainingConfig(settings.staffTraining),
          pricingSurcharges: normalizePricingSurcharges(settings.pricingSurcharges)
        }
        const scenes = normalized.staffSupplies.transfer.scenes || defaultTransferScenes(normalized.staffSupplies.transfer)
        const transferSceneTexts = {
          commission: JSON.stringify(scenes.commission?.sceneReportInfos || [], null, 2),
          marketing: JSON.stringify(scenes.marketing?.sceneReportInfos || [], null, 2),
          reimbursement: JSON.stringify(scenes.reimbursement?.sceneReportInfos || [], null, 2)
        }
        const currentTab = this.data.activeTransferTab || 'commission'
        this.setData({
          loaded: true,
          defaultQuizBank: settings.staffTrainingQuestionBank || this.data.defaultQuizBank,
          requiredItemsText: normalized.staffSupplies.requiredItems.join('\n'),
          transferSceneTexts,
          sceneReportInfosText: transferSceneTexts[currentTab] || transferSceneTexts.commission
        })
        setCachedSystemSettings(normalized)
        this.setData({ settings: normalized, settingSummary: buildSettingSummary(normalized), saving: false })
        this.resolveMediaUrls(normalized.homeHeroCarousel.items)
        this.resolveTrainingVideoUrls(normalized.staffTraining.videos)
        this.resolveInvitationShareImageUrl(normalized.invitation.shareImageUrl)
        this.resolveCheckinShareImageUrl(normalized.checkinShare.imageUrl)
        this.resolveGeneralShareImageUrl(normalized.generalShare.imageUrl)
        this.resolvePetBeautyPosterUrl(normalized.petBeautyContest.posterFileId)
        wx.showToast({ title: '设置已保存' })
      })
      .catch((err) => {
        this.setData({ saving: false })
        showError(err)
      })
  },

  togglePricingSurchargesEnabled(e) {
    this.setData({ ['settings.pricingSurcharges.enabled']: e.detail.value })
  },

  toggleDateSurchargeItem(e) {
    const id = e.currentTarget.dataset.id
    const list = [...(this.data.settings.pricingSurcharges.dateSurcharges || [])]
    const item = list.find((it) => it.id === id)
    if (item) item.enabled = e.detail.value
    this.setData({ ['settings.pricingSurcharges.dateSurcharges']: list })
  },

  deleteDateSurchargeItem(e) {
    const id = e.currentTarget.dataset.id
    const list = (this.data.settings.pricingSurcharges.dateSurcharges || []).filter((it) => it.id !== id)
    this.setData({ ['settings.pricingSurcharges.dateSurcharges']: list })
  },

  newDateRuleDateChange(e) {
    this.setData({ ['newDateRule.date']: e.detail.value })
  },

  newDateRuleNameInput(e) {
    this.setData({ ['newDateRule.name']: e.detail.value })
  },

  newDateRuleAmountInput(e) {
    this.setData({ ['newDateRule.surcharge']: e.detail.value })
  },

  addDateSurchargeItem() {
    const { date, name, surcharge } = this.data.newDateRule
    if (!date) return wx.showToast({ title: '请选择日期', icon: 'none' })
    const amount = Number(surcharge)
    if (!Number.isFinite(amount) || amount <= 0) return wx.showToast({ title: '请输入有效加价金额', icon: 'none' })
    const list = [...(this.data.settings.pricingSurcharges.dateSurcharges || [])]
    if (list.some((d) => d.date === date)) return wx.showToast({ title: '该日期已存在加价规则', icon: 'none' })
    list.push({
      id: `ds_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      date,
      name: (name || '特殊日期加价').trim(),
      surcharge: Math.round(amount * 100) / 100,
      enabled: true
    })
    this.setData({
      ['settings.pricingSurcharges.dateSurcharges']: list,
      newDateRule: { date: '', name: '', surcharge: '' }
    })
    wx.showToast({ title: '已添加日期加价', icon: 'success' })
  },

  toggleTimeSlotSurchargeItem(e) {
    const id = e.currentTarget.dataset.id
    const list = [...(this.data.settings.pricingSurcharges.timeSlotSurcharges || [])]
    const item = list.find((it) => it.id === id)
    if (item) item.enabled = e.detail.value
    this.setData({ ['settings.pricingSurcharges.timeSlotSurcharges']: list })
  },

  deleteTimeSlotSurchargeItem(e) {
    const id = e.currentTarget.dataset.id
    const list = (this.data.settings.pricingSurcharges.timeSlotSurcharges || []).filter((it) => it.id !== id)
    this.setData({ ['settings.pricingSurcharges.timeSlotSurcharges']: list })
  },

  newTimeSlotRuleStartTimeChange(e) {
    this.setData({ ['newTimeSlotRule.startTime']: e.detail.value })
  },

  newTimeSlotRuleEndTimeChange(e) {
    this.setData({ ['newTimeSlotRule.endTime']: e.detail.value })
  },

  newTimeSlotRuleNameInput(e) {
    this.setData({ ['newTimeSlotRule.name']: e.detail.value })
  },

  newTimeSlotRuleAmountInput(e) {
    this.setData({ ['newTimeSlotRule.surcharge']: e.detail.value })
  },

  addTimeSlotSurchargeItem() {
    const { startTime, endTime, name, surcharge } = this.data.newTimeSlotRule
    if (!startTime || !endTime) return wx.showToast({ title: '请选择完整时段', icon: 'none' })
    if (startTime >= endTime) return wx.showToast({ title: '开始时间须早于结束时间', icon: 'none' })
    const amount = Number(surcharge)
    if (!Number.isFinite(amount) || amount <= 0) return wx.showToast({ title: '请输入有效加价金额', icon: 'none' })
    const list = [...(this.data.settings.pricingSurcharges.timeSlotSurcharges || [])]
    list.push({
      id: `ts_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      startTime,
      endTime,
      name: (name || '特殊时段加价').trim(),
      surcharge: Math.round(amount * 100) / 100,
      enabled: true
    })
    this.setData({
      ['settings.pricingSurcharges.timeSlotSurcharges']: list,
      newTimeSlotRule: { startTime: '07:00', endTime: '09:00', name: '', surcharge: '' }
    })
    wx.showToast({ title: '已添加时段加价', icon: 'success' })
  },

  toggleStaffZhima(e) {
    const enabled = Boolean(e.detail.value)
    this.setData({
      ['settings.staffZhima.enabled']: enabled
    })
  },

  inputStaffZhimaMinScore(e) {
    const value = e.detail.value
    this.setData({
      ['settings.staffZhima.minScore']: value
    })
  },

  inputStaffZhimaRules(e) {
    const value = e.detail.value
    this.setData({
      ['settings.staffZhima.rulesText']: value
    })
  },

  chooseStaffZhimaTemplate(e) {
    const type = e.currentTarget.dataset.type
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      success: (res) => {
        const file = res.tempFiles && res.tempFiles[0]
        if (!file || !file.tempFilePath) return
        const filePath = file.tempFilePath
        const ext = filePath.includes('.') ? filePath.substring(filePath.lastIndexOf('.')) : '.jpg'
        const cloudPath = `staff_zhima_templates/${type}_template_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`

        wx.showLoading({ title: '上传模板...' })
        wx.cloud.uploadFile({
          cloudPath,
          filePath,
          success: (upload) => {
            const fileId = upload.fileID
            wx.cloud.getTempFileURL({
              fileList: [fileId],
              success: (tempRes) => {
                wx.hideLoading()
                const tempFile = tempRes.fileList && tempRes.fileList[0]
                const urlKey = type === 'score' ? 'settings.staffZhima.scoreTemplateUrl' : 'settings.staffZhima.profileTemplateUrl'
                const tempKey = type === 'score' ? 'settings.staffZhima.scoreTemplateTempUrl' : 'settings.staffZhima.profileTemplateTempUrl'
                this.setData({
                  [urlKey]: fileId,
                  [tempKey]: (tempFile && tempFile.tempFileURL) || filePath
                })
                wx.showToast({ title: '模板已上传' })
              },
              fail: () => {
                wx.hideLoading()
                const urlKey = type === 'score' ? 'settings.staffZhima.scoreTemplateUrl' : 'settings.staffZhima.profileTemplateUrl'
                this.setData({ [urlKey]: fileId })
                wx.showToast({ title: '模板已上传' })
              }
            })
          },
          fail: (err) => {
            wx.hideLoading()
            showError(err || '上传模板失败')
          }
        })
      }
    })
  },

  removeStaffZhimaTemplate(e) {
    const type = e.currentTarget.dataset.type
    const urlKey = type === 'score' ? 'settings.staffZhima.scoreTemplateUrl' : 'settings.staffZhima.profileTemplateUrl'
    const tempKey = type === 'score' ? 'settings.staffZhima.scoreTemplateTempUrl' : 'settings.staffZhima.profileTemplateTempUrl'
    this.setData({
      [urlKey]: '',
      [tempKey]: ''
    })
  },

  previewStaffZhimaTemplate(e) {
    const url = e.currentTarget.dataset.url
    if (url) {
      wx.previewImage({ urls: [url] })
    }
  },

  go(e) {
    const url = e.currentTarget.dataset.url
    if (!url) return
    const pages = getCurrentPages()
    const current = pages[pages.length - 1]
    const currentRoute = current && current.route ? '/' + current.route : ''
    if (currentRoute === url) return
    const mainNavUrls = ['/pages/admin/home/index', '/pages/admin/orders/list/index', '/pages/admin/staff-audit/list/index', '/pages/admin/incidents/list/index', '/pages/admin/checkin-config/index', '/pages/admin/points/index', '/pages/admin/settings/index']
    const method = mainNavUrls.includes(url) ? 'redirectTo' : 'navigateTo'
    wx[method]({ url })
  }
})
