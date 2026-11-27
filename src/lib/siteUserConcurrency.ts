/** 图片接口明确要求暂缓后续提交，保留原因及可选的等待时间。 */
export class SiteImageRateLimitError extends Error {
  /** 保存提示和 Retry-After 的等待毫秒数供本页队列读取。 */
  constructor(message: string, readonly retryAfterMs?: number) {
    super(message)
    this.name = new.target.name
  }
}

/** 本站网关在转发前确认用户并发槽已满；Agent 批量工具可安全重新排队。 */
export class SiteUserConcurrencyError extends SiteImageRateLimitError {}

/** 将 HTTP Retry-After 的整数秒或 HTTP 日期转换为毫秒，无效值交由调用者处理。 */
export function getRetryAfterMs(response: Response): number | undefined {
  const header = response.headers.get('Retry-After')?.trim()
  if (!header || !/^\d+$/.test(header) && !/[a-z]{3}/i.test(header)) return
  const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now()
  return Number.isSafeInteger(delay) ? Math.max(0, delay) : undefined
}

/** 只识别本站网关用户槽的结构化拒绝。SSE 必须是首个业务事件，且失败快照未携带输出。 */
export function checkSiteUserSlot(response: Response, payload: unknown, signal: AbortSignal | undefined, stream = false) {
  if (!signal || signal.aborted || !payload || typeof payload !== 'object') return
  const body = payload as Record<string, unknown>
  if (body.scope != null && body.scope !== 'user') return
  let detail = body.error
  if (stream) {
    if (response.status !== 200 || !response.headers.get('Content-Type')?.toLowerCase().includes('text/event-stream')) return
    if (body.type === 'response.failed') {
      if (!body.response || typeof body.response !== 'object') return
      const snapshot = body.response as Record<string, unknown>
      if (snapshot.status !== 'failed' || !Array.isArray(snapshot.output) || snapshot.output.length) return
      detail = snapshot.error
    } else if ((body.type != null && body.type !== 'error') || Object.keys(body).some((key) => key !== 'error' && key !== 'type')) {
      return
    }
  } else if (response.status !== 429 || body.output != null || body.data != null || body.response != null) {
    return
  }
  if (!detail || typeof detail !== 'object') return
  const error = detail as Record<string, unknown>
  const message = 'Concurrency limit exceeded for user, please retry later'
  if (error.message !== message || (error.scope != null && error.scope !== 'user')) return
  if (error.code != null && error.code !== 'gateway_concurrency_limit') return
  if (error.type != null && error.type !== 'rate_limit_error') return
  if (!error.code && error.type !== 'rate_limit_error') return

  throw new SiteUserConcurrencyError(message, getRetryAfterMs(response))
}
