import { checkSiteUserSlot } from './siteUserConcurrency'
import { ImageRequestOutcomeUnknownError, readImageTransport } from './imageApiShared'

export interface ReadJsonServerSentEventsOptions {
  signals?: Array<AbortSignal | undefined>
  /** 仅本站 Agent 图片批次提供，用来鉴别首个数据事件中的用户槽拒绝。 */
  userSlotSignal?: AbortSignal
  /** 用于区分读取期间的调用者主动取消和请求自身超时。 */
  callerSignal?: AbortSignal
  formatErrorMessage?: (message: string) => string
  getEventErrorMessage?: (event: Record<string, unknown>) => string | null
  /** JSON 事件处理完成后判断是否已到协议终态，随后释放连接。 */
  isTerminalEvent?: (event: Record<string, unknown>) => boolean
}

export function isEventStreamResponse(response: Response): boolean {
  return response.headers.get('Content-Type')?.toLowerCase().includes('text/event-stream') ?? false
}

/** 合并当前事件的数据行，可为流读取器保留协议结束标记。 */
export function parseServerSentEventBlock(block: string, includeDone = false): string | null {
  const dataLines: string[] = []
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue
    if (!line.startsWith('data:')) continue
    dataLines.push(line.slice(5).replace(/^ /, ''))
  }

  const data = dataLines.join('\n').trim()
  if (!data || (!includeDone && data === '[DONE]')) return null
  return data
}

export function throwIfAborted(...signals: Array<AbortSignal | undefined>) {
  const signal = signals.find((signal) => signal?.aborted)
  if (!signal) return
  throw signal.reason instanceof Error ? signal.reason : new DOMException('请求已停止', 'AbortError')
}

/** 按序交付 JSON 事件，收到协议终态便释放响应体，主动中止及协议错误向调用方传播。 */
export async function readJsonServerSentEvents(
  response: Response,
  onEvent: (event: Record<string, unknown>) => void | Promise<void>,
  options: ReadJsonServerSentEventsOptions = {},
): Promise<void> {
  if (!response.body) throw new Error('接口未返回可读取的流式响应')

  const signals = options.signals ?? []
  /** 读取时的本地超时可能已经送达服务端，主动取消使用调用者自身的中止原因。 */
  const checkAbort = () => {
    if (options.userSlotSignal?.aborted && !options.callerSignal?.aborted) {
      const reason = options.userSlotSignal.reason
      throw new ImageRequestOutcomeUnknownError(reason instanceof Error ? reason.message : '图片响应超时')
    }
    throwIfAborted(...signals)
  }
  checkAbort()
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let hasDataLine = false
  const cancelReader = () => {
    void reader.cancel().catch(() => undefined)
  }
  for (const signal of signals) signal?.addEventListener('abort', cancelReader, { once: true })

  /** 返回 true 表示当前块已结束整条流。 */
  const processBlock = async (block: string) => {
    const firstData = !hasDataLine
    if (block.split(/\r?\n/).some((line) => line.startsWith('data:'))) hasDataLine = true
    const data = parseServerSentEventBlock(block, true)
    if (data === '[DONE]') return true
    if (!data) return

    let event: unknown
    try {
      event = JSON.parse(data)
    } catch {
      throw new Error(options.formatErrorMessage?.(data) ?? data)
    }
    if (!event || typeof event !== 'object' || Array.isArray(event)) return

    if (firstData) checkSiteUserSlot(response, event, options.userSlotSignal, true)
    const errorMessage = options.getEventErrorMessage?.(event as Record<string, unknown>)
    if (errorMessage) throw new Error(errorMessage)

    checkAbort()
    await onEvent(event as Record<string, unknown>)
    checkAbort()
    return options.isTerminalEvent?.(event as Record<string, unknown>)
  }

  try {
    while (true) {
      checkAbort()
      const { value, done } = await readImageTransport(reader.read(), options.userSlotSignal, options.callerSignal)
      checkAbort()
      if (done) break
      buffer += decoder.decode(value, { stream: true })

      let separatorIndex = buffer.search(/\r?\n\r?\n/)
      while (separatorIndex >= 0) {
        const block = buffer.slice(0, separatorIndex)
        const separator = buffer.match(/\r?\n\r?\n/)?.[0] ?? '\n\n'
        buffer = buffer.slice(separatorIndex + separator.length)
        if (await processBlock(block)) return
        separatorIndex = buffer.search(/\r?\n\r?\n/)
      }
    }

    buffer += decoder.decode()
    checkAbort()
    if (buffer.trim() && await processBlock(buffer)) return
    if (options.userSlotSignal && options.isTerminalEvent) throw new ImageRequestOutcomeUnknownError('连接已结束，未收到完整的图片结果。')
    if (!hasDataLine) {
      const message = '未从流式响应中解析到有效的 data 事件'
      throw new Error(options.formatErrorMessage?.(message) ?? message)
    }
  } finally {
    for (const signal of signals) signal?.removeEventListener('abort', cancelReader)
    cancelReader()
    reader.releaseLock()
  }
}
