import { SiteImageRateLimitError, SiteUserConcurrencyError } from './siteUserConcurrency'

/** 仅归属已验证的同站用户和密钥共用 scope。read 查询用户上限与全账号活动请求快照。 */
export interface ImageQueueQuota {
  scope: string
  read: (signal: AbortSignal) => Promise<{ maxConcurrency: number; currentConcurrency?: number } | null>
}

interface QueueOptions {
  lane?: 'openai' | 'grok'
  /** 本站 Agent 批量工具允许在用户槽明确拒收后退避重试。 */
  agentBatch?: boolean
  /** 本站官方图片组在任何图片入口使用同账号额度，首次查询失败时共享两个槽。 */
  officialImageGroup?: boolean
  accountQuota?: ImageQueueQuota
  /** 发送前先持久化该次尝试，失败或在写盘期间取消时不发送。 */
  beforeStart?: () => Promise<void>
  signal?: AbortSignal
  isCancelled?: () => boolean
  onState?: (state: 'queued' | 'running' | 'finished', position: number) => void
}

interface BatchAccount {
  active: number
  inFlight: number
  /** 同一账号最近一次确认的硬上限，查询临时不可用时继续约束后续图片。 */
  maxConcurrency: number
  capacity: number
  learnedLimit: number
  successes: number
  refusalGeneration: number
  resumeAt: number
  refreshAt: number
  reading?: AbortController
}

interface QueueEntry {
  options: QueueOptions
  account?: BatchAccount
  position: number
  start: () => Promise<void>
  cancel: () => void
}

const waiting: QueueEntry[] = []
const active = { openai: 0, grok: 0 }
// 已核实账号按 scope 合并；未识别的官方组与普通 Agent 批次各自共享回退容量。
const unknownImageGroup = Symbol('unknown-image-group')
const accounts = new Map<string | typeof unknownImageGroup | undefined, BatchAccount>()
const IMAGE_REQUEST_CONCURRENCY = 10
const RETRY_DELAYS = [2000, 4000]
const QUOTA_POLL_MS = 5000
const QUOTA_TIMEOUT_MS = 3000
let wakeTimer: ReturnType<typeof setTimeout> | undefined

/** 每个账号同时只发一次查询；占用快照过期时只解除外部占用估算，保留该账号最近核实的硬上限。 */
async function refreshAccountQuota(account: BatchAccount, quota: ImageQueueQuota) {
  const controller = new AbortController()
  account.reading = controller
  const timer = setTimeout(() => controller.abort(), QUOTA_TIMEOUT_MS)
  try {
    const interrupted = new Promise<null>((resolve) => {
      controller.signal.addEventListener('abort', () => resolve(null), { once: true })
    })
    const snapshot = await Promise.race([Promise.resolve().then(() => quota.read(controller.signal)), interrupted])
    account.capacity = account.maxConcurrency
    if (snapshot && Number.isSafeInteger(snapshot.maxConcurrency) && snapshot.maxConcurrency > 0) {
      account.maxConcurrency = Math.min(IMAGE_REQUEST_CONCURRENCY, snapshot.maxConcurrency)
      // 本页已派发的图片可能已计入读数，只扣除估算的外部占用。
      const used = snapshot.currentConcurrency
      const external = used !== undefined && Number.isSafeInteger(used) ? Math.max(0, used - account.inFlight) : 0
      account.capacity = Math.max(0, Math.min(IMAGE_REQUEST_CONCURRENCY, snapshot.maxConcurrency - external))
    }
  } catch {
    account.capacity = account.maxConcurrency
  } finally {
    clearTimeout(timer)
    account.reading = undefined
    account.refreshAt = Date.now() + QUOTA_POLL_MS
    drainImageQueue()
  }
}

/** 按序分配页面和账号槽位；不同账号独立等待快照或退避，空闲账号仅保留至限流结束。 */
function drainImageQueue() {
  clearTimeout(wakeTimer)
  let nextWakeAt = Infinity
  for (const entry of [...waiting]) {
    if (entry.options.signal?.aborted || entry.options.isCancelled?.()) entry.cancel()
  }
  for (const [scope, account] of accounts) {
    if (!account.active && !waiting.some((entry) => entry.account === account)) {
      if (Date.now() < account.resumeAt) {
        nextWakeAt = Math.min(nextWakeAt, account.resumeAt)
        continue
      }
      accounts.delete(scope)
      account.reading?.abort()
    }
  }
  for (const entry of [...waiting]) {
    // 前一项的回调可能同步取消其他任务；快照中的已移除项不再执行。
    const index = waiting.indexOf(entry)
    if (index < 0) continue
    const lane = entry.options.lane ?? 'openai'
    if (active[lane] >= IMAGE_REQUEST_CONCURRENCY) continue
    const account = entry.account
    if (account) {
      if (Date.now() < account.resumeAt) {
        nextWakeAt = Math.min(nextWakeAt, account.resumeAt)
        continue
      }
      const quota = entry.options.accountQuota
      if (quota && !account.reading && Date.now() >= account.refreshAt) void refreshAccountQuota(account, quota)
      if (account.reading) continue
      if (account.active >= Math.min(account.capacity, account.learnedLimit)) {
        if (quota) nextWakeAt = Math.min(nextWakeAt, account.refreshAt)
        continue
      }
      account.active++
    }
    waiting.splice(index, 1)
    entry.position = 0
    active[lane]++
    void entry.start().finally(() => {
      active[lane]--
      if (account) account.active--
      drainImageQueue()
    })
  }
  waiting.forEach((entry, index) => {
    if (entry.position === index + 1) return
    entry.position = index + 1
    entry.options.onState?.('queued', entry.position)
  })
  if (Number.isFinite(nextWakeAt)) wakeTimer = setTimeout(drainImageQueue, Math.min(2_147_483_647, Math.max(0, nextWakeAt - Date.now())))
}

/** 为单图分配页面与账号槽；临时限流暂停后续提交，仅 Agent 收到明确的转发前拒绝时重发。 */
export function enqueueImageRequest<T>(worker: () => Promise<T>, options: QueueOptions & {
  /** 部分接口会用正常返回值承载单图错误，只有实际成功的结果允许调高窗口。 */
  isSuccessful?: (result: T) => boolean
} = {}): Promise<T> {
  let account: BatchAccount | undefined
  if (options.agentBatch || options.officialImageGroup) {
    const scope = options.accountQuota?.scope ?? (options.officialImageGroup ? unknownImageGroup : undefined)
    account = accounts.get(scope)
    if (!account) {
      const initialCapacity = options.officialImageGroup ? 2 : IMAGE_REQUEST_CONCURRENCY
      account = {
        active: 0, inFlight: 0, maxConcurrency: initialCapacity,
        capacity: initialCapacity, learnedLimit: IMAGE_REQUEST_CONCURRENCY,
        successes: 0, refusalGeneration: 0, resumeAt: 0, refreshAt: 0,
      }
      accounts.set(scope, account)
    }
  }
  return new Promise<T>((resolve, reject) => {
    let retries = 0
    const onAbort = () => {
      entry.cancel()
      drainImageQueue()
    }
    const removeAbortListener = () => options.signal?.removeEventListener('abort', onAbort)
    const entry: QueueEntry = {
      options, account, position: 0,
      cancel: () => {
        const index = waiting.indexOf(entry)
        if (index < 0) return
        waiting.splice(index, 1)
        removeAbortListener()
        options.onState?.('finished', 0)
        reject(new DOMException('任务已取消', 'AbortError'))
      },
      start: async () => {
        removeAbortListener()
        const generation = account?.refusalGeneration
        let sent = false
        try {
          if (options.beforeStart) {
            await options.beforeStart()
            if (options.signal?.aborted || options.isCancelled?.()) throw new DOMException('任务已取消', 'AbortError')
          }
          options.onState?.('running', 0)
          sent = true
          if (account) account.inFlight++
          const result = await worker()
          if (account && account.learnedLimit < IMAGE_REQUEST_CONCURRENCY &&
              generation === account.refusalGeneration && (options.isSuccessful?.(result) ?? true) &&
              ++account.successes >= account.learnedLimit) {
            account.learnedLimit++
            account.successes = 0
          }
          resolve(result)
        } catch (error) {
          if (sent && account && options.officialImageGroup && error instanceof SiteImageRateLimitError) {
            account.resumeAt = Math.max(account.resumeAt, Date.now() + (error.retryAfterMs ?? RETRY_DELAYS[0]))
          }
          if (sent && account && error instanceof SiteUserConcurrencyError && !options.signal?.aborted && !options.isCancelled?.()) {
            if (generation === account.refusalGeneration) {
              account.learnedLimit = Math.max(1, Math.floor(Math.min(account.learnedLimit, account.active) / 2))
              account.successes = 0
              account.refusalGeneration++
            }
            const delay = Math.max(RETRY_DELAYS[retries] ?? 0, error.retryAfterMs ?? 0)
            if (options.agentBatch && retries < RETRY_DELAYS.length && delay <= 60_000) {
              retries++
              account.resumeAt = Math.max(account.resumeAt, Date.now() + delay)
              waiting.push(entry)
              options.signal?.addEventListener('abort', onAbort, { once: true })
              return
            }
          }
          reject(error)
        } finally {
          if (account && sent) account.inFlight--
        }
        options.onState?.('finished', 0)
      },
    }
    waiting.push(entry)
    options.signal?.addEventListener('abort', onAbort, { once: true })
    drainImageQueue()
  })
}
