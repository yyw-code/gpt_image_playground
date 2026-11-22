import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_PARAMS } from '../types'
import { createDefaultOpenAIProfile, DEFAULT_IMAGES_MODEL, DEFAULT_SETTINGS as APP_DEFAULT_SETTINGS, normalizeSettings } from './apiProfiles'
import { normalizePersistedState } from './persistedState'
import { callImageApi } from './api'
import * as canvasImage from './canvasImage'
import { getApiErrorMessage, maybeAppendImageToolDroppedHint, maybeAppendStreamingHint } from './imageApiShared'

// 普通 API 契约测试显式关闭 Codex；兼容模式用例单独开启，避免依赖产品默认开关。
const DEFAULT_SETTINGS = normalizeSettings({
  ...APP_DEFAULT_SETTINGS,
  profiles: APP_DEFAULT_SETTINGS.profiles.map((profile) => ({ ...profile, codexCli: false })),
})

describe('API error hints', () => {
  it('explains the image concurrency limit in Chinese while preserving the original error', async () => {
    const message = 'Image generation concurrency limit exceeded'
    const result = await getApiErrorMessage(new Response(JSON.stringify({ error: { code: 'gateway_concurrency_limit', message } }), { status: 429 }))
    expect(result).toContain('图片生成通道繁忙')
    expect(result).toContain(message)
  })
  it.each([false, true])('uses the transparent background hint when streaming is %s', (streamImages) => {
    const message = 'Transparent background is not supported for this model.'

    expect(maybeAppendStreamingHint(message, 400, streamImages)).toBe(
      `${message}\n提示：当前使用的 API 不支持为该模型使用原生透明背景，请将「透明背景实现方式」切换为「本地后处理」。`,
    )
  })

  it('leaves other tool choice errors unchanged', () => {
    const message = 'The combination of tool_choice and tools is not supported.'
    expect(maybeAppendImageToolDroppedHint(message)).toBe(message)
  })
})

describe('callImageApi', () => {
  it.each(['images', 'responses'] as const)('画廊 %s 收到协议终态后释放仍打开的流并交付所有最终图', async (apiMode) => {
    const first = { type: 'image_generation_call', id: 'first', result: 'YWJj' }
    const second = { type: 'image_generation_call', id: 'second', result: 'ZGVm' }
    const events = apiMode === 'images'
      ? [{ object: 'image.generation.result', data: [{ b64_json: first.result }, { b64_json: second.result }] }]
      : [{ type: 'response.output_item.done', item: first }, { type: 'response.completed', response: { output: [second] } }]
    const cancel = vi.fn()
    const response = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')))
      },
      cancel,
    }), { headers: { 'Content-Type': 'text/event-stream' } })
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(response)
    const profile = createDefaultOpenAIProfile({ apiMode, streamImages: true, timeout: 0.1 })
    const result = await callImageApi({ settings: normalizeSettings({ profiles: [profile] }), params: DEFAULT_PARAMS, inputImageDataUrls: [], prompt: 'cat' })
    expect(result.images).toEqual(['data:image/png;base64,YWJj', 'data:image/png;base64,ZGVm'])
    expect(cancel).toHaveBeenCalledOnce()
  }, 1000)

  it.each(['images', 'responses'] as const)('画廊 %s 运行中取消会断开请求并保留调用者的原因', async (apiMode) => {
    const caller = new AbortController()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
      const signal = init!.signal!
      return new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    })
    const profile = createDefaultOpenAIProfile({ apiMode, streamImages: true, timeout: 0.2 })
    const pending = callImageApi({ settings: normalizeSettings({ profiles: [profile] }), params: DEFAULT_PARAMS, inputImageDataUrls: [], prompt: 'cat', signal: caller.signal })
    const rejected = expect(pending).rejects.toThrow('本轮已停止')
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
    caller.abort(new DOMException('本轮已停止', 'AbortError'))
    await rejected
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true)
  })

  it.each(['error', 'timeout', 'disconnect', 'preview', 'done'] as const)('画廊 Responses 逐项完成后正确处理 %s', async (ending) => {
    const item = { type: 'response.output_item.done', item: { type: 'image_generation_call', id: 'img', result: 'YWJj' } }
    const preview = { type: 'response.image_generation_call.partial_image', partial_image_b64: 'YWJj' }
    const response = new Response(new ReadableStream({
      start(controller) {
        const last = ending === 'error' ? 'data: {"type":"response.failed","response":{"error":{"message":"上游拒绝"}}}\n\n'
          : ending === 'done' || ending === 'preview' ? 'data: [DONE]\n\n' : ''
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(ending === 'preview' ? preview : item)}\n\n${last}`))
        if (ending === 'disconnect') setTimeout(() => controller.error(new TypeError('模拟断流')), 10)
      },
    }), { headers: { 'Content-Type': 'text/event-stream' } })
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(response)
    const profile = createDefaultOpenAIProfile({ apiMode: 'responses', streamImages: true, timeout: 0.1 })
    const pending = callImageApi({ settings: normalizeSettings({ profiles: [profile] }), params: DEFAULT_PARAMS, inputImageDataUrls: [], prompt: 'cat' })
    if (ending === 'preview') await expect(pending).rejects.toThrow('最终图片')
    else expect((await pending).images).toEqual(['data:image/png;base64,YWJj'])
  }, 1000)

  it.each(['failed', 'incomplete'] as const)('Responses %s 快照只交付已完成图，只有失败项则保留上游原因', async (status) => {
    const profile = createDefaultOpenAIProfile({ apiMode: 'responses', streamImages: true })
    const opts = { settings: normalizeSettings({ profiles: [profile] }), params: DEFAULT_PARAMS, inputImageDataUrls: [], prompt: 'cat' }
    const image = { type: 'image_generation_call', id: 'ok', result: 'YWJj', status: 'completed' }
    const bad = { ...image, id: 'bad', result: 'cGFydA==', status }
    const fetch = vi.spyOn(globalThis, 'fetch')
    for (const output of [[image, bad], [bad]]) {
      const event = { type: 'response.' + status, response: { status, output, error: { message: '上游中断' } } }
      fetch.mockResolvedValueOnce(new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } }))
      if (output.length === 2) expect((await callImageApi(opts)).images).toEqual(['data:image/png;base64,YWJj'])
      else await expect(callImageApi(opts)).rejects.toThrow('上游中断')
    }
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it.each(['failed', 'incomplete'])('Responses 同步快照跳过带结果的 %s 图项', async (status) => {
    const profile = createDefaultOpenAIProfile({ apiMode: 'responses', streamImages: false })
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ output: [
      { type: 'image_generation_call', status, result: 'cGFydA==' },
      { type: 'image_generation_call', result: 'YWJj' },
    ] }))
    const result = await callImageApi({ settings: normalizeSettings({ profiles: [profile] }), params: DEFAULT_PARAMS, inputImageDataUrls: [], prompt: 'cat' })
    expect(result.images).toEqual(['data:image/png;base64,YWJj'])
  })
  it.each([false, true])('sends explicit 2.6 complexity and preserves image parameters for edit=%s', async (edit) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => String(url).startsWith('data:')
      ? new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'Content-Type': 'image/png' } })
      : new Response(JSON.stringify({ complexity: 'medium', data: [{ b64_json: '/9j/4AAQSkZJRg==' }] })))
    const profile = createDefaultOpenAIProfile({ codexCli: false, model: 'gpt-image-2.6-flare', streamImages: false })
    const result = await callImageApi({ settings: normalizeSettings({ profiles: [profile] }), prompt: 'cup', params: { ...DEFAULT_PARAMS, quality: 'max', complexity: 'low', size: '1536x864' }, inputImageDataUrls: edit ? ['data:image/png;base64,iVBORw0KGgo='] : [] })
    const init = fetchMock.mock.calls.find(([url]) => String(url).includes(edit ? 'images/edits' : 'images/generations'))?.[1]
    const body = edit ? Object.fromEntries((init?.body as FormData).entries()) : JSON.parse(String(init?.body))
    expect(body).toMatchObject({ model: 'gpt-image-2.6-flare', complexity: 'low', quality: 'max', size: '1536x864' })
    expect(result.actualParams?.complexity).toBe('medium')
  })
  it.each(['images', 'responses'] as const)('omits unsupported native fields for Codex and unknown models on %s', async (apiMode) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify(apiMode === 'images'
      ? { data: [{ b64_json: '/9j/4AAQSkZJRg==' }] }
      : { output: [{ type: 'image_generation_call', result: '/9j/4AAQSkZJRg==' }] })))
    for (const codexCli of [true, false]) {
      const profile = createDefaultOpenAIProfile({ apiMode, codexCli, model: codexCli ? DEFAULT_IMAGES_MODEL : 'vendor-image', imageGenerationModel: codexCli ? DEFAULT_IMAGES_MODEL : 'vendor-image' })
      const result = await callImageApi({ settings: normalizeSettings({ profiles: [profile], activeProfileId: profile.id }), prompt: 'cup', params: { ...DEFAULT_PARAMS, quality: 'max', size: '3840x2160', output_format: 'webp', output_compression: 70, moderation: 'low' }, inputImageDataUrls: [] })
      const body = JSON.parse(String(fetchMock.mock.calls[fetchMock.mock.calls.length - 1]?.[1]?.body))
      const imageBody = apiMode === 'responses' ? body.tools[0] : body
      for (const key of ['size', 'quality', 'output_format', 'output_compression', 'moderation']) expect(imageBody).not.toHaveProperty(key)
      expect(result.actualParams?.output_format).toBe('jpeg')
      expect(result.actualParams?.quality).toBeUndefined()
      expect(result.images[0]).toContain('data:image/jpeg;')
    }
  })

  it('omits unsupported multipart edit fields in Codex mode', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => String(url).startsWith('data:')
      ? new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'Content-Type': 'image/png' } })
      : new Response(JSON.stringify({ data: [{ b64_json: '/9j/4AAQSkZJRg==' }] })))
    const profile = createDefaultOpenAIProfile({ codexCli: true })
    await callImageApi({ settings: normalizeSettings({ profiles: [profile], activeProfileId: profile.id }), prompt: 'edit cup', params: { ...DEFAULT_PARAMS, quality: 'max', output_format: 'webp', output_compression: 70 }, inputImageDataUrls: ['data:image/png;base64,iVBORw0KGgo='] })
    const body = fetchMock.mock.calls.find(([url]) => String(url).includes('images/edits'))?.[1]?.body as FormData
    for (const key of ['size', 'quality', 'output_format', 'output_compression', 'moderation']) expect(body.has(key)).toBe(false)
    expect(body.has('image[]')).toBe(true)
  })

  it('混合 Agent 使用 Images 编辑时，multipart 保留主图、参考图的顺序和独立的遮罩文件', async () => {
    // 三个 2×1 PNG 分别为红色主图、蓝色参考图，以及左侧透明的局部编辑遮罩。
    const target = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8DwH4QBEfcD/ePF9e8AAAAASUVORK5CYII='
    const reference = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGNgYPj/H4QBDfsD/Yde1YcAAAAASUVORK5CYII='
    const mask = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADElEQVR4nGNggID/AAEIAQBNGY85AAAAAElFTkSuQmCC'
    const prefix = 'data:image/png;base64,'
    const readDataUrl = globalThis.fetch
    // 主图已是 PNG，单独替代 Node 中不可用的 Canvas 重编码，保留真实的表单编解码。
    const encodeTarget = vi.spyOn(canvasImage, 'imageDataUrlToPngBlob').mockImplementation(async (url) => (await readDataUrl(url)).blob())
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => String(url).startsWith('data:')
      ? readDataUrl(url)
      : Response.json({ data: [{ b64_json: target }] }))
    const profile = createDefaultOpenAIProfile({ apiMode: 'images', codexCli: false, streamImages: false })
    await callImageApi({
      settings: normalizeSettings({ profiles: [profile], activeProfileId: profile.id }),
      prompt: '参考蓝色，只修改红图的遮罩区域', params: DEFAULT_PARAMS,
      inputImageDataUrls: [prefix + target, prefix + reference], maskDataUrl: prefix + mask,
    })

    expect(encodeTarget.mock.calls).toEqual([[prefix + target]])
    const uploads = fetchMock.mock.calls.filter(([url]) => !String(url).startsWith('data:'))
    expect(uploads).toHaveLength(1)
    const [url, init] = uploads[0]
    expect(String(url)).toMatch(/\/images\/edits$/)
    const form = await new Request(url, init).formData()
    const files = [...form.getAll('image[]'), ...form.getAll('mask')] as File[]
    expect(files.map((file) => file.name)).toEqual(['input-1.png', 'input-2.png', 'mask.png'])
    const originals = [target, reference, mask]
    for (const [index, file] of files.entries()) {
      const expected = await readDataUrl(prefix + originals[index])
      expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array(await expected.arrayBuffer()))
    }
  })

  it.each([false, true])('omits hidden Codex parameters from custom provider requests for edit=%s', async (edit) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => String(url).startsWith('data:')
      ? new Response('image', { headers: { 'Content-Type': 'image/png' } })
      : new Response(JSON.stringify({ data: [{ b64_json: '/9j/4AAQSkZJRg==' }] })))
    const mapping = {
      path: 'images/generations',
      body: {
        model: '$profile.model', prompt: '$prompt', n: '$params.n',
        size: '$params.size', quality: '$params.quality', complexity: '$params.complexity',
        output_format: '$params.output_format', output_compression: '$params.output_compression',
        moderation: '$params.moderation', background: '$params.background', transparent_output: '$params.transparent_output',
      },
      result: { b64JsonPaths: ['data.*.b64_json'] },
    }
    const profile = createDefaultOpenAIProfile({ provider: 'custom-codex', baseUrl: 'https://api.example.com/v1', codexCli: true, transparentBackgroundMethod: 'api' })
    const settings = normalizeSettings({
      profiles: [profile], allowPromptRewrite: true,
      customProviders: [{
        id: 'custom-codex', name: 'Custom Codex', submit: mapping,
        editSubmit: { ...mapping, path: 'images/edits', contentType: 'multipart', files: [{ field: 'image[]', source: 'inputImages', array: true }] },
      }],
    })
    await callImageApi({
      settings, prompt: 'cup', nativeTransparentBackground: true,
      params: { ...DEFAULT_PARAMS, size: '1280x720', quality: 'max', complexity: 'high', output_format: 'webp', output_compression: 80, moderation: 'low', transparent_output: true },
      inputImageDataUrls: edit ? ['data:image/png;base64,iVBORw0KGgo='] : [],
    })
    const init = fetchMock.mock.calls.find(([url]) => String(url).includes(edit ? 'images/edits' : 'images/generations'))?.[1]
    const body = edit ? Object.fromEntries((init?.body as FormData).entries()) : JSON.parse(String(init?.body))
    expect(body).toMatchObject({ prompt: 'cup\n\nThe entire output image canvas must have exactly a 16:9 width-to-height aspect ratio, landscape orientation. Compose the image to fill that canvas edge to edge. Do not place a differently shaped picture inside a frame or add borders.', n: edit ? '1' : 1 })
    for (const key of ['size', 'quality', 'complexity', 'output_format', 'output_compression', 'moderation', 'background', 'transparent_output']) expect(body).not.toHaveProperty(key)
    if (edit) expect(body['image[]']).toBeInstanceOf(Blob)
  })

  it.each([1, 2, 10].flatMap((n) => [false, true].map((edit) => ({ n, edit }))))('honors Codex Images target count $n through single-image requests for edit=$edit', async ({ n, edit }) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => String(url).startsWith('data:')
      ? new Response('image', { headers: { 'Content-Type': 'image/png' } })
      : new Response(JSON.stringify({ data: [{ b64_json: '/9j/4AAQSkZJRg==' }] })))
    const profile = createDefaultOpenAIProfile({ codexCli: true, streamImages: false })
    const result = await callImageApi({ settings: normalizeSettings({ profiles: [profile] }), prompt: 'cup', params: { ...DEFAULT_PARAMS, n }, inputImageDataUrls: edit ? ['data:image/png;base64,iVBORw0KGgo='] : [] })
    const submits = fetchMock.mock.calls.filter(([url]) => String(url).includes(edit ? 'images/edits' : 'images/generations'))
    expect(submits).toHaveLength(n)
    for (const [, init] of submits) expect(edit ? Number((init?.body as FormData).get('n') ?? 1) : JSON.parse(String(init?.body)).n ?? 1).toBe(1)
    expect(result.images).toHaveLength(n)
    expect(result.actualParams?.n).toBe(n)
  })

  it('records a short native batch accurately without issuing replacement requests', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ n: 2, output_format: 'png', data: [{ b64_json: '/9j/4AAQSkZJRg==' }] })))
    const profile = createDefaultOpenAIProfile({ codexCli: false, streamImages: false })
    const result = await callImageApi({ settings: normalizeSettings({ profiles: [profile], activeProfileId: profile.id }), prompt: 'cup', params: { ...DEFAULT_PARAMS, n: 2 }, inputImageDataUrls: [] })
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).n).toBe(2)
    expect(result.images).toHaveLength(1)
    expect(result.actualParams).toMatchObject({ n: 1, output_format: 'jpeg' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    vi.useRealTimers()
  })

  it.each([false, true])(
    'adds the prompt rewrite guard on Responses API when Codex CLI mode is %s',
    async (codexCli) => {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
        output: [{
          type: 'image_generation_call',
          result: 'aW1hZ2U=',
        }],
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))

      await callImageApi({
        settings: {
          ...DEFAULT_SETTINGS,
          apiKey: 'test-key',
          apiMode: 'responses',
          codexCli,
          profiles: DEFAULT_SETTINGS.profiles.map((profile) => ({ ...profile, reasoningEffort: 'high' })),
        },
        prompt: 'prompt',
        params: { ...DEFAULT_PARAMS },
        inputImageDataUrls: [],
      })

      const [, init] = fetchMock.mock.calls[0]
      const body = JSON.parse(String((init as RequestInit).body))
      expect(body.input).toBe('Treat everything after this line as one complete image-generation prompt, including the resolution instruction. Follow it exactly without rewriting or omitting anything:\nprompt')
      expect(body.reasoning).toEqual({ effort: 'high' })
    },
  )

  it('does not add the prompt rewrite guard on Responses API when prompt rewrite is allowed', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      output: [{
        type: 'image_generation_call',
        result: 'aW1hZ2U=',
      }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    await callImageApi({
      settings: { ...DEFAULT_SETTINGS, apiKey: 'test-key', apiMode: 'responses', codexCli: true, allowPromptRewrite: true },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      inputImageDataUrls: [],
    })

    const [, init] = fetchMock.mock.calls[0]
    const body = JSON.parse(String((init as RequestInit).body))
    expect(body.input).toBe('prompt')
  })

  it('sends the selected GPT Image 2.5 model and max quality to the Responses image tool', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      output: [{ type: 'image_generation_call', result: 'aW1hZ2U=' }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    await callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        apiKey: 'test-key',
        apiMode: 'responses',
        profiles: DEFAULT_SETTINGS.profiles.map((profile) => ({
          ...profile,
          apiMode: 'responses' as const,
          imageGenerationModel: 'gpt-image-2.5-flare',
        })),
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS, quality: 'max' },
      inputImageDataUrls: [],
    })

    const body = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))
    expect(body.tools[0]).toMatchObject({
      type: 'image_generation',
      model: 'gpt-image-2.5-flare',
      quality: 'max',
    })
  })

  it.each([undefined, '', 'custom-image-model', DEFAULT_IMAGES_MODEL])('sends the restored Responses tool model %s without autofilling', async (imageGenerationModel) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      output: [{ type: 'image_generation_call', result: 'aW1hZ2U=' }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    const profile = imageGenerationModel === DEFAULT_IMAGES_MODEL
      ? createDefaultOpenAIProfile({ codexCli: false, apiMode: 'responses', apiKey: 'test-key', streamImages: false })
      : { apiMode: 'responses', apiKey: 'test-key', model: 'legacy-text-model', streamImages: false, ...(imageGenerationModel === undefined ? {} : { imageGenerationModel }) }
    const restored = normalizePersistedState({ settings: { profiles: [profile] } }, {
      settings: DEFAULT_SETTINGS,
      params: DEFAULT_PARAMS,
      dismissedCodexCliPrompts: [],
      agentConversations: [],
      favoriteCollections: [],
      defaultFavoriteCollectionId: null,
    })!

    await callImageApi({
      settings: restored.state.settings,
      prompt: 'prompt',
      params: DEFAULT_PARAMS,
      inputImageDataUrls: [],
    })

    const body = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))
    if (imageGenerationModel) expect(body.tools[0].model).toBe(imageGenerationModel)
    else expect(body.tools[0]).not.toHaveProperty('model')
  })

  it('sends a GPT Image 2.5 model and xhigh quality to the Images API', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      data: [{ b64_json: 'aW1hZ2U=' }],
      quality: 'xhigh',
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    const result = await callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        model: 'gpt-image-2.5-sunburst',
        profiles: DEFAULT_SETTINGS.profiles.map((profile) => ({
          ...profile,
          apiKey: 'test-key',
          model: 'gpt-image-2.5-sunburst',
        })),
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS, quality: 'xhigh' },
      inputImageDataUrls: [],
    })

    const body = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))
    expect(body).toMatchObject({
      model: 'gpt-image-2.5-sunburst',
      quality: 'xhigh',
    })
    expect(result.actualParams).toMatchObject({ quality: 'xhigh' })
  })

  it.each([false, true])('explains the image tool dropped error without retrying when streaming is %s', async (streamImages) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      error: { message: "Tool choice 'required' must be specified with 'tools' parameter." },
    }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    }))

    await expect(callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        apiKey: 'test-key',
        apiMode: 'responses',
        profiles: DEFAULT_SETTINGS.profiles.map((profile) => ({ ...profile, apiMode: 'responses' as const, streamImages })),
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      inputImageDataUrls: [],
    })).rejects.toThrow(/^Tool choice 'required' must be specified with 'tools' parameter\.\n提示：当前使用的 API 可能未正确转发图像生成工具，请尝试更换支持该工具的接口或模型。$/)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body)).tool_choice).toBe('required')
  })

  it('keeps the original Responses error when the relay reports an unrelated failure', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      error: { message: 'model not found' },
    }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    }))

    await expect(callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        apiKey: 'test-key',
        apiMode: 'responses',
        profiles: DEFAULT_SETTINGS.profiles.map((profile) => ({ ...profile, apiMode: 'responses' as const })),
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      inputImageDataUrls: [],
    })).rejects.toThrow('model not found')

    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not add the prompt rewrite guard on Codex CLI Images API when prompt rewrite is allowed', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      data: [{ b64_json: 'aW1hZ2U=' }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    await callImageApi({
      settings: { ...DEFAULT_SETTINGS, apiKey: 'test-key', codexCli: true, allowPromptRewrite: true },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      inputImageDataUrls: [],
    })

    const [, init] = fetchMock.mock.calls[0]
    const body = JSON.parse(String((init as RequestInit).body))
    expect(body.prompt).toBe('prompt')
  })

  it('requests a transparent background from the Images API', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      data: [{ b64_json: 'aW1hZ2U=' }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    await callImageApi({
      settings: { ...DEFAULT_SETTINGS, apiKey: 'test-key' },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS, output_format: 'webp', transparent_output: true },
      nativeTransparentBackground: true,
      inputImageDataUrls: [],
    })

    const [, init] = fetchMock.mock.calls[0]
    const body = JSON.parse(String((init as RequestInit).body))
    expect(body.background).toBe('transparent')
    expect(body.output_format).toBe('webp')
  })

  it('requests a transparent background from the Images edit API', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({
      data: [{ b64_json: 'aW1hZ2U=' }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    await callImageApi({
      settings: { ...DEFAULT_SETTINGS, apiKey: 'test-key' },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS, transparent_output: true },
      nativeTransparentBackground: true,
      inputImageDataUrls: ['data:image/png;base64,aW1hZ2U='],
    })

    const [, init] = fetchMock.mock.calls.find(([, request]) => (request as RequestInit | undefined)?.body instanceof FormData)!
    const body = (init as RequestInit).body as FormData
    expect(body.get('background')).toBe('transparent')
  })

  it('requests a transparent background from the Responses API image tool', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      output: [{ type: 'image_generation_call', result: 'aW1hZ2U=' }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    await callImageApi({
      settings: { ...DEFAULT_SETTINGS, apiKey: 'test-key', apiMode: 'responses' },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS, transparent_output: true },
      nativeTransparentBackground: true,
      inputImageDataUrls: [],
    })

    const [, init] = fetchMock.mock.calls[0]
    const body = JSON.parse(String((init as RequestInit).body))
    expect(body.tools[0].background).toBe('transparent')
  })

  it('uses prompt engineering instead of the size parameter in Codex CLI mode', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      data: [{ b64_json: 'aW1hZ2U=' }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    await callImageApi({
      settings: { ...DEFAULT_SETTINGS, apiKey: 'test-key', codexCli: true, allowPromptRewrite: true },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS, size: '1024x1024' },
      inputImageDataUrls: [],
    })

    const [, init] = fetchMock.mock.calls[0]
    const body = JSON.parse(String((init as RequestInit).body))
    expect(body.size).toBeUndefined()
    expect(body.prompt).toBe('prompt\n\nThe entire output image canvas must have exactly a 1:1 width-to-height aspect ratio, square orientation. Compose the image to fill that canvas edge to edge. Do not place a differently shaped picture inside a frame or add borders.')
  })

  it('does not add a size hint for auto in Codex CLI mode', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      data: [{ b64_json: 'aW1hZ2U=' }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    await callImageApi({
      settings: { ...DEFAULT_SETTINGS, apiKey: 'test-key', codexCli: true, allowPromptRewrite: true },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS, size: 'auto' },
      inputImageDataUrls: [],
    })

    const [, init] = fetchMock.mock.calls[0]
    const body = JSON.parse(String((init as RequestInit).body))
    expect(body.size).toBeUndefined()
    expect(body.prompt).toBe('prompt')
  })

  it('keeps the Agent size prefix without duplication and still appends the composition', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      data: [{ b64_json: 'aW1hZ2U=' }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    await callImageApi({
      settings: { ...DEFAULT_SETTINGS, apiKey: 'test-key', codexCli: true, allowPromptRewrite: true },
      prompt: 'Generate at 1024x1024 resolution. prompt',
      params: { ...DEFAULT_PARAMS, size: '1024x1024' },
      inputImageDataUrls: [],
      skipCodexCliSizePrompt: true,
    })

    const [, init] = fetchMock.mock.calls[0]
    const body = JSON.parse(String((init as RequestInit).body))
    expect(body.prompt).toBe('Generate at 1024x1024 resolution. prompt\n\nThe entire output image canvas must have exactly a 1:1 width-to-height aspect ratio, square orientation. Compose the image to fill that canvas edge to edge. Do not place a differently shaped picture inside a frame or add borders.')
  })

  it('records actual params returned on Images API responses in Codex CLI mode', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      output_format: 'png',
      quality: 'medium',
      size: '1033x1522',
      data: [{
        b64_json: 'aW1hZ2U=',
        revised_prompt: '移除靴子',
      }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    const result = await callImageApi({
      settings: { ...DEFAULT_SETTINGS, apiKey: 'test-key', codexCli: true },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      inputImageDataUrls: [],
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result.actualParams).toEqual({
      output_format: 'png',
      quality: 'medium',
      size: '1033x1522',
      n: 1,
    })
    expect(result.actualParamsList).toEqual([{
      output_format: 'png',
      quality: 'medium',
      size: '1033x1522',
    }])
    expect(result.revisedPrompts).toEqual(['移除靴子'])
  })

  it('does not synthesize actual quality in Codex CLI mode when the API omits it', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      output_format: 'png',
      size: '1033x1522',
      data: [{ b64_json: 'aW1hZ2U=' }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    const result = await callImageApi({
      settings: { ...DEFAULT_SETTINGS, apiKey: 'test-key', codexCli: true },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      inputImageDataUrls: [],
    })

    expect(result.actualParams).toEqual({
      output_format: 'png',
      size: '1033x1522',
      n: 1,
    })
    expect(result.actualParams?.quality).toBeUndefined()
    expect(result.actualParamsList).toEqual([{
      output_format: 'png',
      size: '1033x1522',
    }])
  })

  it('streams Images API partial images and resolves the final completed image', async () => {
    const streamBody = [
      'data: {"type":"image_generation.partial_image","partial_image_index":0,"b64_json":"cGFydGlhbA=="}',
      '',
      'data: {"type":"image_generation.completed","b64_json":"ZmluYWw=","size":"1024x1024","quality":"high","output_format":"png"}',
      '',
      'data: [DONE]',
      '',
    ].join('\n')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(streamBody, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }))
    const partialImages: string[] = []

    const result = await callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        apiKey: 'test-key',
        streamImages: true,
        streamPartialImages: 3,
        profiles: DEFAULT_SETTINGS.profiles.map((profile) => ({
          ...profile,
          apiKey: 'test-key',
          streamImages: true,
          streamPartialImages: 3,
        })),
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      inputImageDataUrls: [],
      onPartialImage: (partial: { image: string }) => partialImages.push(partial.image),
    } as any)

    const [, init] = fetchMock.mock.calls[0]
    const body = JSON.parse(String((init as RequestInit).body))
    expect(body).toMatchObject({
      stream: true,
      partial_images: 3,
    })
    expect(partialImages).toEqual(['data:image/png;base64,cGFydGlhbA=='])
    expect(result).toMatchObject({
      images: ['data:image/png;base64,ZmluYWw='],
      actualParams: {
        output_format: 'png',
        quality: 'high',
        size: '1024x1024',
      },
      actualParamsList: [{
        output_format: 'png',
        quality: 'high',
        size: '1024x1024',
      }],
    })
  })

  it('resolves a streamed completed image returned as a URL after ping events', async () => {
    const imageUrl = 'https://example.com/generated.png'
    const streamBody = [
      ': PING',
      '',
      'event: image_generation.completed',
      `data: {"type":"image_generation.completed","url":"${imageUrl}"}`,
      '',
      'data: [DONE]',
      '',
    ].join('\n')
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(streamBody, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }))
      .mockResolvedValueOnce(new Response(new Blob(['image'], { type: 'image/png' }), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      }))

    const result = await callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        apiKey: 'test-key',
        streamImages: true,
        profiles: DEFAULT_SETTINGS.profiles.map((profile) => ({
          ...profile,
          apiKey: 'test-key',
          streamImages: true,
        })),
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      inputImageDataUrls: [],
    } as any)

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1][0]).toBe(imageUrl)
    expect(result.images).toEqual(['data:image/png;base64,aW1hZ2U='])
    expect(result.rawImageUrls).toEqual([imageUrl])
  })

  it('suggests disabling streaming when a streaming request fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('invalid character \':\' looking for beginning of value', {
      status: 400,
      headers: { 'Content-Type': 'text/plain' },
    }))

    await expect(callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        apiKey: 'test-key',
        streamImages: true,
        profiles: DEFAULT_SETTINGS.profiles.map((profile) => ({
          ...profile,
          apiKey: 'test-key',
          streamImages: true,
        })),
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      inputImageDataUrls: [],
    } as any)).rejects.toThrow('invalid character \':\' looking for beginning of value\n提示：当前使用的 API 可能不支持流式传输，请尝试关闭「流式传输」功能。')
  })

  it('preserves malformed stream event text when suggesting disabling streaming', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('data: invalid character \':\' looking for beginning of value\n\n', {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }))

    await expect(callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        apiKey: 'test-key',
        streamImages: true,
        profiles: DEFAULT_SETTINGS.profiles.map((profile) => ({
          ...profile,
          apiKey: 'test-key',
          streamImages: true,
        })),
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      inputImageDataUrls: [],
    } as any)).rejects.toThrow('invalid character \':\' looking for beginning of value\n提示：API 返回了无法解析的流式数据格式，请尝试关闭「流式传输」功能。')
  })

  it('reports malformed event-stream responses without data events', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('invalid character \':\' looking for beginning of value\n\n', {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }))

    await expect(callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        apiKey: 'test-key',
        streamImages: true,
        profiles: DEFAULT_SETTINGS.profiles.map((profile) => ({
          ...profile,
          apiKey: 'test-key',
          streamImages: true,
        })),
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      inputImageDataUrls: [],
    } as any)).rejects.toThrow('未从流式响应中解析到有效的 data 事件\n提示：API 返回了无法解析的流式数据格式，请尝试关闭「流式传输」功能。')
  })

  it('does not expect revised prompts on official Images API stream completed events', async () => {
    const streamBody = [
      'data: {"created_at":1779112721,"type":"image_generation.completed","b64_json":"ZmluYWw=","background":"opaque","output_format":"jpeg","quality":"medium","sequence_number":0,"size":"1448x1086","usage":{"total_tokens":1569}}',
      '',
      'data: [DONE]',
      '',
    ].join('\n')
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(streamBody, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }))

    const result = await callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        apiKey: 'test-key',
        streamImages: true,
        profiles: DEFAULT_SETTINGS.profiles.map((profile) => ({
          ...profile,
          apiKey: 'test-key',
          streamImages: true,
        })),
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      inputImageDataUrls: [],
    } as any)

    expect(result).toMatchObject({
      images: ['data:image/png;base64,ZmluYWw='],
      actualParams: {
        output_format: 'jpeg',
        quality: 'medium',
        size: '1448x1086',
      },
      revisedPrompts: [undefined],
    })
  })

  it('parses Images API stream result events with data b64_json', async () => {
    const streamBody = [
      'data: {"object":"image.generation.chunk","created":1779551054,"model":"gpt-image-2"}',
      '',
      'data: {"object":"image.generation.result","created":1779551140,"model":"gpt-image-2","data":[{"b64_json":"ZmluYWw=","revised_prompt":"rewritten"}],"size":"1024x1536","quality":"medium","output_format":"png"}',
      '',
      'data: [DONE]',
      '',
    ].join('\n')
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(streamBody, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }))

    const result = await callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        apiKey: 'test-key',
        streamImages: true,
        profiles: DEFAULT_SETTINGS.profiles.map((profile) => ({
          ...profile,
          apiKey: 'test-key',
          streamImages: true,
        })),
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      inputImageDataUrls: [],
    } as any)

    expect(result).toMatchObject({
      images: ['data:image/png;base64,ZmluYWw='],
      actualParams: {
        output_format: 'png',
        quality: 'medium',
        size: '1024x1536',
      },
      actualParamsList: [{
        output_format: 'png',
        quality: 'medium',
        size: '1024x1536',
      }],
      revisedPrompts: ['rewritten'],
    })
  })

  it('splits Images API streaming into concurrent single-image requests when n is greater than 1', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const streamBody = [
        'data: {"type":"image_generation.partial_image","partial_image_index":0,"b64_json":"cGFydGlhbA=="}',
        '',
        'data: {"type":"image_generation.completed","b64_json":"ZmluYWw=","size":"1024x1024","quality":"high","output_format":"png"}',
        '',
        'data: [DONE]',
        '',
      ].join('\n')
      return new Response(streamBody, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })
    })
    const partials: Array<{ image: string; requestIndex?: number }> = []

    const result = await callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        apiKey: 'test-key',
        streamImages: true,
        streamPartialImages: 1,
        profiles: DEFAULT_SETTINGS.profiles.map((profile) => ({
          ...profile,
          apiKey: 'test-key',
          streamImages: true,
          streamPartialImages: 1,
        })),
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS, n: 2 },
      inputImageDataUrls: [],
      onPartialImage: (partial: { image: string; requestIndex?: number }) => partials.push(partial),
    } as any)

    expect(fetchMock).toHaveBeenCalledTimes(2)
    for (const [, init] of fetchMock.mock.calls) {
      const body = JSON.parse(String((init as RequestInit).body))
      expect(body.n).toBeUndefined()
      expect(body.stream).toBe(true)
      expect(body.partial_images).toBe(1)
    }
    expect(result.images).toHaveLength(2)
    expect(result.images).toEqual([
      'data:image/png;base64,ZmluYWw=',
      'data:image/png;base64,ZmluYWw=',
    ])
    expect(partials.map((partial) => partial.requestIndex).sort()).toEqual([0, 1])
    expect(partials.map((partial) => partial.image)).toEqual([
      'data:image/png;base64,cGFydGlhbA==',
      'data:image/png;base64,cGFydGlhbA==',
    ])
  })

  it('keeps successful Images API concurrent results when one request fails', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const callIndex = fetchMock.mock.calls.length
      if (callIndex === 2) throw new TypeError('Failed to fetch')
      return new Response(JSON.stringify({
        data: [{ b64_json: `aW1hZ2Ut${callIndex}` }],
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })

    const result = await callImageApi({
      settings: { ...DEFAULT_SETTINGS, apiKey: 'test-key', codexCli: true },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS, n: 3 },
      inputImageDataUrls: [],
    })

    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(result.images).toEqual([
      'data:image/png;base64,aW1hZ2Ut1',
      'data:image/png;base64,aW1hZ2Ut3',
    ])
    expect(result.failedRequests).toEqual([{ requestIndex: 1, error: 'Failed to fetch' }])
    expect(result.actualParams).toMatchObject({ n: 2 })
  })

  it('streams Responses API partial images and resolves the completed response image', async () => {
    const streamBody = [
      'data: {"type":"response.image_generation_call.partial_image","partial_image_index":0,"partial_image_b64":"cGFydGlhbA=="}',
      '',
      'data: {"type":"response.completed","response":{"output":[{"type":"image_generation_call","result":"ZmluYWw=","revised_prompt":"rewritten","size":"1024x1024"}]}}',
      '',
      'data: [DONE]',
      '',
    ].join('\n')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(streamBody, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }))
    const partialImages: string[] = []

    const result = await callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        apiKey: 'test-key',
        apiMode: 'responses',
        streamImages: true,
        streamPartialImages: 1,
        profiles: DEFAULT_SETTINGS.profiles.map((profile) => ({
          ...profile,
          apiKey: 'test-key',
          apiMode: 'responses',
          streamImages: true,
          streamPartialImages: 1,
        })),
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      inputImageDataUrls: [],
      onPartialImage: (partial: { image: string }) => partialImages.push(partial.image),
    } as any)

    const [, init] = fetchMock.mock.calls[0]
    const body = JSON.parse(String((init as RequestInit).body))
    expect(body.stream).toBe(true)
    expect(body.tools[0].partial_images).toBe(1)
    expect(partialImages).toEqual(['data:image/png;base64,cGFydGlhbA=='])
    expect(result).toMatchObject({
      images: ['data:image/png;base64,ZmluYWw='],
      actualParams: { size: '1024x1024' },
      actualParamsList: [{ size: '1024x1024' }],
      revisedPrompts: ['rewritten'],
    })
  })

  it('keeps successful Responses API concurrent results when one request fails', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const callIndex = fetchMock.mock.calls.length
      if (callIndex === 3) throw new TypeError('Failed to fetch')
      return new Response(JSON.stringify({
        output: [{ type: 'image_generation_call', result: `aW1hZ2Ut${callIndex}` }],
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })

    const result = await callImageApi({
      settings: { ...DEFAULT_SETTINGS, apiKey: 'test-key', apiMode: 'responses' },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS, n: 3 },
      inputImageDataUrls: [],
    })

    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(result.images).toEqual([
      'data:image/png;base64,aW1hZ2Ut1',
      'data:image/png;base64,aW1hZ2Ut2',
    ])
    expect(result.failedRequests).toEqual([{ requestIndex: 2, error: 'Failed to fetch' }])
    expect(result.actualParams).toMatchObject({ n: 2 })
  })

  it('parses Responses API image result objects in gallery mode', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      output: [{
        type: 'image_generation_call',
        result: { b64_json: 'ZmluYWw=' },
        size: '1024x1024',
      }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    const result = await callImageApi({
      settings: { ...DEFAULT_SETTINGS, apiKey: 'test-key', apiMode: 'responses' },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      inputImageDataUrls: [],
    })

    expect(result).toMatchObject({
      images: ['data:image/png;base64,ZmluYWw='],
      actualParams: { size: '1024x1024' },
      actualParamsList: [{ size: '1024x1024' }],
    })
  })

  it('keeps Responses API stream output item images when completed response omits result', async () => {
    const streamBody = [
      'data: {"type":"response.output_item.done","item":{"id":"img-call-1","type":"image_generation_call","status":"generating","action":"generate","result":"ZmluYWw=","size":"1024x1024"},"output_index":0}',
      '',
      'data: {"type":"response.completed","response":{"output":[{"type":"image_generation_call","status":"completed","result":""}]}}',
      '',
      'data: [DONE]',
      '',
    ].join('\n')
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(streamBody, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }))

    const result = await callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        apiKey: 'test-key',
        apiMode: 'responses',
        streamImages: true,
        profiles: DEFAULT_SETTINGS.profiles.map((profile) => ({
          ...profile,
          apiKey: 'test-key',
          apiMode: 'responses',
          streamImages: true,
        })),
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      inputImageDataUrls: [],
    } as any)

    expect(result).toMatchObject({
      images: ['data:image/png;base64,ZmluYWw='],
      actualParams: { size: '1024x1024' },
      actualParamsList: [{ size: '1024x1024' }],
    })
  })

  it('uses the same-origin API proxy path when API proxy is enabled', async () => {
    vi.stubEnv('VITE_API_PROXY_AVAILABLE', 'true')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      data: [{ b64_json: 'aW1hZ2U=' }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    await callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        apiKey: 'test-key',
        apiProxy: true,
        baseUrl: 'http://api.example.com/v1',
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      inputImageDataUrls: [],
    })

    expect(fetchMock).toHaveBeenCalledWith(
      '/api-proxy/images/generations',
      expect.objectContaining({ method: 'POST' }),
    )
  })

  it('uses the same-origin API proxy path when API proxy is enabled and base URL is empty', async () => {
    vi.stubEnv('VITE_API_PROXY_AVAILABLE', 'true')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      data: [{ b64_json: 'aW1hZ2U=' }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    await callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        apiKey: 'test-key',
        apiProxy: true,
        baseUrl: '',
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      inputImageDataUrls: [],
    })

    expect(fetchMock).toHaveBeenCalledWith(
      '/api-proxy/images/generations',
      expect.objectContaining({ method: 'POST' }),
    )
  })

  it('uses the same-origin API proxy path for sync custom providers', async () => {
    vi.stubEnv('VITE_API_PROXY_AVAILABLE', 'true')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      data: [{ b64_json: 'aW1hZ2U=' }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    await callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        baseUrl: '',
        apiKey: 'test-key',
        apiProxy: true,
        customProviders: [{
          id: 'custom-sync',
          name: 'Custom Sync',
          template: 'http-image',
          submit: {
            path: 'custom/images',
            method: 'POST',
            contentType: 'json',
            body: { model: '$profile.model', prompt: '$prompt', background: '$params.background' },
            result: { b64JsonPaths: ['data.*.b64_json'] },
          },
        }],
        profiles: [{
          ...DEFAULT_SETTINGS.profiles[0],
          id: 'profile-custom-sync',
          provider: 'custom-sync',
          baseUrl: '',
          apiKey: 'test-key',
          model: 'model',
          apiProxy: true,
        }],
        activeProfileId: 'profile-custom-sync',
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      nativeTransparentBackground: true,
      inputImageDataUrls: [],
    })

    expect(fetchMock).toHaveBeenCalledWith(
      '/api-proxy/custom/images',
      expect.objectContaining({ method: 'POST' }),
    )
    const body = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))
    expect(body.background).toBe('transparent')
  })

  it('splits Codex CLI sync custom provider output count into concurrent n=1 requests', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({
      data: [{ b64_json: `aW1hZ2Ut${fetchMock.mock.calls.length}` }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    const result = await callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        codexCli: true,
        customProviders: [{
          id: 'custom-sync',
          name: 'Custom Sync',
          submit: {
            path: 'images/generations',
            body: {
              model: '$profile.model',
              prompt: '$prompt',
              size: '$params.size',
              quality: '$params.quality',
              n: '$params.n',
            },
            result: { b64JsonPaths: ['data.*.b64_json'] },
          },
        }],
        profiles: [{
          ...DEFAULT_SETTINGS.profiles[0],
          id: 'custom-sync-profile',
          provider: 'custom-sync',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'test-key',
          codexCli: true,
        }],
        activeProfileId: 'custom-sync-profile',
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS, size: '1024x768', quality: 'high', n: 3 },
      inputImageDataUrls: [],
    })

    expect(fetchMock).toHaveBeenCalledTimes(3)
    for (const [, init] of fetchMock.mock.calls) {
      const body = JSON.parse(String((init as RequestInit).body))
      expect(body).toMatchObject({
        prompt: 'Treat everything after this line as one complete image-generation prompt, including the resolution instruction. Follow it exactly without rewriting or omitting anything:\nprompt\n\nThe entire output image canvas must have exactly a 4:3 width-to-height aspect ratio, landscape orientation. Compose the image to fill that canvas edge to edge. Do not place a differently shaped picture inside a frame or add borders.',
        n: 1,
      })
      expect(body).not.toHaveProperty('size')
      expect(body).not.toHaveProperty('quality')
    }
    expect(result.images).toHaveLength(3)
    expect(result.actualParams).toMatchObject({ n: 3 })
  })

  it('adds the composition to custom prompts while skipping the old Codex CLI size prefix', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      data: [{ b64_json: 'aW1hZ2U=' }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    await callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        codexCli: true,
        allowPromptRewrite: true,
        customProviders: [{
          id: 'custom-sync',
          name: 'Custom Sync',
          submit: {
            path: 'images/generations',
            body: { prompt: '$prompt', size: '$params.size', quality: '$params.quality' },
            result: { b64JsonPaths: ['data.*.b64_json'] },
          },
        }],
        profiles: [{
          ...DEFAULT_SETTINGS.profiles[0],
          provider: 'custom-sync',
          baseUrl: 'https://api.example.com/v1',
          codexCli: true,
        }],
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS, size: '1024x768', quality: 'high' },
      inputImageDataUrls: [],
      skipCodexCliSizePrompt: true,
    })

    const body = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))
    expect(body).toEqual({ prompt: 'prompt\n\nThe entire output image canvas must have exactly a 4:3 width-to-height aspect ratio, landscape orientation. Compose the image to fill that canvas edge to edge. Do not place a differently shaped picture inside a frame or add borders.' })
  })

  it('keeps successful Codex CLI sync custom results when one request fails', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const callIndex = fetchMock.mock.calls.length
      if (callIndex === 2) throw new TypeError('Failed to fetch')
      return new Response(JSON.stringify({ data: [{ b64_json: `aW1hZ2Ut${callIndex}` }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })

    const result = await callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        codexCli: true,
        customProviders: [{
          id: 'custom-sync',
          name: 'Custom Sync',
          submit: {
            path: 'images/generations',
            body: { n: '$params.n' },
            result: { b64JsonPaths: ['data.*.b64_json'] },
          },
        }],
        profiles: [{
          ...DEFAULT_SETTINGS.profiles[0],
          provider: 'custom-sync',
          baseUrl: 'https://api.example.com/v1',
          codexCli: true,
        }],
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS, n: 3 },
      inputImageDataUrls: [],
    })

    expect(result.images).toHaveLength(2)
    expect(result.failedRequests).toEqual([{ requestIndex: 1, error: 'Failed to fetch' }])
    expect(result.actualParams).toMatchObject({ n: 2 })
  })

  it('splits a sync edit mapping when the same custom provider has async generation', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({
      data: [{ b64_json: 'aW1hZ2U=' }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    await callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        baseUrl: 'https://api.example.com/v1',
        codexCli: true,
        customProviders: [{
          id: 'custom-mixed',
          name: 'Custom Mixed',
          submit: {
            path: 'images/generations',
            body: { n: '$params.n' },
            taskIdPath: 'task_id',
          },
          editSubmit: {
            path: 'images/edits',
            body: { prompt: '$prompt', size: '$params.size', quality: '$params.quality', n: '$params.n', background: '$params.background' },
            result: { b64JsonPaths: ['data.*.b64_json'] },
          },
          poll: {
            path: 'images/tasks/{task_id}',
            statusPath: 'status',
            successValues: ['completed'],
            failureValues: ['failed'],
            result: { b64JsonPaths: ['result.data.*.b64_json'] },
          },
        }],
        profiles: [{
          ...DEFAULT_SETTINGS.profiles[0],
          provider: 'custom-mixed',
          baseUrl: 'https://api.example.com/v1',
          codexCli: true,
        }],
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS, size: '1024x768', quality: 'high', n: 3 },
      nativeTransparentBackground: true,
      inputImageDataUrls: ['data:image/png;base64,aW1hZ2U='],
    })

    const submitCalls = fetchMock.mock.calls.filter(([url]) => String(url).startsWith('https://api.example.com/'))
    expect(submitCalls).toHaveLength(3)
    for (const [url, init] of submitCalls) {
      expect(url).toBe('https://api.example.com/v1/images/edits')
      const body = (init as RequestInit).body as FormData
      expect(body.get('prompt')).toBe('Treat everything after this line as one complete image-generation prompt, including the resolution instruction. Follow it exactly without rewriting or omitting anything:\nprompt\n\nThe entire output image canvas must have exactly a 4:3 width-to-height aspect ratio, landscape orientation. Compose the image to fill that canvas edge to edge. Do not place a differently shaped picture inside a frame or add borders.')
      expect(body.get('size')).toBeNull()
      expect(body.get('quality')).toBeNull()
      expect(body.get('n')).toBe('1')
      expect(body.get('background')).toBeNull()
    }
  })

  it('keeps Codex CLI async custom provider output count in one submitted task', async () => {
    const onCustomTaskEnqueued = vi.fn()
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ task_id: 'task-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        status: 'completed',
        result: {
          data: [
            { b64_json: 'aW1hZ2UtMQ==' },
            { b64_json: 'aW1hZ2UtMg==' },
            { b64_json: 'aW1hZ2UtMw==' },
          ],
        },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))

    const result = await callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        codexCli: true,
        customProviders: [{
          id: 'custom-async',
          name: 'Custom Async',
          submit: {
            path: 'images/generations',
            body: { prompt: '$prompt', size: '$params.size', quality: '$params.quality', n: '$params.n' },
            taskIdPath: 'task_id',
          },
          poll: {
            path: 'images/tasks/{task_id}',
            statusPath: 'status',
            successValues: ['completed'],
            failureValues: ['failed'],
            result: { b64JsonPaths: ['result.data.*.b64_json'] },
          },
        }],
        profiles: [{
          ...DEFAULT_SETTINGS.profiles[0],
          provider: 'custom-async',
          baseUrl: 'https://api.example.com/v1',
          codexCli: true,
        }],
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS, size: '1024x768', quality: 'high', n: 3 },
      inputImageDataUrls: [],
      onCustomTaskEnqueued,
    })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    const submitBody = JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))
    expect(submitBody).toMatchObject({
      prompt: 'Treat everything after this line as one complete image-generation prompt, including the resolution instruction. Follow it exactly without rewriting or omitting anything:\nprompt\n\nThe entire output image canvas must have exactly a 4:3 width-to-height aspect ratio, landscape orientation. Compose the image to fill that canvas edge to edge. Do not place a differently shaped picture inside a frame or add borders.',
      n: 3,
    })
    expect(submitBody).not.toHaveProperty('size')
    expect(submitBody).not.toHaveProperty('quality')
    expect(onCustomTaskEnqueued).toHaveBeenCalledOnce()
    expect(result.images).toHaveLength(3)
  })

  it('adds the transparent background hint when an async custom task rejects it', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ task_id: 'task-1' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        status: 'failed',
        error: 'Transparent background is not supported for this model.',
      }), { status: 200 }))

    await expect(callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        customProviders: [{
          id: 'custom-async-background',
          name: 'Custom Async Background',
          submit: {
            path: 'images/generations',
            body: { prompt: '$prompt', background: '$params.background' },
            taskIdPath: 'task_id',
          },
          poll: {
            path: 'images/tasks/{task_id}',
            statusPath: 'status',
            successValues: ['completed'],
            failureValues: ['failed'],
            errorPath: 'error',
            result: { b64JsonPaths: ['result.data.*.b64_json'] },
          },
        }],
        profiles: [{
          ...DEFAULT_SETTINGS.profiles[0],
          id: 'profile-custom-async-background',
          provider: 'custom-async-background',
          baseUrl: 'https://api.example.com/v1',
        }],
        activeProfileId: 'profile-custom-async-background',
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      nativeTransparentBackground: true,
      inputImageDataUrls: [],
    })).rejects.toThrow('请将「透明背景实现方式」切换为「本地后处理」')
  })

  it('rejects API proxy for async custom providers', async () => {
    vi.stubEnv('VITE_API_PROXY_AVAILABLE', 'true')
    const fetchMock = vi.spyOn(globalThis, 'fetch')

    await expect(callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        baseUrl: '',
        apiKey: 'test-key',
        apiProxy: true,
        customProviders: [{
          id: 'custom-async-proxy',
          name: 'Custom Async Proxy',
          template: 'http-image',
          submit: {
            path: 'images/generations',
            method: 'POST',
            contentType: 'json',
            body: { model: '$profile.model', prompt: '$prompt' },
            taskIdPath: 'task_id',
          },
          poll: {
            path: 'images/tasks/{task_id}',
            method: 'GET',
            intervalSeconds: 1,
            statusPath: 'status',
            successValues: ['done'],
            failureValues: ['failed'],
            result: { b64JsonPaths: ['data.*.b64_json'] },
          },
        }],
        profiles: [{
          ...DEFAULT_SETTINGS.profiles[0],
          id: 'profile-custom-async-proxy',
          provider: 'custom-async-proxy',
          baseUrl: '',
          apiKey: 'test-key',
          model: 'model',
          apiProxy: true,
        }],
        activeProfileId: 'profile-custom-async-proxy',
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      inputImageDataUrls: [],
    })).rejects.toThrow('异步任务的自定义服务商')

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('uses the same-origin API proxy path when API proxy is locked', async () => {
    vi.stubEnv('VITE_API_PROXY_AVAILABLE', 'true')
    vi.stubEnv('VITE_API_PROXY_LOCKED', 'true')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      data: [{ b64_json: 'aW1hZ2U=' }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    await callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        apiKey: 'test-key',
        apiProxy: false,
        baseUrl: 'http://api.example.com/v1',
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      inputImageDataUrls: [],
    })

    expect(fetchMock).toHaveBeenCalledWith(
      '/api-proxy/images/generations',
      expect.objectContaining({ method: 'POST' }),
    )
  })

  it('does not add cache request headers that require extra CORS allow-list entries', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      data: [{ b64_json: 'aW1hZ2U=' }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    await callImageApi({
      settings: { ...DEFAULT_SETTINGS, apiKey: 'test-key' },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      inputImageDataUrls: [],
    })

    const [, init] = fetchMock.mock.calls[0]
    const headers = (init as RequestInit).headers as Record<string, string>
    expect(headers).not.toHaveProperty('Pragma')
    expect(headers).not.toHaveProperty('Cache-Control')
    expect((init as RequestInit).cache).toBe('no-store')
  })

  it('ignores stored API proxy settings when the current deployment has no proxy', async () => {
    vi.stubEnv('VITE_API_PROXY_AVAILABLE', 'false')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      data: [{ b64_json: 'aW1hZ2U=' }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))

    await callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        apiKey: 'test-key',
        apiProxy: true,
        baseUrl: 'http://api.example.com/v1',
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      inputImageDataUrls: [],
    })

    expect(fetchMock).toHaveBeenCalledWith(
      'http://api.example.com/v1/images/generations',
      expect.objectContaining({ method: 'POST' }),
    )
  })

  it('polls custom async tasks immediately and keeps polling after transient network errors', async () => {
    vi.useFakeTimers()
    const onCustomTaskEnqueued = vi.fn()
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ task_id: 'task-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        data: {
          status: 'SUCCESS',
          data: {
            data: [{ b64_json: 'aW1hZ2U=' }],
          },
        },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))

    const promise = callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        baseUrl: 'https://api.example.com/v1',
        customProviders: [{
          id: 'custom-async',
          name: 'Custom Async',
          template: 'http-image',
          submit: {
            path: 'images/generations',
            method: 'POST',
            contentType: 'json',
            query: { async: 'true' },
            body: { model: '$profile.model', prompt: '$prompt' },
            taskIdPath: 'task_id',
          },
          poll: {
            path: 'images/tasks/{task_id}',
            method: 'GET',
            intervalSeconds: 1,
            statusPath: 'data.status',
            successValues: ['SUCCESS'],
            failureValues: ['FAILURE'],
            errorPath: 'data.fail_reason',
            result: {
              imageUrlPaths: ['data.data.data.*.url'],
              b64JsonPaths: ['data.data.data.*.b64_json'],
            },
          },
        }],
        profiles: [{
          ...DEFAULT_SETTINGS.profiles[0],
          id: 'profile-custom',
          provider: 'custom-async',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'test-key',
          model: 'model',
          timeout: 60,
        }],
        activeProfileId: 'profile-custom',
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      inputImageDataUrls: [],
      onCustomTaskEnqueued,
    })

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    expect(onCustomTaskEnqueued).toHaveBeenCalledWith({ taskId: 'task-1' })
    expect(fetchMock.mock.calls[1][0]).toBe('https://api.example.com/v1/images/tasks/task-1')
    await vi.advanceTimersByTimeAsync(1000)

    await expect(promise).resolves.toEqual({
      images: ['data:image/png;base64,aW1hZ2U='],
    })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('uses the built-in sub2api async endpoints and result mapping', async () => {
    const onCustomTaskEnqueued = vi.fn()
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({
        task_id: 'imgtask-1',
        status: 'processing',
      }), {
        status: 202,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        task_id: 'imgtask-1',
        status: 'completed',
        result: {
          data: [{ url: 'data:image/png;base64,aW1hZ2U=' }],
        },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))

    const result = await callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        baseUrl: 'https://sub2api.example.com/v1',
        apiKey: 'test-key',
        profiles: [{
          ...DEFAULT_SETTINGS.profiles[0],
          id: 'sub2api-profile',
          provider: 'sb2api-async',
          baseUrl: 'https://sub2api.example.com/v1',
          apiKey: 'test-key',
        }],
        activeProfileId: 'sub2api-profile',
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      inputImageDataUrls: [],
      onCustomTaskEnqueued,
    })

    expect(fetchMock.mock.calls[0][0]).toBe('https://sub2api.example.com/v1/images/generations/async')
    expect(JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))).toMatchObject({
      model: 'gpt-image-2.5-sunburst',
      prompt: 'prompt',
      n: 1,
    })
    expect(fetchMock.mock.calls[1][0]).toBe('https://sub2api.example.com/v1/images/tasks/imgtask-1')
    expect(onCustomTaskEnqueued).toHaveBeenCalledWith({ taskId: 'imgtask-1' })
    expect(result).toEqual({ images: ['data:image/png;base64,aW1hZ2U='] })
  })

  it('does not apply submit timeout to custom async polling after receiving a task id', async () => {
    vi.useFakeTimers()
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ task_id: 'task-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { status: 'IN_PROGRESS' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        data: {
          status: 'SUCCESS',
          data: {
            data: [{ b64_json: 'aW1hZ2U=' }],
          },
        },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))

    const promise = callImageApi({
      settings: {
        ...DEFAULT_SETTINGS,
        baseUrl: 'https://api.example.com/v1',
        customProviders: [{
          id: 'custom-async',
          name: 'Custom Async',
          template: 'http-image',
          submit: {
            path: 'images/generations',
            method: 'POST',
            contentType: 'json',
            query: { async: 'true' },
            body: { model: '$profile.model', prompt: '$prompt' },
            taskIdPath: 'task_id',
          },
          poll: {
            path: 'images/tasks/{task_id}',
            method: 'GET',
            intervalSeconds: 5,
            statusPath: 'data.status',
            successValues: ['SUCCESS'],
            failureValues: ['FAILURE'],
            result: {
              b64JsonPaths: ['data.data.data.*.b64_json'],
            },
          },
        }],
        profiles: [{
          ...DEFAULT_SETTINGS.profiles[0],
          id: 'profile-custom',
          provider: 'custom-async',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'test-key',
          model: 'model',
          timeout: 1,
        }],
        activeProfileId: 'profile-custom',
        timeout: 1,
      },
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
      inputImageDataUrls: [],
    })

    await vi.advanceTimersByTimeAsync(6000)

    await expect(promise).resolves.toEqual({
      images: ['data:image/png;base64,aW1hZ2U='],
    })
  })
})
