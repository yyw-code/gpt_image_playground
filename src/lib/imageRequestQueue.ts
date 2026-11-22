import { SiteUserConcurrencyError } from './siteUserConcurrency'

interface QueueOptions {
  /** 同页 Grok 与 OpenAI/Agent 分别共享十个槽位，后端仍可施加统一限流。 */
  lane?: 'openai' | 'grok'
  /** 本站 Agent 图片批次共享更小的并发额度，避免一次请求占满个人账户的用户槽。 */
  agentBatch?: boolean
  /** 发送前先持久化该次尝试，失败或在写盘期间取消时不发送。 */
  beforeStart?: () => Promise<void>
  signal?: AbortSignal
  isCancelled?: () => boolean
  onState?: (state: 'queued' | 'running' | 'finished', position: number) => void
}

interface QueueEntry {
  options: QueueOptions
  start: () => Promise<void>
  cancel: () => void
}

const waiting: QueueEntry[] = []
const active = { openai: 0, grok: 0 }
// 每条供应商队列的页面并发上限，跨任务共用，不能绕过服务端配额。
const IMAGE_REQUEST_CONCURRENCY = 10
const AGENT_BATCH_CONCURRENCY = 2
const AGENT_BATCH_RETRY_DELAYS = [2000, 4000]
let activeAgentBatch = 0
let agentBatchResumeAt = 0
let agentBatchTimer: ReturnType<typeof setTimeout> | undefined

/** 更新等待位置并运行有可用槽位的最早请求；Agent 冷却期间仍可调度其他请求。 */
function drainImageQueue() {
  for (const entry of [...waiting]) {
    if (entry.options.signal?.aborted || entry.options.isCancelled?.()) entry.cancel()
  }
  waiting.forEach((entry, index) => entry.options.onState?.('queued', index + 1))
  const index = waiting.findIndex((entry) => {
    const lane = entry.options.lane ?? 'openai'
    return active[lane] < IMAGE_REQUEST_CONCURRENCY &&
      (!entry.options.agentBatch || activeAgentBatch < AGENT_BATCH_CONCURRENCY && Date.now() >= agentBatchResumeAt)
  })
  if (index < 0) return
  const [next] = waiting.splice(index, 1)
  const lane = next.options.lane ?? 'openai'
  active[lane]++
  if (next.options.agentBatch) activeAgentBatch++
  void next.start().finally(() => {
    active[lane]--
    if (next.options.agentBatch) activeAgentBatch--
    drainImageQueue()
  })
  drainImageQueue()
}

/** 将单图请求排队。本站 Agent 批次在网关确认未受理时有限回队，等待期间可取消且不占请求槽位。 */
export function enqueueImageRequest<T>(worker: () => Promise<T>, options: QueueOptions = {}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let retries = 0
    const removeAbortListener = () => options.signal?.removeEventListener('abort', entry.cancel)
    const entry: QueueEntry = {
      options,
      cancel: () => {
        const index = waiting.indexOf(entry)
        if (index < 0) return
        waiting.splice(index, 1)
        removeAbortListener()
        options.onState?.('finished', 0)
        waiting.forEach((item, position) => item.options.onState?.('queued', position + 1))
        reject(new DOMException('任务已取消', 'AbortError'))
      },
      start: async () => {
        removeAbortListener()
        try {
          if (options.beforeStart) {
            await options.beforeStart()
            if (options.signal?.aborted || options.isCancelled?.()) throw new DOMException('任务已取消', 'AbortError')
          }
          options.onState?.('running', 0)
          resolve(await worker())
        } catch (error) {
          const retryDelay = AGENT_BATCH_RETRY_DELAYS[retries]
          if (options.agentBatch && error instanceof SiteUserConcurrencyError && retryDelay !== undefined &&
              !options.signal?.aborted && !options.isCancelled?.()) {
            // 仅重试已被网关拒绝的图片。较长的 Retry-After 交回用户，绝不提前重发。
            const delay = Math.max(retryDelay, error.retryAfterMs ?? 0)
            if (delay <= 60_000) {
              retries++
              agentBatchResumeAt = Math.max(agentBatchResumeAt, Date.now() + delay)
              clearTimeout(agentBatchTimer)
              agentBatchTimer = setTimeout(() => {
                agentBatchResumeAt = 0
                agentBatchTimer = undefined
                drainImageQueue()
              }, agentBatchResumeAt - Date.now())
              waiting.push(entry)
              options.signal?.addEventListener('abort', entry.cancel, { once: true })
              return
            }
          }
          reject(error)
        }
        options.onState?.('finished', 0)
      },
    }
    waiting.push(entry)
    options.signal?.addEventListener('abort', entry.cancel, { once: true })
    drainImageQueue()
  })
}
