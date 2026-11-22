/** 本站用户槽位在转发前拒绝了请求，可由 Agent 图片队列等待后重新入队。 */
export class SiteUserConcurrencyError extends Error {
  /** 保留网关原文与可选的重试等待毫秒数。 */
  constructor(message: string, readonly retryAfterMs?: number) {
    super(message)
    this.name = 'SiteUserConcurrencyError'
  }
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

  const header = response.headers.get('Retry-After')?.trim()
  const delay = header && (/^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now())
  throw new SiteUserConcurrencyError(message, typeof delay === 'number' && !Number.isNaN(delay) ? Math.max(0, delay) : undefined)
}
