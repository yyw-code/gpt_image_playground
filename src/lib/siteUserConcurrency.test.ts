import { describe, expect, it, vi } from 'vitest'
import { getApiErrorMessage, ImageRequestOutcomeUnknownError } from './imageApiShared'
import { readJsonServerSentEvents } from './serverSentEvents'
import { SiteUserConcurrencyError } from './siteUserConcurrency'

const message = 'Concurrency limit exceeded for user, please retry later'
const error = { type: 'rate_limit_error', code: 'gateway_concurrency_limit', message }
const signal = new AbortController().signal

describe('本站 Agent 批量图片的网关拒绝', () => {
  it.each([error, { type: error.type, message }])('识别真实 429 的用户槽错误并读取 Retry-After', async (detail) => {
    const response = Response.json({ error: detail }, { status: 429, headers: { 'Retry-After': '2' } })
    await expect(getApiErrorMessage(response, signal)).rejects.toMatchObject({ name: 'SiteUserConcurrencyError', retryAfterMs: 2000 })
  })

  it.each([
    [503, error], [429, { ...error, message: message.replace('user', 'account') }],
    [429, { ...error, message: 'Image generation concurrency limit exceeded, please retry later' }],
    [429, { ...error, code: 'insufficient_quota' }], [429, { ...error, scope: 'account' }],
    [429, { message }], [429, { ...error, message: message + ' (upstream)' }],
  ] as const)('排除其他状态、配额和并发范围', async (status, detail) => {
    await expect(getApiErrorMessage(Response.json({ error: detail }, { status }), signal)).resolves.toEqual(expect.any(String))
  })

  it('主动停止及关闭识别时保留普通错误', async () => {
    const cancelled = new AbortController()
    cancelled.abort()
    for (const option of [cancelled.signal, undefined]) {
      await expect(getApiErrorMessage(Response.json({ error }, { status: 429 }), option)).resolves.toBe(message)
    }
  })

  it.each(['images', 'responses', 'progress', 'output', 'body', 'wrong-status'] as const)('只接受 HTTP 200 SSE 最早的未受理错误（%s）', async (variant) => {
    const done = { type: 'response.failed', response: { status: 'failed', output: variant === 'output' ? [{ type: 'message' }] : [], error: { code: error.code, message } } }
    const previous = variant === 'progress' ? 'data: {"type":"response.created"}\n\n' : ''
    const item = variant === 'images' ? { error } : done
    const response = new Response(`: PING\n\n${previous}data: ${JSON.stringify(item)}\n\n`, {
      status: variant === 'wrong-status' ? 201 : 200,
      headers: { 'Content-Type': variant === 'body' ? 'application/json' : 'text/event-stream' },
    })
    const reading = readJsonServerSentEvents(response, vi.fn(), { userSlotSignal: signal, isTerminalEvent: () => false })
    if (variant === 'images' || variant === 'responses') await expect(reading).rejects.toBeInstanceOf(SiteUserConcurrencyError)
    else await expect(reading).rejects.toBeInstanceOf(ImageRequestOutcomeUnknownError)
  })
})
