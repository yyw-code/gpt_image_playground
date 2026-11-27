import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_PARAMS } from '../types'
import { createDefaultOpenAIProfile, normalizeSettings } from './apiProfiles'
import { callImageApi } from './api'
import { callAgentResponsesApi, callBatchImageSingle } from './agentApi'
import { getSiteImageKeyTag, setSiteConnection } from './siteProfiles'
import { enqueueImageRequest } from './imageRequestQueue'

vi.mock('./siteMode', () => ({ IS_SITE_MODE: true }))

const profile = createDefaultOpenAIProfile({ baseUrl: 'https://queue.example/v1', apiKey: 'test-key', codexCli: false, streamImages: false, timeout: 60 })
setSiteConnection(profile)

/** 返回离线图片响应，同时兼容 Images 与 Responses，避免真实请求和费用。 */
function response() {
  return new Response(JSON.stringify({ data: [{ b64_json: 'aW1hZ2U=' }], output: [{ type: 'image_generation_call', result: 'aW1hZ2U=' }] }), { headers: { 'Content-Type': 'application/json' } })
}

let releaseOccupied!: () => void
let occupied: Promise<void>[] = []

// 真实占用十槽队列中的九个槽位，验证各协议在最后一个槽位饱和后的等待行为。
beforeEach(() => {
  const gate = new Promise<void>((resolve) => { releaseOccupied = resolve })
  occupied = Array.from({ length: 9 }, () => enqueueImageRequest(() => gate))
})

it('无法取得主站额度时图片组画廊十张与 Agent 原生图共用两槽，取消等待项不发送', async () => {
  releaseOccupied()
  await Promise.all(occupied)
  const siteUrl = 'https://northbytehub.52ym.xyz/v1'
  const image = { ...profile, baseUrl: siteUrl, siteImageKeyTag: getSiteImageKeyTag(siteUrl, profile.apiKey) }
  setSiteConnection(image)
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { await gate; return response() })
  const settings = normalizeSettings({ profiles: [image], agentApiConfigMode: 'native' })
  const agent = callAgentResponsesApi({ profile: { ...image, apiMode: 'responses' }, params: DEFAULT_PARAMS, input: 'agent', settings })
  const cancelled = new AbortController()
  const gallery = callImageApi({ settings, inputImageDataUrls: [], prompt: 'cat', params: { ...DEFAULT_PARAMS, n: 10 }, signal: cancelled.signal })
  try {
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    cancelled.abort()
  } finally {
    release()
    await Promise.allSettled([agent, gallery])
    setSiteConnection(profile)
  }
  expect(fetchMock).toHaveBeenCalledTimes(2)
})

it.each(['原生 Responses', '混合 Images', '混合 Responses'] as const)('%s 只有用户槽明确拒绝才等待并再次发出同一请求', async (route) => {
  vi.useFakeTimers()
  const detail = { type: 'rate_limit_error', code: 'gateway_concurrency_limit', message: 'Concurrency limit exceeded for user, please retry later' }
  const rejection = route === '混合 Images' ? Response.json({ error: detail }, { status: 429 }) : new Response(
    `: PING\n\ndata: ${JSON.stringify({ type: 'response.failed', response: { status: 'failed', output: [], error: detail } })}\n\n`,
    { headers: { 'Content-Type': 'text/event-stream' } },
  )
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(rejection).mockResolvedValueOnce(response())
  const imageProfile = { ...profile, apiMode: route === '混合 Images' ? 'images' as const : 'responses' as const, streamImages: true }
  const pending = route === '原生 Responses'
    ? callBatchImageSingle({ profile: imageProfile, params: DEFAULT_PARAMS, prompt: 'cat', batchItemId: 'one', referenceImageDataUrls: [] })
    : callImageApi({ settings: normalizeSettings({ profiles: [imageProfile] }), agentBatch: true, params: DEFAULT_PARAMS, inputImageDataUrls: [], prompt: 'cat' })
  await vi.advanceTimersByTimeAsync(1999)
  expect(fetchMock).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(1)
  const result = await pending
  expect('images' in result ? result.images.length : Boolean(result.image)).toBeTruthy()
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(fetchMock.mock.calls[0][1]?.body).toBe(fetchMock.mock.calls[1][1]?.body)
})

it('原生批量一张图落盘后立即让下一项进槽，网关可一直保活', async () => {
  const cancelled = vi.fn()
  const stream = new ReadableStream({
    start(controller) {
      const item = { type: 'image_generation_call', id: 'one', status: 'completed', result: 'YWJj' }
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: 'response.output_item.done', item })}\n\n`))
    },
    cancel: cancelled,
  })
  const fetchMock = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }))
    .mockResolvedValueOnce(response())
  const opts = { profile: { ...profile, apiMode: 'responses' as const, streamImages: true }, params: DEFAULT_PARAMS, prompt: 'cat', referenceImageDataUrls: [] }
  const caller = new AbortController()
  let finish!: () => void
  const disk = new Promise<void>((resolve) => { finish = resolve })
  const save = vi.fn(async () => { await disk; return true })
  const first = callBatchImageSingle({ ...opts, batchItemId: 'first', signal: caller.signal, onImageToolCompleted: save })
  const next = callBatchImageSingle({ ...opts, batchItemId: 'next' })
  try {
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce())
    expect(fetchMock).toHaveBeenCalledTimes(1)
    finish()
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    expect(cancelled).toHaveBeenCalledOnce()
    expect((await first).image?.toolCallId).toBe('one')
    expect((await next).image).toBeTruthy()
  } finally {
    finish()
    caller.abort()
    await Promise.allSettled([first, next])
  }
})

it('原生批量已交付预览时保留之后的 SSE 用户槽错误且只请求一次', async () => {
  const message = 'Concurrency limit exceeded for user, please retry later'
  const events = [
    { type: 'response.image_generation_call.partial_image', partial_image_b64: 'YWJj' },
    { type: 'response.failed', response: { status: 'failed', output: [], error: { code: 'gateway_concurrency_limit', message } } },
  ]
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } },
  ))
  const onPartialImage = vi.fn()
  const result = await callBatchImageSingle({ profile: { ...profile, apiMode: 'responses', streamImages: true }, params: DEFAULT_PARAMS, prompt: 'cat', batchItemId: 'one', referenceImageDataUrls: [], onPartialImage })
  expect(result.error).toContain(message)
  expect(onPartialImage).toHaveBeenCalledOnce()
  expect(fetchMock).toHaveBeenCalledOnce()
})

afterEach(async () => {
  releaseOccupied()
  await Promise.all(occupied)
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe.each(['原生 Responses', '混合 Images', '混合 Responses'] as const)('%s 的结果待确认标记', (route) => {
  it.each(['连接断开', 'JSON 断流', 'SSE 断流', '只收到预览就 EOF', '请求超时', '流读取超时', '上游明确拒绝', '主动取消', '流读取主动取消'] as const)('%s 时只发送一次', async (failure) => {
    const caller = new AbortController()
    const responses = route !== '混合 Images'
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
      if (failure === '连接断开') throw new TypeError('offline')
      if (failure === '上游明确拒绝') return Response.json({ error: { message: 'network timeout in policy name' } }, { status: 400 })
      if (failure === '请求超时' || failure === '主动取消') {
        if (failure === '主动取消') queueMicrotask(() => caller.abort())
        return new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true }))
      }
      const preview = responses ? { type: 'response.image_generation_call.partial_image', partial_image_b64: 'YWJj' } : { type: 'image_generation.partial_image', b64_json: 'YWJj' }
      return new Response(new ReadableStream({
        start(controller) {
          if (failure === '流读取主动取消' || failure === '流读取超时') {
            controller.enqueue(new TextEncoder().encode(': PING\n\n'))
            if (failure === '流读取主动取消') setTimeout(() => caller.abort(), 10)
          } else if (failure === '只收到预览就 EOF') {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(preview)}\n\n`))
            controller.close()
          } else controller.error(new TypeError('读取传输中断'))
        },
      }), { headers: { 'Content-Type': failure === 'JSON 断流' ? 'application/json' : 'text/event-stream' } })
    })
    const imageProfile = { ...profile, apiMode: responses ? 'responses' as const : 'images' as const, streamImages: true, timeout: 0.1 }
    const unknown = failure !== '上游明确拒绝' && failure !== '主动取消' && failure !== '流读取主动取消'
    if (route === '原生 Responses') {
      const result = await callBatchImageSingle({ profile: imageProfile, params: DEFAULT_PARAMS, prompt: 'cat', signal: caller.signal, batchItemId: 'one', referenceImageDataUrls: [] })
      expect(result.error).toBeTruthy()
      expect(Boolean(result.resultUnknown)).toBe(unknown)
    } else {
      const error = await callImageApi({ settings: normalizeSettings({ profiles: [imageProfile] }), agentBatch: true, params: DEFAULT_PARAMS, inputImageDataUrls: [], signal: caller.signal, prompt: 'cat' }).catch((err: Error) => err)
      expect(error).toBeInstanceOf(Error)
      expect(error instanceof Error && error.name === 'ImageRequestOutcomeUnknownError').toBe(unknown)
    }
    expect(fetchMock).toHaveBeenCalledOnce()
  })
})

it.each(['原生', '混合'] as const)('本站%s Responses 收到完整图项后仅 EOF 仍只交付一次', async (route) => {
  const item = { type: 'response.output_item.done', item: { id: 'final', type: 'image_generation_call', result: 'YWJj' } }
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
    `data: ${JSON.stringify(item)}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } },
  ))
  const imageProfile = { ...profile, apiMode: 'responses' as const, streamImages: true }
  const saved = vi.fn()
  if (route === '原生') {
    const result = await callBatchImageSingle({ profile: imageProfile, params: DEFAULT_PARAMS, batchItemId: 'one', referenceImageDataUrls: [], prompt: 'cat', onImageToolCompleted: saved })
    expect(result.error).toBeNull()
    expect(result.resultUnknown).toBeUndefined()
    expect(result.image?.dataUrl).toBe('data:image/png;base64,YWJj')
  } else {
    const result = await callImageApi({ settings: normalizeSettings({ profiles: [imageProfile] }), agentBatch: true, params: DEFAULT_PARAMS, inputImageDataUrls: [], prompt: 'cat', onImageResult: saved })
    expect(result.images).toEqual(['data:image/png;base64,YWJj'])
  }
  expect(saved).toHaveBeenCalledOnce()
  expect(fetchMock).toHaveBeenCalledOnce()
})

it.each([true, false])('混合批次逐图落盘后才能结束保持打开的 Responses 流，确认=%s', async (confirmed) => {
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const cancel = vi.fn()
  const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller }, cancel })
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }))
  const imageProfile = { ...profile, apiMode: 'responses' as const, streamImages: true }
  let confirm!: (saved: boolean) => void
  const commitBatchResult = vi.fn(() => new Promise<boolean>((resolve) => { confirm = resolve }))
  const item = { type: 'image_generation_call', id: 'single', status: 'completed', result: 'YWJj' }
  const send = (event: object) => stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
  const pending = callImageApi({ settings: normalizeSettings({ profiles: [imageProfile] }), agentBatch: true,
    params: DEFAULT_PARAMS, inputImageDataUrls: [], prompt: 'cat', commitBatchResult })
  try {
    send({ type: 'response.image_generation_call.partial_image', partial_image_b64: 'YWJj' })
    send({ type: 'response.output_item.done', item: { ...item, id: 'incomplete', status: 'incomplete' } })
    send({ type: 'response.output_item.done', item })
    await vi.waitFor(() => expect(commitBatchResult).toHaveBeenCalledOnce(), { timeout: 500 })
    expect(cancel).not.toHaveBeenCalled()
    confirm(confirmed)
    if (!confirmed) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(cancel).not.toHaveBeenCalled()
      send({ type: 'response.completed', response: { status: 'completed', output: [item] } })
    }
    expect((await pending).images).toEqual(['data:image/png;base64,YWJj'])
    expect(cancel).toHaveBeenCalledOnce()
    expect(fetchMock).toHaveBeenCalledOnce()
  } finally {
    try { stream.close() } catch { /* 接口已经随成功落盘关闭。 */ }
    await pending.catch(() => undefined)
  }
})

it('原生批次只有文字项完成后断流，图片仍待确认', async () => {
  const item = { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '正在生成' }] } }
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
    `data: ${JSON.stringify(item)}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } },
  ))
  const result = await callBatchImageSingle({ profile: { ...profile, apiMode: 'responses', streamImages: true }, params: DEFAULT_PARAMS, batchItemId: 'one', prompt: 'cat', referenceImageDataUrls: [] })
  expect(result.resultUnknown).toBe(true)
  expect(fetchMock).toHaveBeenCalledOnce()
})

it('多图 Images、其他任务的 Responses 和 Agent 单图工具共享十槽队列，饱和后 FIFO 等待', async () => {
  let release!: (value: Response) => void
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve })).mockImplementation(async () => response())
  const events = vi.fn()
  const images = callImageApi({ settings: normalizeSettings({ profiles: [profile] }), prompt: 'first', params: { ...DEFAULT_PARAMS, n: 2 }, inputImageDataUrls: [], onRequestState: events })
  const responsesProfile = { ...profile, apiMode: 'responses' as const }
  const responses = callImageApi({ settings: normalizeSettings({ profiles: [responsesProfile] }), prompt: 'second', params: DEFAULT_PARAMS, inputImageDataUrls: [] })
  const agent = callBatchImageSingle({ profile: responsesProfile, params: DEFAULT_PARAMS, batchItemId: 'agent', prompt: 'third', referenceImageDataUrls: [] })
  expect(fetchMock).toHaveBeenCalledTimes(1)
  expect(events).toHaveBeenCalledWith(expect.objectContaining({ requestIndex: 1, state: 'queued' }))
  release(response())
  const results = await Promise.all([images, responses, agent])
  expect(results[0].images).toHaveLength(2)
  expect(results[1].images).toHaveLength(1)
  expect(results[2].image).not.toBeNull()
  expect(fetchMock).toHaveBeenCalledTimes(4)
  const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
  expect(bodies.slice(0, 2).every((body) => body.prompt.includes('first') && (body.n === 1 || body.n === undefined))).toBe(true)
  expect(String(bodies[2].input)).toContain('second')
  expect(String(bodies[3].input)).toContain('third')
})

it('排队超过单次超时仍不会发送或计时，发送后才开始超时，失败释放队列', async () => {
  vi.useFakeTimers()
  let release!: (value: Response) => void
  const fetchMock = vi.spyOn(globalThis, 'fetch')
    .mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve }))
    .mockImplementationOnce((_, init) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
    }))
    .mockImplementation(async () => response())
  const first = callImageApi({ settings: normalizeSettings({ profiles: [profile] }), prompt: 'hold', params: DEFAULT_PARAMS, inputImageDataUrls: [] })
  const short = { ...profile, timeout: 1 }
  const second = callImageApi({ settings: normalizeSettings({ profiles: [short] }), prompt: 'timeout', params: DEFAULT_PARAMS, inputImageDataUrls: [] }).catch((error: Error) => error)
  const third = callBatchImageSingle({ profile: { ...profile, apiMode: 'responses' }, params: DEFAULT_PARAMS, batchItemId: 'last', prompt: 'after failure', referenceImageDataUrls: [] })
  await vi.advanceTimersByTimeAsync(2_000)
  expect(fetchMock).toHaveBeenCalledTimes(1)
  release(response())
  await first
  await vi.advanceTimersByTimeAsync(0)
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(fetchMock.mock.calls[1][1]?.signal?.aborted).toBe(false)
  await vi.advanceTimersByTimeAsync(1_000)
  expect(await second).toBeInstanceOf(Error)
  expect((await third).image).not.toBeNull()
  expect(fetchMock).toHaveBeenCalledTimes(3)
})

it('取消等待任务后不发送其请求，后续任务继续执行', async () => {
  let release!: (value: Response) => void
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve })).mockImplementation(async () => response())
  const opts = { settings: normalizeSettings({ profiles: [profile] }), prompt: 'image', params: DEFAULT_PARAMS, inputImageDataUrls: [] }
  const first = callImageApi(opts)
  const controller = new AbortController()
  const cancelled = callImageApi({ ...opts, signal: controller.signal }).catch((error: Error) => error)
  const last = callImageApi(opts)
  controller.abort()
  expect(await cancelled).toMatchObject({ name: 'AbortError' })
  expect(fetchMock).toHaveBeenCalledTimes(1)
  release(response())
  await Promise.all([first, last])
  expect(fetchMock).toHaveBeenCalledTimes(2)
})

it('Agent 卡片删除后在出队前跳过请求，同轮其他图片继续执行', async () => {
  let release!: (value: Response) => void
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve })).mockImplementation(async () => response())
  const first = callImageApi({ settings: normalizeSettings({ profiles: [profile] }), prompt: 'hold', params: DEFAULT_PARAMS, inputImageDataUrls: [] })
  let deleted = false
  const opts = { profile: { ...profile, apiMode: 'responses' as const }, params: DEFAULT_PARAMS, batchItemId: 'deleted', prompt: 'deleted', referenceImageDataUrls: [] }
  const cancelled = callBatchImageSingle({ ...opts, isCancelled: () => deleted }).catch((error: Error) => error)
  const last = callBatchImageSingle({ ...opts, batchItemId: 'live', prompt: 'live' })
  deleted = true
  release(response())
  const [, skipped, result] = await Promise.all([first, cancelled, last])
  expect(skipped).toMatchObject({ name: 'AbortError' })
  expect(result.image).not.toBeNull()
  expect(fetchMock).toHaveBeenCalledTimes(2)
})

it('原生 Agent 图片工具也排队，混合模式的纯文本推理仍可直接执行', async () => {
  let release!: (value: Response) => void
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve })).mockImplementation(async () => response())
  const first = callImageApi({ settings: normalizeSettings({ profiles: [profile] }), prompt: 'hold', params: DEFAULT_PARAMS, inputImageDataUrls: [] })
  const opts = { profile: { ...profile, apiMode: 'responses' as const }, params: DEFAULT_PARAMS, input: 'agent' }
  const native = callAgentResponsesApi({ ...opts, settings: normalizeSettings({ profiles: [profile], agentApiConfigMode: 'native' }) })
  expect(fetchMock).toHaveBeenCalledTimes(1)
  await callAgentResponsesApi({ ...opts, settings: normalizeSettings({ profiles: [profile], agentApiConfigMode: 'hybrid' }) })
  expect(fetchMock).toHaveBeenCalledTimes(2)
  release(response())
  await Promise.all([first, native])
  expect(fetchMock).toHaveBeenCalledTimes(3)
})

it.each(['images', 'responses'] as const)('混合 %s 仅在整包末尾返回图片时也等待任务写盘再补位', async (apiMode) => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => response())
  const settings = normalizeSettings({ profiles: [{ ...profile, apiMode, streamImages: false }] })
  const options = { settings, agentBatch: true, params: DEFAULT_PARAMS, inputImageDataUrls: [], prompt: 'cat' }
  let finish!: () => void
  const disk = new Promise<void>((resolve) => { finish = resolve })
  const commitBatchResult = vi.fn(async () => { await disk; return true })
  const first = callImageApi({ ...options, commitBatchResult })
  const second = callImageApi(options)
  try {
    await vi.waitFor(() => expect(commitBatchResult).toHaveBeenCalledOnce(), { timeout: 500 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    finish()
    expect((await first).images).toHaveLength(1)
    expect((await second).images).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  } finally {
    finish()
    await Promise.allSettled([first, second])
  }
})
