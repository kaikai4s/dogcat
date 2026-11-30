const { normalizeCardStyle } = require('../utils/profileCardStyle')

module.exports = function createService({
  db,
  formatWeeklyScheduleText,
  hasCoordinate,
  getBookingPoint,
  isAdminDeletedOrder,
  normalizeStaffWorkflow,
  normalizeWeeklySchedule,
  safeFileId,
  safeText
}) {
  async function getStaffProfileByOpenid(openid) {
    const res = await db.collection('staff_profiles').where({ openid }).limit(1).get()
    return normalizeStaffWorkflow(res.data[0] || null)
  }

  async function getCompletedStaffOrders(staffOpenid, limit = 0) {
    const list = []
    let offset = 0
    const pageSize = limit > 0 ? Math.min(limit, 100) : 100
    while (true) {
      const res = await db.collection('orders').where({ staffOpenid, status: 'completed' }).orderBy('completedAt', 'desc').orderBy('_id', 'asc').skip(offset).limit(pageSize).get()
      const page = (res.data || []).filter((order) => !isAdminDeletedOrder(order) &&
        order.paymentStatus !== 'refunded' && order.refundStatus !== 'full_refunded' && !order.completionRewardsRevokedAt &&
        !(Number(order.payAmount) > 0 && Math.round(Number(order.refundedAmount || 0) * 100) >= Math.round(Number(order.payAmount) * 100)))
      list.push(...page)
      if (limit > 0 && list.length >= limit) return list.slice(0, limit)
      if ((res.data || []).length < pageSize) return list
      offset += pageSize
    }
  }

  function splitServiceAreas(value) {
    return String(value || '')
      .split(/[、,，\s\n]+/)
      .map((item) => item.trim())
      .filter(Boolean)
  }

  function maskStaffName(value) {
    const name = String(value || '').trim()
    if (!name) return '认证宠托师'
    return name.length <= 1 ? `${name}宠托师` : `${name.slice(0, 1)}* 宠托师`
  }

  function sitterDisplayName(profile) {
    const nickname = String(profile.nickname || '').trim()
    return nickname || maskStaffName(profile.realName)
  }

  function maskServiceAddress(value) {
    const text = String(value || '').trim()
    if (!text) return ''
    const pattern = /(\d+[-—_号栋幢弄室单元层楼A-Za-z0-9]+.*$)/
    if (pattern.test(text)) {
      return text.replace(pattern, '***')
    }
    if (text.length > 10) {
      return `${text.slice(0, 6)}***`
    }
    return text
  }

  function resolvePublicAddress(profile) {
    if (!profile) return ''
    const pub = safeText(profile.publicServiceAddress).trim()
    if (pub) return pub
    const raw = safeText(profile.serviceAddress).trim()
    if (raw) return maskServiceAddress(raw)
    const city = safeText(profile.serviceCity).trim()
    const areas = splitServiceAreas(profile.serviceAreas)
    if (city && areas.length) return `${city} ${areas[0]}`
    return city || ''
  }

  function toPublicSitter(profile) {
    const normalized = normalizeStaffWorkflow(profile)
    const isIntern = normalized && normalized.staffLevel === 'intern'
    const staffLevel = (normalized && normalized.staffLevel) || 'certified'
    const staffLevelText = isIntern ? '实习宠托师' : '认证宠托师'
    const areaTags = splitServiceAreas(profile.serviceAreas)
    const radius = Math.max(getBookingPoint(profile).radiusKm, 1)
    const hasLoc = hasCoordinate(profile.serviceLatitude, profile.serviceLongitude) && Boolean(profile.serviceAddress)
    const verifiedServiceTags = []
    if (profile.auditStatus === 'approved') verifiedServiceTags.push('入驻审核已通过')
    if (profile.quizPassedAt) verifiedServiceTags.push('基础考核已通过')
    if (profile.videoAuditStatus === 'approved') verifiedServiceTags.push('实操视频已审核')
    const defaultTags = isIntern ? verifiedServiceTags : ['已实名', '平台审核', '可上门']
    const publicAddress = resolvePublicAddress(profile)
    return {
      _id: profile._id,
      gender: ['male', 'female'].includes(profile.gender) ? profile.gender : '',
      displayName: sitterDisplayName(profile),
      avatarUrl: safeFileId(profile.avatarUrl) || safeText(profile.avatarUrl),
      profileBackgroundFileId: safeFileId(profile.profileBackgroundFileId),
      profileIntro: safeText(profile.profileIntro).trim(),
      ...normalizeCardStyle(profile),
      serviceCity: profile.serviceCity || '服务城市待完善',
      serviceAreas: profile.serviceAreas || '',
      serviceAddress: publicAddress,
      publicServiceAddress: safeText(profile.publicServiceAddress).trim(),
      serviceRadiusKm: radius,
      hasServiceAddress: hasLoc,
      acceptDirectOrders: profile.acceptDirectOrders !== false && profile.publicBookingNeedsConfirmation !== true,
      publicMapEnabled: profile.publicMapEnabled === true,
      publicServiceCommunityName: profile.publicMapEnabled === true ? safeText(profile.publicServiceCommunityName) : '',
      weeklySchedule: normalizeWeeklySchedule(profile.weeklySchedule),
      weeklyScheduleText: formatWeeklyScheduleText(profile.weeklySchedule),
      bookableUntilDate: safeText(profile.bookableUntilDate).trim(),
      rejectUnvaccinatedPets: profile.rejectUnvaccinatedPets === true,
      vaccineServicePolicyText: profile.rejectUnvaccinatedPets === true ? '仅服务已接种认证宠物' : '可服务未认证宠物',
      areaTags,
      publicTags: defaultTags,
      verifiedServiceTags,
      staffLevel,
      staffLevelText,
      isIntern,
      serviceSummary: areaTags.length ? `可服务：${areaTags.slice(0, 4).join('、')}` : '服务区域待完善',
      ratingAverage: Number(profile.ratingAverage || 0),
      reviewCount: Number(profile.reviewCount || 0),
      ratingUpdatedAt: profile.ratingUpdatedAt || '',
      isFeatured: profile.isFeatured === true,
      featuredAt: profile.featuredAt || '',
      createdAt: profile.createdAt || '',
      updatedAt: profile.updatedAt || profile.createdAt || ''
    }
  }

  async function withSitterUserProfile(profile) {
    const res = await db.collection('users').where({ openid: profile.openid }).limit(1).get()
    const user = res.data[0] || {}
    return {
      ...profile,
      nickname: user.nickname || profile.nickname || '',
      avatarUrl: user.avatarUrl || profile.avatarUrl || ''
    }
  }

  async function batchWithSitterUserProfiles(profiles = []) {
    if (!Array.isArray(profiles) || !profiles.length) return []
    const openids = [...new Set(profiles.map((p) => p && p.openid).filter(Boolean))]
    if (!openids.length) return profiles

    const userMap = {}
    const chunks = []
    for (let i = 0; i < openids.length; i += 100) {
      chunks.push(openids.slice(i, i + 100))
    }
    try {
      for (const batch of chunks) {
        const userRes = await db.collection('users').where({
          openid: db.command.in(batch)
        }).limit(batch.length).get()
        const users = userRes.data || []
        users.forEach((user) => {
          if (user && user.openid) {
            userMap[user.openid] = user
          }
        })
      }
    } catch (err) {
      for (const openid of openids) {
        try {
          const res = await db.collection('users').where({ openid }).limit(1).get()
          if (res.data && res.data[0]) userMap[openid] = res.data[0]
        } catch (_) {}
      }
    }

    return profiles.map((profile) => {
      const user = userMap[profile.openid] || {}
      return {
        ...profile,
        nickname: user.nickname || profile.nickname || '',
        avatarUrl: user.avatarUrl || profile.avatarUrl || ''
      }
    })
  }

  return {
    getStaffProfileByOpenid,
    getCompletedStaffOrders,
    splitServiceAreas,
    maskStaffName,
    maskServiceAddress,
    resolvePublicAddress,
    sitterDisplayName,
    toPublicSitter,
    withSitterUserProfile,
    batchWithSitterUserProfiles
  }
}
