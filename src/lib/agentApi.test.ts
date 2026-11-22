import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_PARAMS } from '../types'
import { createDefaultOpenAIProfile, DEFAULT_SETTINGS } from './apiProfiles'
import { callAgentConversationTitleApi, callAgentResponsesApi, callBatchImageSingle, parseBatchImageCallArguments } from './agentApi'

/** 向真实的 Agent 请求入口提供内存 SSE，模拟网关分阶段返回的数据。 */
function mockAgentStream(events: unknown[]) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'Content-Type': 'text/event-stream' } },
  ))
}

describe('parseBatchImageCallArguments', () => {
  it('trims ids and prompts, fills missing ids, and skips empty prompts', () => {
    expect(parseBatchImageCallArguments(JSON.stringify({ images: [
      { id: ' hero ', prompt: ' first prompt ' },
      { id: '   ', prompt: 'blank id' },
      { prompt: 'missing id' },
      { id: 'skipped', prompt: '   ' },
    ] }))).toEqual([
      { id: 'hero', prompt: 'first prompt' },
      { id: 'image_2', prompt: 'blank id' },
      { id: 'image_3', prompt: 'missing id' },
    ])
  })

  it('makes duplicate and colliding ids deterministically unique', () => {
    const args = JSON.stringify({ images: [
      { id: 'same', prompt: 'one' },
      { id: ' same ', prompt: 'two' },
      { id: 'same_2', prompt: 'three' },
      { id: 'same', prompt: 'four' },
    ] })

    expect(parseBatchImageCallArguments(args)).toEqual([
      { id: 'same', prompt: 'one' },
      { id: 'same_2', prompt: 'two' },
      { id: 'same_2_2', prompt: 'three' },
      { id: 'same_3', prompt: 'four' },
    ])
    expect(parseBatchImageCallArguments(args)).toEqual(parseBatchImageCallArguments(args))
  })
})

describe('callBatchImageSingle', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each([false, true])('区分单图接口超时和用户取消（主动取消 %s）', async (cancelled) => {
    const controller = new AbortController()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const signal = init!.signal!
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        if (cancelled) controller.abort()
      })
    })
    const result = await callBatchImageSingle({
      profile: createDefaultOpenAIProfile({ apiMode: 'responses', timeout: 0.02 }),
      params: DEFAULT_PARAMS, batchItemId: 'one', prompt: 'test', referenceImageDataUrls: [], signal: controller.signal,
    })
    expect(result.image).toBeNull()
    expect(result.error).toContain(cancelled ? '请求已取消' : '超过 0.02 秒')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('批量编辑传输遮罩时，工具接收原始遮罩，首张输入保留为目标图', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({
      output: [{ type: 'image_generation_call', id: 'ig_1', result: 'ZmluYWw=' }],
    }))
    const profile = createDefaultOpenAIProfile({ apiMode: 'responses', streamImages: false })
    await callBatchImageSingle({ profile, params: DEFAULT_PARAMS, batchItemId: 'a', prompt: '局部修改',
      referenceImageDataUrls: ['data:image/png;base64,dGFyZ2V0'], maskDataUrl: 'data:image/png;base64,bWFzaw==',
    })
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
    expect(body.tools[0]).toMatchObject({ type: 'image_generation', input_image_mask: { image_url: 'data:image/png;base64,bWFzaw==' } })
    expect(body.input[0].content[1]).toMatchObject({ type: 'input_image', image_url: 'data:image/png;base64,dGFyZ2V0' })
  })

  it('单图已经完成后即使流尾失败也返回该图', async () => {
    const item = { type: 'image_generation_call', id: 'ig_1', result: 'ZmluYWw=' }
    mockAgentStream([
      { type: 'response.output_item.done', item },
      { type: 'response.failed', response: { error: { message: 'stream failed later' } } },
    ])
    const onImageToolCompleted = vi.fn()
    const result = await callBatchImageSingle({
      profile: createDefaultOpenAIProfile({ apiMode: 'responses', streamImages: true }),
      params: DEFAULT_PARAMS, batchItemId: 'one', prompt: 'test', referenceImageDataUrls: [], onImageToolCompleted,
    })
    expect(result).toMatchObject({ error: null, image: { toolCallId: 'ig_1' } })
    expect(onImageToolCompleted).toHaveBeenCalledTimes(1)
  })

  it.each(['已保存', '旧回调', '拒绝保存', '写入失败'])('单图批次仅在确认最终图保存后提前释放响应（%s）', async (scenario) => {
    const caller = new AbortController()
    let stream!: ReadableStreamDefaultController<Uint8Array>
    const cancel = vi.fn()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new ReadableStream({
      start(controller) { stream = controller }, cancel,
    }), { headers: { 'Content-Type': 'text/event-stream' } }))
    const emit = (event: unknown) => stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
    let finish!: () => void
    const writing = new Promise<void>((resolve) => { finish = resolve })
    const saved = vi.fn(async () => {
      await writing
      if (scenario === '写入失败') throw new Error('写入失败')
      return scenario === '旧回调' ? undefined : scenario === '已保存'
    })
    const request = callBatchImageSingle({
      profile: createDefaultOpenAIProfile({ apiMode: 'responses', streamImages: true }), signal: caller.signal,
      params: DEFAULT_PARAMS, batchItemId: 'one', prompt: 'test', referenceImageDataUrls: [], onImageToolCompleted: saved,
    })
    try {
      emit({ type: 'response.image_generation_call.partial_image', partial_image_b64: 'cA==' })
      emit({ type: 'response.output_item.done', item: { type: 'message', id: 'text', content: [] } })
      emit({ type: 'response.output_item.done', item: { type: 'image_generation_call', status: 'generating', result: 'cA==' } })
      const item = { type: 'image_generation_call', id: 'ig_1', status: 'completed', result: 'ZmluYWw=' }
      emit({ type: 'response.output_item.done', item })
      await vi.waitFor(() => expect(saved).toHaveBeenCalledTimes(1))
      expect(cancel).not.toHaveBeenCalled()
      finish()
      if (scenario === '旧回调') {
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(cancel).not.toHaveBeenCalled()
        emit({ type: 'response.completed', response: { output: [item] } })
      }
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1), { timeout: 350 })
      const result = await request
      if (scenario === '已保存' || scenario === '旧回调') expect(result.image?.toolCallId).toBe('ig_1')
      else {
        expect(result.image).toBeNull()
        expect(result.error).toBeTruthy()
      }
      expect(saved).toHaveBeenCalledTimes(1)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      finish()
      caller.abort()
      await request
    }
  })

  it('未请求流式但上游实际以 SSE 返回时，仍能交付图片', async () => {
    mockAgentStream([{ type: 'response.completed', response: { output: [
      { type: 'image_generation_call', id: 'ig_1', status: 'completed', result: 'ZmluYWw=' },
    ] } }])
    const profile = createDefaultOpenAIProfile({ apiMode: 'responses', streamImages: false })
    await expect(callBatchImageSingle({
      profile, params: DEFAULT_PARAMS, batchItemId: 'one', prompt: 'test', referenceImageDataUrls: [],
    })).resolves.toMatchObject({ error: null, image: { toolCallId: 'ig_1' } })
    await expect(callAgentResponsesApi({ profile, params: DEFAULT_PARAMS, settings: DEFAULT_SETTINGS, input: 'test' }))
      .resolves.toMatchObject({ images: [{ toolCallId: 'ig_1' }] })
  })

  it('reports the image tool error without a misleading streaming hint', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      error: { message: "Tool choice 'required' must be specified with 'tools' parameter." },
    }), { status: 400, headers: { 'Content-Type': 'application/json' } }))

    const result = await callBatchImageSingle({
      profile: createDefaultOpenAIProfile({ apiKey: 'test-key', apiMode: 'responses', streamImages: true }),
      params: DEFAULT_PARAMS,
      batchItemId: 'image_1',
      prompt: 'prompt',
      referenceImageDataUrls: [],
    })

    expect(result).toMatchObject({
      batchItemId: 'image_1',
      image: null,
      error: "Tool choice 'required' must be specified with 'tools' parameter.\n提示：当前使用的 API 可能未正确转发图像生成工具，请尝试更换支持该工具的接口或模型。",
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('callAgentResponsesApi', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each([
    ['response.failed', { status: 'failed', error: { message: 'capacity exhausted' } }, 'capacity exhausted'],
    ['response.incomplete', { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }, 'max_output_tokens'],
  ] as const)('保留 HTTP 200 和 SSE 的 %s 失败原因', async (type, payload, reason) => {
    const opts = { settings: DEFAULT_SETTINGS, params: DEFAULT_PARAMS, input: 'test',
      profile: createDefaultOpenAIProfile({ apiMode: 'responses', streamImages: true }) }
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(payload))
    await expect(callAgentResponsesApi(opts)).rejects.toThrow(reason)
    mockAgentStream([{ type, response: payload }])
    await expect(callAgentResponsesApi(opts)).rejects.toThrow(reason)
  })

  it.each([false, true])('失败终态保留同一个回包中的已完成图片，交付失败原因（SSE %s）', async (stream) => {
    const payload = { id: 'resp_1', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [
      { type: 'image_generation_call', id: 'ig_1', status: 'completed', result: 'ZmluYWw=' },
    ] }
    if (stream) mockAgentStream([{ type: 'response.incomplete', response: payload }])
    else vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(payload))
    const result = await callAgentResponsesApi({
      settings: DEFAULT_SETTINGS, params: DEFAULT_PARAMS, input: 'test',
      profile: createDefaultOpenAIProfile({ apiMode: 'responses', streamImages: stream }),
    })
    expect(result.images.map((image) => image.toolCallId)).toEqual(['ig_1'])
    expect(result.responseError).toContain('max_output_tokens')
  })

  it('仅收到开始事件或进行中的工具后断流须报错', async () => {
    const created = { type: 'response.created', response: { id: 'resp_1', output: [] } }
    const added = { type: 'response.output_item.added', item: { type: 'image_generation_call', id: 'ig_1', status: 'in_progress' } }
    for (const events of [[created], [added], [created, added]]) {
      mockAgentStream(events)
      await expect(callAgentResponsesApi({
        settings: DEFAULT_SETTINGS, params: DEFAULT_PARAMS, input: 'test',
        profile: createDefaultOpenAIProfile({ apiMode: 'responses', streamImages: true }),
      })).rejects.toThrow('最终响应')
    }
  })

  it('部分输出尚未完成就断流时保留先前完成的图片', async () => {
    mockAgentStream([
      { type: 'response.output_item.done', item: { type: 'image_generation_call', id: 'ig_1', result: 'ZmluYWw=' } },
      { type: 'response.output_item.added', item: { type: 'image_generation_call', id: 'ig_2', status: 'in_progress' } },
    ])
    const result = await callAgentResponsesApi({
      settings: DEFAULT_SETTINGS, params: DEFAULT_PARAMS, input: 'test',
      profile: createDefaultOpenAIProfile({ apiMode: 'responses', streamImages: false }),
    })
    expect(result.images.map((image) => image.toolCallId)).toEqual(['ig_1'])
    expect(result.responseError).toContain('最终响应')
  })

  it('失败快照只提供剩余失败项时保留之前已经完成的图片', async () => {
    mockAgentStream([
      { type: 'response.output_item.done', item: { type: 'image_generation_call', id: 'ig_1', result: 'ZmluYWw=' } },
      { type: 'response.failed', response: { error: { message: 'quota' }, output: [
        { type: 'image_generation_call', id: 'ig_2', status: 'failed' },
      ] } },
    ])
    const result = await callAgentResponsesApi({ settings: DEFAULT_SETTINGS, params: DEFAULT_PARAMS, input: 'test',
      profile: createDefaultOpenAIProfile({ apiMode: 'responses', streamImages: false }) })
    expect(result.images.map((image) => image.toolCallId)).toEqual(['ig_1'])
    expect(result.responseError).toBe('quota')
  })

  it.each([
    [{}, '未返回'],
    [{ output: [{ type: 'image_generation_call', id: 'ig', status: 'incomplete', incomplete_details: { reason: 'content_filter' } }] }, 'content_filter'],
  ] as const)('HTTP 200 返回空对象或图像未完成时报告错误', async (payload, expected) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(payload))
    await expect(callAgentResponsesApi({ settings: DEFAULT_SETTINGS, params: DEFAULT_PARAMS, input: 'test',
      profile: createDefaultOpenAIProfile({ apiMode: 'responses', streamImages: false }) })).rejects.toThrow(expected)
  })

  it('兼容仅以已完成输出项结尾的流并保留响应 ID', async () => {
    mockAgentStream([
      { type: 'response.created', response: { id: 'resp_1', status: 'in_progress', output: [] } },
      { type: 'response.output_item.done', item: { type: 'message', content: [{ type: 'output_text', text: 'finished' }] } },
    ])
    const result = await callAgentResponsesApi({
      settings: DEFAULT_SETTINGS, params: DEFAULT_PARAMS, input: 'test',
      profile: createDefaultOpenAIProfile({ apiMode: 'responses', streamImages: true }),
    })
    expect(result).toMatchObject({ responseId: 'resp_1', text: 'finished' })
  })

  it('兼容仅提供完整响应快照、没有事件名的代理', async () => {
    mockAgentStream([{ response: { id: 'resp_1', output: [
      { type: 'message', content: [{ type: 'output_text', text: 'complete' }] },
    ] } }])
    const result = await callAgentResponsesApi({
      settings: DEFAULT_SETTINGS, params: DEFAULT_PARAMS, input: 'test',
      profile: createDefaultOpenAIProfile({ apiMode: 'responses', streamImages: true }),
    })
    expect(result.text).toBe('complete')
  })

  it.each(['response.completed', '[DONE]'])('终态 %s 到达但网关持续保活时，立即返回已完成回复', async (terminal) => {
    const cancel = vi.fn()
    const item = { type: 'message', content: [{ type: 'output_text', text: '完成' }] }
    const events = [
      JSON.stringify({ type: 'response.output_item.done', item }),
      terminal === '[DONE]' ? terminal : JSON.stringify({ type: terminal, response: { output: [item] } }),
    ]
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new ReadableStream({
      start(controller) {
        for (const event of events) controller.enqueue(new TextEncoder().encode('data: ' + event + '\n\n'))
      },
      cancel,
    }), { headers: { 'Content-Type': 'text/event-stream' } }))
    await expect(callAgentResponsesApi({ settings: DEFAULT_SETTINGS, params: DEFAULT_PARAMS, input: 'test',
      profile: createDefaultOpenAIProfile({ apiMode: 'responses', streamImages: true, timeout: 0.1 }),
    })).resolves.toMatchObject({ text: '完成' })
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('收到响应头后流式停顿时仍按超时中止，并给出中文原因', async () => {
    // 与浏览器一致：信号中止后，读取中的响应体以 signal.reason 报错
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const signal = (init as RequestInit).signal!
      const body = new ReadableStream<Uint8Array>({
        start: (ctrl) => {
          ctrl.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"Hel"}\n\n'))
          signal.addEventListener('abort', () => ctrl.error(signal.reason))
        },
      })
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    })
    const profile = createDefaultOpenAIProfile({ apiKey: 'test-key', apiMode: 'responses', streamImages: true, timeout: 0.05 })

    const err = await callAgentResponsesApi({
      settings: DEFAULT_SETTINGS,
      profile,
      params: DEFAULT_PARAMS,
      input: 'prompt',
    }).catch((e) => e)

    expect(err).toMatchObject({ name: 'AbortError', message: '请求超时：超过 0.05 秒仍未完成，请稍后重试或提高超时时间。' })
  })

  it('streams Agent text and requests configured partial images', async () => {
    const streamBody = [
      'data: {"type":"response.output_text.delta","delta":"Hel"}',
      '',
      'data: {"type":"response.output_text.delta","delta":"lo"}',
      '',
      'data: {"type":"response.completed","response":{"id":"resp_1","output":[{"type":"message","content":[{"type":"output_text","text":"Hello"}]},{"type":"image_generation_call","id":"ig_1","result":"ZmluYWw=","size":"1024x1024"}]}}',
      '',
      'data: [DONE]',
      '',
    ].join('\n')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(streamBody, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }))
    const textDeltas: string[] = []
    const profile = createDefaultOpenAIProfile({
      apiKey: 'test-key',
      apiMode: 'responses',
      streamImages: true,
      streamPartialImages: 2,
      reasoningEffort: 'xhigh',
      imageGenerationModel: 'gpt-image-2.5-flare',
    })

    const result = await callAgentResponsesApi({
      settings: DEFAULT_SETTINGS,
      profile,
      params: DEFAULT_PARAMS,
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'prompt' }] }],
      onTextDelta: (delta) => textDeltas.push(delta),
    })

    const [, init] = fetchMock.mock.calls[0]
    const body = JSON.parse(String((init as RequestInit).body))
    expect(body.stream).toBe(true)
    expect(body.reasoning).toEqual({ effort: 'xhigh' })
    expect(body.tools[0].model).toBe('gpt-image-2.5-flare')
    expect(body.tools[0].partial_images).toBe(2)
    expect(textDeltas).toEqual(['Hel', 'lo'])
    expect(result).toMatchObject({
      responseId: 'resp_1',
      text: 'Hello',
      images: [{ toolCallId: 'ig_1', dataUrl: 'data:image/png;base64,ZmluYWw=' }],
    })
  })

  it('reports failed image output item without aborting the ongoing stream', async () => {
    const streamBody = [
      'data: {"type":"response.output_item.added","item":{"id":"ig_fail","type":"image_generation_call","status":"in_progress"},"output_index":0}',
      '',
      'data: {"type":"response.output_item.done","item":{"id":"ig_fail","type":"image_generation_call","status":"failed","error":{"message":"safety rejected"}},"output_index":0}',
      '',
      'data: {"type":"response.output_text.delta","delta":"已跳过失败图片"}',
      '',
      'data: {"type":"response.completed","response":{"id":"resp_1","output":[{"id":"ig_fail","type":"image_generation_call","status":"failed","error":{"message":"safety rejected"}},{"type":"message","content":[{"type":"output_text","text":"已跳过失败图片"}]}]}}',
      '',
      'data: [DONE]',
      '',
    ].join('\n')
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(streamBody, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }))
    const failures: Array<{ toolCallId: string; error: string }> = []
    const profile = createDefaultOpenAIProfile({
      apiKey: 'test-key',
      apiMode: 'responses',
      streamImages: true,
    })

    const result = await callAgentResponsesApi({
      settings: DEFAULT_SETTINGS,
      profile,
      params: DEFAULT_PARAMS,
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'prompt' }] }],
      onImageToolFailed: (event) => {
        failures.push(event)
      },
    })

    expect(failures).toEqual([{ toolCallId: 'ig_fail', error: 'safety rejected' }])
    expect(result).toMatchObject({
      responseId: 'resp_1',
      text: '已跳过失败图片',
      images: [],
    })
    expect(result.rawResponsePayload).toContain('resp_1')
  })

  it('passes mask data to the Agent image tool', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      output: [{
        type: 'message',
        content: [{ type: 'output_text', text: 'OK' }],
      }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))
    const profile = createDefaultOpenAIProfile({
      apiKey: 'test-key',
      apiMode: 'responses',
    })

    await callAgentResponsesApi({
      settings: DEFAULT_SETTINGS,
      profile,
      params: DEFAULT_PARAMS,
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'edit' }] }],
      maskDataUrl: 'data:image/png;base64,bWFzaw==',
    })

    const [, init] = fetchMock.mock.calls[0]
    const body = JSON.parse(String((init as RequestInit).body))
    expect(body.tools[0].input_image_mask).toEqual({ image_url: 'data:image/png;base64,bWFzaw==' })
  })

  it('uses composition guidance and omits native parameters for Codex Agent tools', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))
    const profile = createDefaultOpenAIProfile({
      apiKey: 'test-key',
      apiMode: 'responses',
      codexCli: true,
    })

    await callAgentResponsesApi({
      settings: DEFAULT_SETTINGS,
      profile,
      params: { ...DEFAULT_PARAMS, size: '1024x1024' },
      input: 'prompt',
    })

    const [, init] = fetchMock.mock.calls[0]
    const body = JSON.parse(String((init as RequestInit).body))
    expect(body.tools[0].size).toBeUndefined()
    expect(body.tools[0].quality).toBeUndefined()
    expect(body.tools[0].output_format).toBeUndefined()
    expect(body.tools[0].moderation).toBeUndefined()
    expect(body.instructions).toContain('The entire output image canvas must have exactly a 1:1 width-to-height aspect ratio, square orientation. Compose the image to fill that canvas edge to edge. Do not place a differently shaped picture inside a frame or add borders.')
    expect(body.instructions).not.toContain('1024x1024 resolution')
  })

  it('extracts image_generation results from base64 object fields', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      output: [{
        type: 'image_generation_call',
        id: 'ig_base64',
        result: { base64: 'ZmlsZQ==' },
      }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))
    const profile = createDefaultOpenAIProfile({
      apiKey: 'test-key',
      apiMode: 'responses',
    })

    const result = await callAgentResponsesApi({
      settings: DEFAULT_SETTINGS,
      profile,
      params: DEFAULT_PARAMS,
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'prompt' }] }],
    })

    expect(result.images).toEqual([{
      toolCallId: 'ig_base64',
      dataUrl: 'data:image/png;base64,ZmlsZQ==',
      actualParams: {},
    }])
  })

  it('stops reading a stream when the caller aborts after output starts', async () => {
    const streamBody = [
      'data: {"type":"response.output_text.delta","delta":"Hel"}',
      '',
      '',
    ].join('\n')
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(streamBody))
        controller.close()
      },
    }), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }))
    const textDeltas: string[] = []
    const abortController = new AbortController()
    const profile = createDefaultOpenAIProfile({
      apiKey: 'test-key',
      apiMode: 'responses',
      streamImages: true,
    })

    await expect(callAgentResponsesApi({
      settings: DEFAULT_SETTINGS,
      profile,
      params: DEFAULT_PARAMS,
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'prompt' }] }],
      signal: abortController.signal,
      onTextDelta: (delta) => {
        textDeltas.push(delta)
        abortController.abort()
      },
    })).rejects.toMatchObject({ name: 'AbortError' })

    expect(textDeltas).toEqual(['Hel'])
  })

  it('generates a short conversation title without image tools', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      output: [{
        type: 'message',
        content: [{ type: 'output_text', text: '<title>生成猫咪头像</title>' }],
      }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))
    const profile = createDefaultOpenAIProfile({
      apiKey: 'test-key',
      apiMode: 'responses',
      streamImages: true,
      reasoningEffort: 'max',
    })

    const title = await callAgentConversationTitleApi({
      settings: DEFAULT_SETTINGS,
      profile,
      prompt: '帮我生成一张橘猫头像，要赛博朋克风格',
    })

    const [, init] = fetchMock.mock.calls[0]
    const body = JSON.parse(String((init as RequestInit).body))
    expect(body.instructions).toContain('<title>short title</title>')
    expect(body.reasoning).toEqual({ effort: 'max' })
    expect(body.max_output_tokens).toBeUndefined()
    expect(body.tools).toBeUndefined()
    expect(body.stream).toBeUndefined()
    expect(body.input[0].content[0].text).toContain('帮我生成一张橘猫头像，要赛博朋克风格')
    expect(title).toBe('生成猫咪头像')
  })

  it('requests web search and applies citations', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      id: 'resp_search',
      output: [
        {
          type: 'web_search_call',
          id: 'ws_1',
          status: 'completed',
          action: { type: 'search', query: 'OpenAI web search docs' },
        },
        {
          type: 'message',
          content: [{
            type: 'output_text',
            text: 'See OpenAI docs.',
            annotations: [{
              type: 'url_citation',
              start_index: 4,
              end_index: 15,
              url: 'https://platform.openai.com/docs',
              title: 'OpenAI Docs',
            }],
          }],
        },
      ],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))
    const profile = createDefaultOpenAIProfile({
      apiKey: 'test-key',
      apiMode: 'responses',
    })

    const result = await callAgentResponsesApi({
      settings: { ...DEFAULT_SETTINGS, agentWebSearch: true },
      profile,
      params: DEFAULT_PARAMS,
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'prompt' }] }],
    })

    const [, init] = fetchMock.mock.calls[0]
    const body = JSON.parse(String((init as RequestInit).body))
    expect(body.tools).toEqual(expect.arrayContaining([{ type: 'web_search' }]))
    expect(result.text).toBe('See [OpenAI docs](https://platform.openai.com/docs).')
    expect(result.outputItems?.[0]).toMatchObject({ type: 'web_search_call', status: 'completed' })
  })

  it('injects configurable math formatting instructions', async () => {
    const createResponse = () => new Response(JSON.stringify({
      output: [{
        type: 'message',
        content: [{ type: 'output_text', text: 'OK' }],
      }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => createResponse())
    const profile = createDefaultOpenAIProfile({
      apiKey: 'test-key',
      apiMode: 'responses',
    })

    await callAgentResponsesApi({
      settings: DEFAULT_SETTINGS,
      profile,
      params: DEFAULT_PARAMS,
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'prompt' }] }],
    })

    let body = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))
    expect(body.instructions).toContain('## Math formatting')
    expect(body.instructions).toContain('Use `$...$` for inline formulas.')

    await callAgentResponsesApi({
      settings: { ...DEFAULT_SETTINGS, agentMathFormattingPrompt: false },
      profile,
      params: DEFAULT_PARAMS,
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'prompt' }] }],
    })

    body = JSON.parse(String((fetchMock.mock.calls[1][1] as RequestInit).body))
    expect(body.instructions).not.toContain('## Math formatting')
  })

  it("does not duplicate the assistant message item when response.completed lacks an item id", async () => {
    // `response.completed` can repeat the streamed item without id; it should merge, not append.
    const itemId = "msg_abc123"
    const streamBody = [
      `data: {"type":"response.created","response":{"id":"resp_1","output":[]}}`,
      ``,
      `data: {"type":"response.output_item.added","item":{"id":"${itemId}","type":"message","status":"in_progress","content":[],"role":"assistant"}}`,
      ``,
      `data: {"type":"response.output_text.delta","delta":"hi","item_id":"${itemId}"}`,
      ``,
      `data: {"type":"response.output_text.delta","delta":"!","item_id":"${itemId}"}`,
      ``,
      `data: {"type":"response.output_item.done","item":{"id":"${itemId}","type":"message","status":"completed","content":[{"type":"output_text","text":"hi!"}],"role":"assistant"}}`,
      ``,
      `data: {"type":"response.completed","response":{"id":"resp_1","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"hi!"}]}]}}`,
      ``,
      `data: [DONE]`,
      ``,
    ].join("\n")
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(streamBody, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    }))
    const outputItemSnapshots: number[] = []
    const profile = createDefaultOpenAIProfile({
      apiKey: "test-key",
      apiMode: "responses",
      streamImages: true,
    })

    const result = await callAgentResponsesApi({
      settings: DEFAULT_SETTINGS,
      profile,
      params: DEFAULT_PARAMS,
      input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }],
      onOutputItems: (items) => outputItemSnapshots.push(items.length),
    })

    const messageItems = (result.outputItems ?? []).filter((item) => item.type === "message")
    expect(messageItems).toHaveLength(1)
    expect(result.text).toBe("hi!")
    expect(outputItemSnapshots[outputItemSnapshots.length - 1]).toBe(1)
  })
})
