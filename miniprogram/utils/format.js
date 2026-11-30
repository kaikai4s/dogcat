const orderStatusText = {
  pending_pay: '待支付',
  unpaid: '待支付',
  paying: '支付中',
  paid: '待接单',
  assigned: '已接单',
  on_the_way: '前往服务地点中',
  in_service: '服务中',
  day_completed: '当天已完成',
  completed: '已完成',
  cancelled: '已取消',
  expired: '已过期',
  refunding: '退款中',
  refunded: '已退款',
  refund_applied: '退款申请中',
  refund_pending: '待退款',
  partial_refunded: '部分退款',
  pending_ship: '待发货',
  shipped: '已发货',
  auto_completed: '已自动完成',
  closed: '已关闭',
  timeout_closed: '超时关闭'
}

const auditStatusText = {
  pending: '待审核',
  approved: '已通过',
  rejected: '未通过',
  revoked: '已移除身份'
}

const paymentStatusText = {
  unpaid: '未支付',
  paying: '支付中',
  paid: '已支付',
  refunding: '退款中',
  refunded: '已退款',
  partial_refunded: '部分退款',
  failed: '支付失败',
  closed: '已关闭'
}

const staffLevelText = {
  applicant: '申请人',
  intern: '实习宠托师',
  certified: '认证宠托师'
}

const onboardingStatusText = {
  application_pending: '入驻审核中',
  training_pending: '待完成培训',
  quiz_passed: '答题已通过',
  videos_completed: '视频已完成',
  video_audit_pending: '视频审核中',
  intern: '实习中'
}

const videoAuditStatusText = {
  not_started: '未申请',
  pending: '待视频审核',
  approved: '已通过',
  rejected: '未通过'
}

const promotionStatusText = {
  none: '未申请',
  pending: '转正审核中',
  approved: '已转正',
  rejected: '转正未通过'
}

const incidentStatusText = {
  open: '待处理',
  triaging: '分诊中',
  waiting_client: '待客户补充',
  waiting_staff: '待宠托师补充',
  processing: '处理中',
  refund_pending: '退款处理中',
  resolved: '已解决',
  rejected: '已驳回',
  closed: '已关闭'
}

const pointSourceText = {
  playground_report: '环境反馈',
  playground_resolve: '纠纷处理',
  playground_weekly: '每周处理奖励',
  playground_wash: '洗车服务',
  playground_care: '每日关爱照料',
  order_complete: '完成订单',
  order_review: '评价订单',
  order_refund_reward_reversal: '订单退款奖励撤销',
  admin_grant: '管理员操作',
  checkin_daily: '每日签到',
  reward_mail: '奖励邮箱',
  lottery_reward: '抽奖奖励',
  pet_title_duplicate: '重复头衔补偿'
}

const actorRoleText = { admin: '后台', staff: '宠托师', client: '宠物主', system: '系统' }
const incidentResolutionTypeText = { refund: '部分退款', coupon: '优惠补偿', explain: '解释说明', reject: '驳回诉求' }

const checkinEventText = {
  sanitization: '隔离病菌/消毒打卡',
  enter_door: '入户打卡',
  leash_on: '牵引出门',
  feed: '喂食',
  water: '饮水',
  clean: '清洁打卡',
  medicine: '喂药打卡',
  pet_status: '宠物状态',
  return_home: '回家入户',
  leave_door: '离户闭锁',
  video_checkin: '视频打卡',
  pet_beauty_photo: '宠物美照'
}

const assignmentSourceText = {
  staff_accept: '宠托师抢单',
  open_grab: '普通抢单',
  urgent_grab: '加急揭榜抢单',
  admin_assign: '管理员派单',
  direct_accept: '指定宠托师接单',
  admin_urgent_republish: '平台转加急抢单'
}

const incidentTypeText = {
  sos: 'SOS紧急协助',
  complaint: '客户投诉',
  client_complaint: '客户投诉',
  staff_sos: '宠托师SOS',
  service_issue: '服务异常',
  refund_dispute: '退款争议',
  safety: '安全问题'
}

const incidentActionText = {
  created_sos: '宠托师发起 SOS',
  created_complaint: '宠物主发起投诉',
  commented: '新增留言',
  evidence_uploaded: '补充证据',
  status_updated: '状态更新',
  resolution_proposed: '提出处理方案',
  coupon_issued: '发放补偿优惠券',
  earning_frozen: '冻结收益',
  earning_release: '解冻收益',
  earning_deduct: '扣减收益',
  earning_keep_frozen: '继续冻结收益',
  refund_created: '发起退款',
  refund_linked: '关联退款',
  closed: '工单结案'
}

const refundStatusText = {
  none: '无退款',
  requested: '退款申请中',
  applied: '退款申请中',
  pending: '退款申请中',
  pending_manual: '待人工退款',
  processing: '退款中',
  approved: '已同意退款',
  rejected: '退款已驳回',
  refunded: '已退款',
  success: '退款成功',
  full_refunded: '全额退款',
  partially_refunded: '部分退款',
  failed: '退款失败',
  cancelled: '已取消退款'
}

function formatOrderStatus(status, order = {}) {
  const normalized = String(status || '').toLowerCase().trim()
  if (order.paymentStatus === 'refunded' || ['success', 'refunded', 'full_refunded'].includes(order.refundStatus) || normalized === 'refunded') return '已退款'
  if (order.paymentStatus === 'refunding' || order.refundStatus === 'processing' || order.refundStatus === 'approved' || normalized === 'refunding') return '退款中'
  if (order.refundStatus === 'partially_refunded' || normalized === 'partial_refunded' || Number(order.refundedAmount) > 0) return '部分退款'
  if (normalized === 'paid' && order.publishMode === 'direct') return '待指定宠托师接单'
  if (normalized === 'paid') return '待附近宠托师接单'
  if (order.autoCompleted && (normalized === 'completed' || normalized === 'day_completed')) return '已自动完成'
  if (orderStatusText[normalized]) return orderStatusText[normalized]
  if (order.paymentStatus === 'refunded' || normalized.includes('refund')) return '已退款'
  if (order.paymentStatus === 'refunding') return '退款中'
  return normalized ? '处理中' : ''
}

function formatAuditStatus(status) {
  const normalized = String(status || '').toLowerCase().trim()
  return auditStatusText[normalized] || (normalized ? '处理中' : '')
}

function formatPaymentStatus(status) {
  const normalized = String(status || '').toLowerCase().trim()
  return paymentStatusText[normalized] || (normalized ? '处理中' : '')
}

function formatRefundStatus(status) {
  const normalized = String(status || '').toLowerCase().trim()
  return refundStatusText[normalized] || (normalized ? '退款处理中' : '')
}

function formatStaffLevel(level) {
  const normalized = String(level || '').toLowerCase().trim()
  return staffLevelText[normalized] || staffLevelText.applicant
}

function formatOnboardingStatus(status) {
  const normalized = String(status || '').toLowerCase().trim()
  return onboardingStatusText[normalized] || onboardingStatusText.application_pending
}

function formatVideoAuditStatus(status) {
  const normalized = String(status || '').toLowerCase().trim()
  return videoAuditStatusText[normalized] || videoAuditStatusText.not_started
}

function formatPromotionStatus(status) {
  const normalized = String(status || '').toLowerCase().trim()
  return promotionStatusText[normalized] || promotionStatusText.none
}

function formatIncidentStatus(status) {
  const normalized = String(status || '').toLowerCase().trim()
  return incidentStatusText[normalized] || (normalized ? '处理中' : '')
}

function formatPointSource(sourceType) {
  const normalized = String(sourceType || '').toLowerCase().trim()
  return Object.prototype.hasOwnProperty.call(pointSourceText, normalized) ? pointSourceText[normalized] : '其他积分变动'
}

function formatActorRole(role) {
  const normalized = String(role || '').toLowerCase().trim()
  return Object.prototype.hasOwnProperty.call(actorRoleText, normalized) ? actorRoleText[normalized] : '其他人员'
}

function formatIncidentResolutionType(type) {
  const normalized = String(type || '').toLowerCase().trim()
  return Object.prototype.hasOwnProperty.call(incidentResolutionTypeText, normalized) ? incidentResolutionTypeText[normalized] : '处理结果'
}

function formatCheckinEvent(eventType) {
  const normalized = String(eventType || '').toLowerCase().trim()
  return checkinEventText[normalized] || (normalized ? '照护打卡' : '')
}

function formatAssignmentSource(source) {
  const normalized = String(source || '').toLowerCase().trim()
  return assignmentSourceText[normalized] || (normalized ? '系统分配' : '')
}

function formatIncidentType(type) {
  const normalized = String(type || '').toLowerCase().trim()
  return incidentTypeText[normalized] || '异常事件'
}

function formatIncidentAction(action) {
  const normalized = String(action || '').toLowerCase().trim()
  return incidentActionText[normalized] || '操作记录'
}

// Return the actual instant for comparisons; timezone-free service times are Beijing time.
function parseBeijingDate(value) {
  if (value === undefined || value === null || value === '') return null
  if (value instanceof Date || typeof value === 'number') {
    const date = new Date(value instanceof Date ? value.getTime() : value)
    return Number.isFinite(date.getTime()) ? date : null
  }
  const text = String(value).trim()
  if (/^\d{10,13}$/.test(text)) {
    const num = Number(text)
    return new Date(text.length === 10 ? num * 1000 : num)
  }
  const calendar = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/)
  if (calendar) {
    const [, y, m, d, h = '0', min = '0', sec = '0'] = calendar
    const day = new Date(Date.UTC(+y, +m - 1, +d))
    if (day.getUTCFullYear() !== +y || day.getUTCMonth() !== +m - 1 || day.getUTCDate() !== +d ||
        +h > 23 || +min > 59 || +sec > 59) return null
  }
  const localMatch = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d{1,3}))?)?)?$/)
  if (localMatch) {
    const [, year, month, day, hour = '0', minute = '0', second = '0', millisecond = '0'] = localMatch
    return new Date(Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour) - 8, Number(minute), Number(second), Number(millisecond.padEnd(3, '0'))))
  }
  const time = new Date(text).getTime()
  return Number.isFinite(time) ? new Date(time) : null
}

// Display-only shifted Date. Read UTC fields; never compare its timestamp to Date.now().
function toBeijingDate(value) {
  const date = parseBeijingDate(value)
  return date ? new Date(date.getTime() + 8 * 60 * 60 * 1000) : null
}

function formatBeijingDate(value = new Date()) {
  const date = toBeijingDate(value)
  if (!date) return ''
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`
}

function formatBeijingClock(value = new Date()) {
  const date = toBeijingDate(value)
  if (!date) return ''
  return `${String(date.getUTCHours()).padStart(2, '0')}:${String(date.getUTCMinutes()).padStart(2, '0')}`
}

function formatDateTime(value) {
  if (!value) return ''
  const date = toBeijingDate(value)
  if (!date) return String(value || '')
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  const day = String(date.getUTCDate()).padStart(2, '0')
  const hour = String(date.getUTCHours()).padStart(2, '0')
  const minute = String(date.getUTCMinutes()).padStart(2, '0')
  return `${month}-${day} ${hour}:${minute}`
}

function formatAppointmentTime(order = {}) {
  const start = order.startTime || ''
  const end = order.endTime || ''
  if (!start && !end) return ''
  if (!end) return formatDateTime(start)
  const startText = formatDateTime(start)
  const endText = formatDateTime(end)
  if (!startText) return endText
  if (!endText) return startText
  const startDate = toBeijingDate(start)
  const endDate = toBeijingDate(end)
  const sameDate = startDate && endDate &&
    startDate.toISOString().slice(0, 10) === endDate.toISOString().slice(0, 10)
  return `${startText} 至 ${sameDate ? endText.slice(6) : endText}`
}

function withOrderText(order) {
  if (!order) return order
  const autoCompleted = order.autoCompleted === true
  const terminal = ['completed', 'auto_completed', 'cancelled', 'refunded', 'closed', 'expired', 'timeout_closed'].includes(String(order.status || '').toLowerCase())
  const isStartOverdue = !terminal && order.isStartOverdue === true
  const isFinishOverdue = !terminal && order.isFinishOverdue === true
  const isOverdue = !terminal && (order.isOverdue === true || isStartOverdue || isFinishOverdue)

  // 拼单状态识别与文本修饰
  const isGroupBuy = Boolean(order.source === 'community_groupbuy' || order.groupBuyId)
  let groupBuyStatusText = ''
  let groupBuyTagText = ''
  let groupBuyProgressText = ''

  if (isGroupBuy) {
    groupBuyTagText = '同小区拼单'
    const gbStatus = String(order.groupBuyStatus || '').toLowerCase()
    const ordStatus = String(order.status || '').toLowerCase()
    if (gbStatus === 'pending_payment') {
      groupBuyStatusText = '待付款后发起拼单'
      groupBuyProgressText = '支付成功后才会公开并计入拼单户数'
    } else if (gbStatus === 'recruiting') {
      groupBuyStatusText = '拼单招募中'
      groupBuyProgressText = '招募中 · 满员即成团'
    } else if (gbStatus === 'formed') {
      groupBuyStatusText = '已成团'
      if (ordStatus === 'paid' && !order.staffOpenid) {
        groupBuyProgressText = '已成团 · 待派单'
      } else if (['assigned', 'on_the_way', 'in_service'].includes(ordStatus)) {
        groupBuyProgressText = '已成团 · 待服务'
      } else {
        groupBuyProgressText = '已成团'
      }
    } else if (gbStatus === 'expired') {
      groupBuyStatusText = '未成团已截止'
      groupBuyProgressText = '拼单未成团'
    } else if (gbStatus === 'cancelled') {
      groupBuyStatusText = '拼单已取消'
      groupBuyProgressText = order.groupBuyRefundRequired ? '未能加入拼单，将全额原路退款' : '请查看订单状态与退款进度'
    }
  }

  // 计算订单列表展示的状态文字
  let displayStatusText = formatOrderStatus(order.status, order)
  if (isGroupBuy && !terminal) {
    if (order.groupBuyStatus === 'recruiting' && order.status !== 'pending_pay') {
      displayStatusText = '拼单招募中'
    } else if (order.groupBuyStatus === 'formed' && order.status === 'paid' && !order.staffOpenid) {
      displayStatusText = '已成团·待派单'
    }
  }

  return {
    ...order,
    isGroupBuy,
    groupBuyTagText,
    groupBuyStatusText,
    groupBuyProgressText,
    displayStatusText,
    autoCompleted,
    isOverdue,
    isStartOverdue,
    isFinishOverdue,
    autoCompletedText: autoCompleted ? '系统自动结算' : '',
    statusText: displayStatusText,
    originalStatusText: formatOrderStatus(order.status, order),
    paymentStatusText: formatPaymentStatus(order.paymentStatus || 'unpaid'),
    refundStatusText: formatRefundStatus(order.refundStatus),
    assignmentSourceText: formatAssignmentSource(order.assignmentSource),
    urgentGrabDurationText: order.urgentGrabDurationSeconds != null
      ? (order.urgentGrabDurationSeconds < 60
          ? `${order.urgentGrabDurationSeconds}秒`
          : `${Math.ceil(order.urgentGrabDurationSeconds / 60)}分钟`)
      : '',
    createdAtText: formatDateTime(order.createdAt),
    appointmentTimeText: formatAppointmentTime(order)
  }
}

function withAuditText(item) {
  if (!item) return item
  return { ...item, auditStatusText: formatAuditStatus(item.auditStatus) }
}

function withStaffWorkflowText(item) {
  if (!item) return item
  const staffLevel = item.staffLevel || (item.auditStatus === 'approved' ? 'certified' : 'applicant')
  const onboardingStatus = item.onboardingStatus || (item.auditStatus === 'approved' ? 'intern' : 'application_pending')
  const videoAuditStatus = item.videoAuditStatus || 'not_started'
  const promotionStatus = item.promotionStatus || 'none'
  return {
    ...item,
    auditStatusText: formatAuditStatus(item.auditStatus),
    staffLevel,
    staffLevelText: formatStaffLevel(staffLevel),
    onboardingStatus,
    onboardingStatusText: formatOnboardingStatus(onboardingStatus),
    videoAuditStatus,
    videoAuditStatusText: formatVideoAuditStatus(videoAuditStatus),
    promotionStatus,
    promotionStatusText: formatPromotionStatus(promotionStatus)
  }
}

function withIncidentText(item) {
  if (!item) return item
  return { ...item, statusText: formatIncidentStatus(item.status), incidentTypeText: formatIncidentType(item.incidentType) }
}

function withIncidentActionText(item) {
  if (!item) return item
  const detail = item.detail || {}
  const detailParts = []
  if (detail.status) detailParts.push(formatIncidentStatus(detail.status))
  if (detail.refundAmount) detailParts.push(`退款 ¥${detail.refundAmount}`)
  if (detail.deductedAmount) detailParts.push(`扣减 ¥${detail.deductedAmount}`)
  if (detail.couponTemplateId) detailParts.push('优惠券补偿')
  if (detail.closeRemark) detailParts.push(detail.closeRemark)
  if (detail.remark) detailParts.push(detail.remark)
  return { ...item, actionText: formatIncidentAction(item.action), actorRoleText: formatActorRole(item.actorRole), detailText: detailParts.join(' · ') }
}

function withCheckinText(item) {
  if (!item) return item
  return { ...item, eventTypeText: formatCheckinEvent(item.eventType), recordedAtText: formatDateTime(item.recordedAt || item.createdAt || item.serverTime) }
}

const petCareRiskMap = {
  normal: { text: '常规照护', className: 'normal' },
  caution: { text: '需要留意', className: 'caution' },
  high: { text: '高风险照护', className: 'high' }
}

const HIGH_RISK_TAGS = ['护食', '需短牵', '爆冲', '怕噪音', '需喂药', '不可洗澡']

function normalizeServiceTypes(serviceTypes) {
  if (Array.isArray(serviceTypes)) return serviceTypes.map((item) => String(item || '').trim()).filter(Boolean)
  return String(serviceTypes || '').split(',').map((item) => item.trim()).filter(Boolean)
}

function formatServiceTypes(serviceTypes) {
  const labels = { walk: '遛狗服务', feed: '喂养服务', litter: '清理宠物厕所', play: '陪伴玩耍', medicine: '喂药协助', clean: '简单清洁' }
  const types = normalizeServiceTypes(serviceTypes)
  return types.map(type => Object.prototype.hasOwnProperty.call(labels, type) ? labels[type] : '其他服务').join('、') || '上门宠护'
}

function hasWalkService(serviceTypes) {
  return normalizeServiceTypes(serviceTypes).includes('walk')
}

function getRiskInfo(riskLevel) {
  return petCareRiskMap[riskLevel] || petCareRiskMap.normal
}

function getPetSnapshots(order = {}) {
  return Array.isArray(order.petSnapshots) && order.petSnapshots.length ? order.petSnapshots : [order.petSnapshot].filter(Boolean)
}

function compactPetCareText(value) {
  return String(value || '').trim()
}

function buildPetCareSections(pet = {}, serviceTypes = []) {
  const walkingFirst = hasWalkService(serviceTypes)
  const baseSections = [
    { key: 'medicalCareNotes', label: '健康/用药', text: compactPetCareText(pet.medicalCareNotes || pet.healthNotes) },
    { key: 'feedingNotes', label: '喂食', text: compactPetCareText(pet.feedingNotes || pet.favoriteFood) },
    { key: 'toiletNotes', label: '如厕/清洁', text: compactPetCareText(pet.toiletNotes) },
    { key: 'walkingNotes', label: '遛狗', text: compactPetCareText(pet.walkingNotes) },
    { key: 'dislikes', label: '禁忌', text: compactPetCareText(pet.dislikes) },
    { key: 'specialNotes', label: '特殊备注', text: compactPetCareText(pet.specialNotes) },
    { key: 'emergencyContactNote', label: '紧急备注', text: compactPetCareText(pet.emergencyContactNote) }
  ].filter((item) => item.text)
  const priority = walkingFirst
    ? ['walkingNotes', 'dislikes', 'medicalCareNotes', 'feedingNotes', 'toiletNotes', 'emergencyContactNote', 'specialNotes']
    : ['feedingNotes', 'medicalCareNotes', 'toiletNotes', 'dislikes', 'emergencyContactNote', 'walkingNotes', 'specialNotes']
  return baseSections.sort((a, b) => priority.indexOf(a.key) - priority.indexOf(b.key))
}

function buildPetCareSummary(pet = {}, serviceTypes = []) {
  const risk = getRiskInfo(pet.riskLevel)
  const tags = Array.isArray(pet.careTags) ? pet.careTags.filter(Boolean).slice(0, 12) : []
  const sections = buildPetCareSections(pet, serviceTypes)
  const highlights = sections.slice(0, 2).map((item) => `${item.label}：${item.text}`)
  const isHighRisk = pet.riskLevel === 'high' || tags.some((tag) => HIGH_RISK_TAGS.includes(tag))
  return {
    name: pet.name || '宠物',
    riskLevel: pet.riskLevel || 'normal',
    riskLevelText: risk.text,
    riskClass: risk.className,
    tags,
    sections,
    highlights,
    isHighRisk,
    hasCareInfo: tags.length > 0 || sections.length > 0 || pet.riskLevel === 'high' || pet.riskLevel === 'caution',
    text: highlights.join('；') || '暂无特别注意事项'
  }
}

function getCareCompleteness(pet = {}) {
  const checks = [
    { label: '照片', ok: Boolean(pet.avatarFileId || (Array.isArray(pet.beautyPhotos) && pet.beautyPhotos.length)) },
    { label: '品种', ok: Boolean(compactPetCareText(pet.breed)) },
    { label: '体重', ok: Number(pet.weight || 0) > 0 },
    { label: '照护标签', ok: Array.isArray(pet.careTags) && pet.careTags.length > 0 },
    { label: '喂食说明', ok: Boolean(compactPetCareText(pet.feedingNotes || pet.favoriteFood)) },
    { label: '禁忌/害怕', ok: Boolean(compactPetCareText(pet.dislikes)) },
    { label: '紧急备注', ok: Boolean(compactPetCareText(pet.emergencyContactNote)) }
  ]
  const done = checks.filter((item) => item.ok).length
  return {
    score: Math.round(done * 100 / checks.length),
    missing: checks.filter((item) => !item.ok).map((item) => item.label),
    complete: done === checks.length
  }
}

function buildOrderCareCards(order = {}) {
  const serviceTypes = order.serviceTypes || order.serviceType || []
  return getPetSnapshots(order).map((pet) => buildPetCareSummary(pet, serviceTypes))
}

function buildCareContextSnapshot(order = {}) {
  const cards = buildOrderCareCards(order)
  return {
    snapshotText: cards.map((card) => `${card.name}｜${card.riskLevelText}${card.tags.length ? '｜' + card.tags.join('、') : ''}${card.text ? '｜' + card.text : ''}`).join('\n'),
    cards
  }
}

function pageList(result) {
  if (Array.isArray(result)) {
    return { list: result, hasMore: false, page: 1, total: result.length }
  }
  return result
    ? { ...result, list: Array.isArray(result.list) ? result.list : [] }
    : { list: [], hasMore: false, page: 1, total: 0 }
}

module.exports = {
  formatOrderStatus,
  formatAuditStatus,
  formatPaymentStatus,
  formatRefundStatus,
  formatStaffLevel,
  formatOnboardingStatus,
  formatVideoAuditStatus,
  formatPromotionStatus,
  formatIncidentStatus,
  formatPointSource,
  formatActorRole,
  formatIncidentResolutionType,
  formatServiceTypes,
  formatCheckinEvent,
  formatAssignmentSource,
  formatIncidentType,
  formatIncidentAction,
  toBeijingDate,
  parseBeijingDate,
  formatBeijingDate,
  formatBeijingClock,
  formatDateTime,
  formatAppointmentTime,
  withOrderText,
  withAuditText,
  withStaffWorkflowText,
  withIncidentText,
  withIncidentActionText,
  withCheckinText,
  HIGH_RISK_TAGS,
  buildCareContextSnapshot,
  buildOrderCareCards,
  buildPetCareSections,
  buildPetCareSummary,
  getCareCompleteness,
  getPetSnapshots,
  getRiskInfo,
  pageList
}
