import type { ApiProfile } from '../types'
import type { ImageQueueQuota } from './imageRequestQueue'
import { fetchSitePanelData, getSiteKeyAccessError, readSiteSessionToken } from './siteKeys'
import { getSiteImageKeyTag, isSiteOfficialImageProfile } from './siteProfiles'

interface SiteImageQuotaSnapshot {
  userId: number
  usage: { maxConcurrency: number; currentConcurrency?: number }
}

// 每次占用采样最多读取 1000 个 Key，整轮超时或数据不齐时交由队列回退。
const PAGE_SIZE = 100
const MAX_PAGES = 10
// 仅本页内记录同一登录已核实的图片组 Key 标记和账号硬上限，供后续任务遇到临时读取故障时沿用。
let lastSessionTag = ''
const knownLimits = new Map<string, SiteImageQuotaSnapshot>()

/** 只接受 JSON 中可精确表示的整数，避免将缺少的归属或计数当成零。 */
function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value)
}

/** 查询原登录的用户上限与活动数；归属或数据不完整返回 null，查询异常返回 undefined。 */
async function readSiteImageQuota(
  profile: ApiProfile, token: string, signal?: AbortSignal, expectedUserId?: number,
): Promise<SiteImageQuotaSnapshot | null | undefined> {
  if (signal?.aborted) throw new DOMException('账号并发查询已取消', 'AbortError')
  const controller = new AbortController()
  /** 将调用方取消或整轮查询超时传给正在等待的主站请求。 */
  const abort = () => controller.abort()
  signal?.addEventListener('abort', abort, { once: true })
  const timeout = setTimeout(abort, 3000)
  try {
    const account = await fetchSitePanelData(profile, token, 'profile', controller.signal)
    if (!isInteger(account.id) || account.id < 1 || expectedUserId !== undefined && expectedUserId !== account.id ||
      !isInteger(account.concurrency)) return null
    const key = profile.apiKey.trim()
    const seen = new Set<number>()
    let total: number | undefined
    let matched = false
    let currentConcurrency: number | undefined = 0
    for (let page = 1; page <= MAX_PAGES; page++) {
      const data = await fetchSitePanelData(profile, token, { page, pageSize: PAGE_SIZE }, controller.signal)
      if (!Array.isArray(data.items) || data.page !== page || data.page_size !== PAGE_SIZE ||
        !isInteger(data.total) || data.total <= 0 || data.total > MAX_PAGES * PAGE_SIZE ||
        total !== undefined && total !== data.total) return null
      total = data.total
      const pages = Math.ceil(total / PAGE_SIZE)
      if (data.pages !== pages || data.items.length !== Math.min(PAGE_SIZE, total - seen.size)) return null
      for (const item of data.items) {
        if (!item || !isInteger(item.id) || item.id < 1 || seen.has(item.id) || item.user_id !== account.id) return null
        seen.add(item.id)
        if (item.key === key) matched = true
        // 旧版可能省略单个 Key 的活动数；仍可使用已验证的用户上限，但不能把部分和当作总占用。
        const used = item.current_concurrency
        if (used === undefined) currentConcurrency = undefined
        else if (!isInteger(used) || used < 0) return null
        else if (currentConcurrency !== undefined) currentConcurrency += used
      }
      if (page === pages) break
    }
    if (!matched || currentConcurrency !== undefined && !Number.isSafeInteger(currentConcurrency) || controller.signal.aborted ||
      token !== readSiteSessionToken() || getSiteKeyAccessError(profile)) return null
    // 主站约定非正上限为不限并发；即使其他客户端占用超过十槽，本页仍可使用自己的队列。
    const maxConcurrency = account.concurrency > 0 ? account.concurrency : Number.MAX_SAFE_INTEGER
    return { userId: account.id, usage: currentConcurrency === undefined ? { maxConcurrency } : { maxConcurrency, currentConcurrency } }
  } catch {
    if (signal?.aborted) throw new DOMException('账号并发查询已取消', 'AbortError')
    return undefined
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', abort)
  }
}

/** 为本站图片任务核对登录与密钥归属；同一登录读取失败时可沿用已确认的图片组账号硬上限。 */
export async function prepareSiteImageQuota(profile: ApiProfile, signal?: AbortSignal): Promise<ImageQueueQuota | undefined> {
  if (signal?.aborted) throw new DOMException('账号并发查询已取消', 'AbortError')
  const token = readSiteSessionToken()
  const sessionTag = token ? getSiteImageKeyTag('site-quota-session', token) : ''
  if (sessionTag !== lastSessionTag) {
    knownLimits.clear()
    lastSessionTag = sessionTag
  }
  if (!token || getSiteKeyAccessError(profile) || !profile.apiKey.trim() || /[*•…]/.test(profile.apiKey)) return
  const initial = await readSiteImageQuota(profile, token, signal)
  if (signal?.aborted) throw new DOMException('账号并发查询已取消', 'AbortError')
  if (token !== readSiteSessionToken() || getSiteKeyAccessError(profile)) return
  const tag = isSiteOfficialImageProfile(profile) ? profile.siteImageKeyTag : undefined
  const sample = initial === undefined && tag ? knownLimits.get(tag) : initial
  if (!sample) {
    if (tag) knownLimits.delete(tag)
    return
  }
  const userId = sample.userId
  if (tag) knownLimits.set(tag, { userId, usage: { maxConcurrency: sample.usage.maxConcurrency } })
  // 同一批次的首次入队通常紧接归属查询，短时间内只消费一次该快照。
  let first = true
  const sampledAt = Date.now()
  return {
    scope: `${window.location.origin}/user/${userId}`,
    /** 账号变更时作废旧额度；后续刷新同时重新校验归属、上限和其他 Key 的占用。 */
    async read(signal) {
      if (signal.aborted) throw new DOMException('账号并发查询已取消', 'AbortError')
      if (readSiteSessionToken() !== token || getSiteKeyAccessError(profile)) return null
      if (first) {
        first = false
        if (Date.now() - sampledAt < 1000) return sample.usage
      }
      const update = await readSiteImageQuota(profile, token, signal, userId)
      if (signal.aborted) throw new DOMException('账号并发查询已取消', 'AbortError')
      if (tag && sessionTag === lastSessionTag) {
        if (update) knownLimits.set(tag, { userId, usage: { maxConcurrency: update.usage.maxConcurrency } })
        else if (update === null) knownLimits.delete(tag)
      }
      return update?.usage ?? null
    },
  }
}
