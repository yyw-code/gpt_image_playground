import { DEFAULT_STREAM_PARTIAL_IMAGES, type ApiProfile, type CustomProviderDefinition, type CustomProviderPollMapping, type CustomProviderResultMapping, type CustomProviderSubmitMapping, type ImageApiResponse, type ImageResponseItem, type ResponsesApiResponse, type ResponsesOutputItem, type TaskParams } from '../types'
import { dataUrlToBlob, imageDataUrlToPngBlob, maskDataUrlToPngBlob } from './canvasImage'
import { normalizeGrokImageResult } from './grokImage'
import { buildApiUrl, readClientDevProxyConfig, shouldUseApiProxy } from './devProxy'
import { getSiteProfileError, isSiteOfficialImageProfile, usesCodexCli } from './siteProfiles'
import {
  assertImageInputPayloadSize,
  assertMaskEditFileSize,
  appendStreamingFormatHint,
  createRequestTimeoutError,
  ImageRequestOutcomeUnknownError,
  readImageTransport,
  maybeAppendStreamingHint,
  type CallApiOptions,
  type CallApiResult,
  fetchImageUrlAsDataUrl,
  getApiErrorMessage,
  getDataUrlDecodedByteSize,
  getDataUrlEncodedByteSize,
  getResponsesImageResultBase64,
  isDataUrl,
  isHttpUrl,
  mergeActualParams,
  maybeAppendTransparentBackgroundHint,
  maybeAppendImageToolDroppedHint,
  MIME_MAP,
  normalizeBase64Image,
  pickActualParams,
  PROMPT_REWRITE_GUARD_PREFIX,
} from './imageApiShared'
import { getImageGenerationModel, getImageRequestParameters, supportsSiteResponsesFormats, usesImageAspectRatio } from './imageModels'
import { apiFetch, FetchConnectError } from './platform'
import { isEventStreamResponse, readJsonServerSentEvents } from './serverSentEvents'
import { appendImageAspectRatioPrompt, getRequestedImageAspectRatio } from './size'
import { IS_SITE_MODE } from './siteMode'
import { enqueueImageRequest } from './imageRequestQueue'

function getStreamPartialImages(profile: ApiProfile): number {
  return profile.streamPartialImages ?? DEFAULT_STREAM_PARTIAL_IMAGES
}

function appendQuery(path: string, query?: Record<string, string>): string {
  if (!query || !Object.keys(query).length) return path
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) params.set(key, value)
  return `${path}${path.includes('?') ? '&' : '?'}${params.toString()}`
}

function createOpenAICompatiblePaths() {
  return {
    generationPath: 'images/generations',
    editPath: 'images/edits',
  }
}

function getByPath(source: unknown, path: string | undefined): unknown {
  if (!path) return source
  return path.split('.').filter(Boolean).reduce<unknown>((current, key) => {
    if (current == null) return undefined
    if (/^\d+$/.test(key) && Array.isArray(current)) return current[Number(key)]
    if (typeof current === 'object') return (current as Record<string, unknown>)[key]
    return undefined
  }, source)
}

function getAllByPath(source: unknown, path: string | undefined): unknown[] {
  if (!path) return [source]
  const parts = path.split('.').filter(Boolean)
  let current: unknown[] = [source]

  for (const key of parts) {
    const next: unknown[] = []
    for (const item of current) {
      if (item == null) continue
      if (key === '*') {
        if (Array.isArray(item)) next.push(...item)
        else if (typeof item === 'object') next.push(...Object.values(item as Record<string, unknown>))
        continue
      }
      if (/^\d+$/.test(key) && Array.isArray(item)) {
        next.push(item[Number(key)])
        continue
      }
      if (typeof item === 'object') next.push((item as Record<string, unknown>)[key])
    }
    current = next
  }

  return current.flatMap((item) => Array.isArray(item) ? item : [item]).filter((item) => item != null)
}

function normalizeImageApiPayload(value: unknown): ImageApiResponse {
  if (Array.isArray(value)) return { data: value as ImageApiResponse['data'] }
  if (value && typeof value === 'object') return value as ImageApiResponse
  return { data: [] }
}

function createRequestHeaders(profile: ApiProfile): Record<string, string> {
  return {
    Authorization: `Bearer ${profile.apiKey}`,
  }
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function getStringValue(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key]
  return typeof value === 'string' && value.trim() ? value : undefined
}

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function getNumberValue(source: Record<string, unknown>, key: string): number | undefined {
  const value = source[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** 提取流式接口及 Responses 终态快照的错误，保留服务端原因。 */
function getStreamEventErrorMessage(event: Record<string, unknown>): string | null {
  const error = event.error
  if (isRecordValue(error)) {
    const message = getStringValue(error, 'message')
    if (message) return message
  }
  if (typeof error === 'string' && error.trim()) return error

  const type = getStringValue(event, 'type')
  if (type === 'error' || type?.endsWith('.failed') || type === 'response.incomplete') {
    if (isRecordValue(event.response)) {
      const detail = event.response.error ?? event.response.incomplete_details
      if (isRecordValue(detail)) {
        const message = getStringValue(detail, 'message') ?? getStringValue(detail, 'reason')
        if (message) return message
      }
    }
    return getStringValue(event, 'message') ?? '流式请求失败'
  }
  return null
}

/** 组装图片工具，仅发送模型与通道支持的原生参数，保留流式和遮罩协议。 */
function createResponsesImageTool(
  params: TaskParams,
  isEdit: boolean,
  profile: ApiProfile,
  maskDataUrl?: string,
  nativeTransparentBackground?: boolean,
): Record<string, unknown> {
  const tool: Record<string, unknown> = {
    type: 'image_generation',
    action: isEdit ? 'edit' : 'generate',
    ...getImageRequestParameters(params, profile),
  }
  const imageModel = getImageGenerationModel(profile)
  if (imageModel) tool.model = imageModel

  if (profile.streamImages) {
    tool.partial_images = getStreamPartialImages(profile)
  }

  if (nativeTransparentBackground) {
    tool.background = 'transparent'
  }

  if (maskDataUrl) {
    tool.input_image_mask = {
      image_url: maskDataUrl,
    }
  }

  return tool
}

function createResponsesInput(prompt: string, inputImageDataUrls: string[], allowPromptRewrite: boolean): unknown {
  const text = allowPromptRewrite ? prompt : `${PROMPT_REWRITE_GUARD_PREFIX}\n${prompt}`
  if (!inputImageDataUrls.length) return text

  return [
    {
      role: 'user',
      content: [
        { type: 'input_text', text },
        ...inputImageDataUrls.map((dataUrl) => ({
          type: 'input_image',
          image_url: dataUrl,
        })),
      ],
    },
  ]
}

/** 只取完整成图；兼容省略工具状态的最终输出，明确失败或未完成的图项不能当作原图。 */
function getCompletedResponsesImageBase64(item?: ResponsesOutputItem) {
  if (item?.type !== 'image_generation_call' || (item.status && item.status !== 'completed')) return
  return getResponsesImageResultBase64(item.result)
}

/** 从最终快照提取成图、回显参数与修改后的提示词；无成图时保留已有诊断。 */
function parseResponsesImageResults(payload: ResponsesApiResponse, fallbackMime: string): Array<{
  image: string
  actualParams?: Partial<TaskParams>
  revisedPrompt?: string
}> {
  const output = payload.output
  if (!Array.isArray(output) || !output.length) {
    const err = new Error('接口未返回图片数据')
    ;(err as any).rawResponsePayload = JSON.stringify(payload, null, 2)
    throw err
  }

  const results: Array<{ image: string; actualParams?: Partial<TaskParams>; revisedPrompt?: string }> = []

  for (const item of output) {
    const b64 = getCompletedResponsesImageBase64(item)
    if (b64) {
      results.push({
        image: normalizeBase64Image(b64, fallbackMime),
        actualParams: mergeActualParams(pickActualParams(item)),
        revisedPrompt: typeof item.revised_prompt === 'string' ? item.revised_prompt : undefined,
      })
    }
  }

  if (!results.length) {
    const err = new Error('接口没有返回可识别的图片数据，请查看原始响应内容确认服务商实际返回的数据结构。如果使用的是中转或兼容接口，建议创建并使用「自定义服务商」配置。')
    ;(err as any).rawResponsePayload = JSON.stringify(payload, null, 2)
    throw err
  }

  return results
}

async function parseImagesApiResponse(payload: ImageApiResponse, mime: string, signal?: AbortSignal): Promise<CallApiResult> {
  const data = payload.data
  if (!Array.isArray(data) || !data.length) {
    const err = new Error('接口没有返回图片数据，请查看原始响应内容确认服务商实际返回的数据结构。如果使用的是中转或兼容接口，建议创建并使用「自定义服务商」配置。')
    ;(err as any).rawResponsePayload = JSON.stringify(payload, null, 2)
    throw err
  }

  const images: string[] = []
  const rawImageUrls = data.map((item) => item.url).filter(isHttpUrl)
  const revisedPrompts: Array<string | undefined> = []
  try {
    for (const item of data) {
      const b64 = item.b64_json
      if (b64) {
        images.push(normalizeBase64Image(b64, mime))
        revisedPrompts.push(typeof item.revised_prompt === 'string' ? item.revised_prompt : undefined)
        continue
      }

      if (isHttpUrl(item.url) || isDataUrl(item.url)) {
        images.push(await fetchImageUrlAsDataUrl(item.url, mime, signal))
        revisedPrompts.push(typeof item.revised_prompt === 'string' ? item.revised_prompt : undefined)
      }
    }
  } catch (err) {
    if (rawImageUrls.length > 0 && err instanceof Error) {
      (err as any).rawImageUrls = rawImageUrls
    }
    throw err
  }

  if (!images.length) {
    const err = new Error('接口没有返回可识别的图片数据，请查看原始响应内容确认服务商实际返回的数据结构。如果使用的是中转或兼容接口，建议创建并使用「自定义服务商」配置。')
    ;(err as any).rawResponsePayload = JSON.stringify(payload, null, 2)
    throw err
  }

  const actualParams = mergeActualParams(
    pickActualParams(payload),
  )
  return {
    images,
    actualParams,
    actualParamsList: images.map(() => actualParams),
    revisedPrompts,
    ...(rawImageUrls.length ? { rawImageUrls } : {}),
  }
}

function eventToImageResponseItem(event: Record<string, unknown>): ImageResponseItem {
  return {
    b64_json: getStringValue(event, 'b64_json'),
    url: getStringValue(event, 'url'),
    revised_prompt: getStringValue(event, 'revised_prompt'),
    size: getStringValue(event, 'size'),
    quality: getStringValue(event, 'quality'),
    output_format: getStringValue(event, 'output_format'),
    output_compression: getNumberValue(event, 'output_compression'),
    moderation: getStringValue(event, 'moderation'),
  }
}

/** 读取单次 Images 生成或编辑，最终图到达时结束；批量可识别首个数据事件中的用户槽拒绝。 */
async function parseImagesApiStreamResponse(
  response: Response,
  mime: string,
  onPartialImage?: CallApiOptions['onPartialImage'],
  signal?: AbortSignal,
  userSlotSignal?: AbortSignal,
  callerSignal?: AbortSignal,
): Promise<CallApiResult> {
  const completedItems: ImageResponseItem[] = []
  let resultPayload: ImageApiResponse | null = null

  await readJsonServerSentEvents(response, (event) => {
    const type = getStringValue(event, 'type')
    const object = getStringValue(event, 'object')
    if (type === 'image_generation.partial_image' || type === 'image_edit.partial_image') {
      const b64 = getStringValue(event, 'b64_json')
      if (b64) {
        onPartialImage?.({
          image: normalizeBase64Image(b64, mime),
          partialImageIndex: getNumberValue(event, 'partial_image_index'),
        })
      }
      return
    }

    if (object === 'image.generation.result' || object === 'image.edit.result') {
      resultPayload = normalizeImageApiPayload(event)
      return
    }

    if (type === 'image_generation.completed' || type === 'image_edit.completed') {
      completedItems.push(eventToImageResponseItem(event))
    }
  }, {
    signals: [signal],
    userSlotSignal,
    callerSignal,
    isTerminalEvent: (event) => event.object === 'image.generation.result' || event.object === 'image.edit.result'
      || event.type === 'image_generation.completed' || event.type === 'image_edit.completed',
    formatErrorMessage: appendStreamingFormatHint,
    getEventErrorMessage: getStreamEventErrorMessage,
  })

  if (resultPayload) {
    return parseImagesApiResponse(resultPayload, mime, signal)
  }

  if (!completedItems.length) {
    if (userSlotSignal) throw new ImageRequestOutcomeUnknownError('流式接口未返回最终图片数据')
    throw new Error('流式接口未返回最终图片数据')
  }

  const images: string[] = []
  const rawImageUrls = completedItems.map((item) => item.url).filter(isHttpUrl)
  try {
    for (const item of completedItems) {
      if (item.b64_json) {
        images.push(normalizeBase64Image(item.b64_json, mime))
        continue
      }
      if (isHttpUrl(item.url) || isDataUrl(item.url)) {
        images.push(await fetchImageUrlAsDataUrl(item.url, mime, signal))
      }
    }
  } catch (err) {
    if (rawImageUrls.length > 0 && err instanceof Error) {
      (err as any).rawImageUrls = rawImageUrls
    }
    throw err
  }
  if (!images.length) throw new Error('流式接口未返回可用图片数据')

  const actualParamsList = completedItems.map((item) => mergeActualParams(pickActualParams(item)))
  const actualParams = mergeActualParams(
    actualParamsList[0],
    images.length > 1 ? { n: images.length } : undefined,
  )
  return {
    images,
    actualParams,
    actualParamsList,
    revisedPrompts: completedItems.map((item) => item.revised_prompt),
    ...(rawImageUrls.length ? { rawImageUrls } : {}),
  }
}

function getResponsesStreamPayload(event: Record<string, unknown>): ResponsesApiResponse | null {
  const response = event.response
  if (isRecordValue(response)) return response as ResponsesApiResponse

  const item = event.item
  if (isRecordValue(item) && item.type === 'image_generation_call') {
    return { output: [item as ResponsesOutputItem] }
  }

  return null
}

/** 合并先后交付的已完成图，整轮失败仍保留其独立成图；单图批次确认持久化后即可释放连接。 */
async function parseResponsesApiStreamResponse(
  response: Response,
  mime: string,
  opts: Pick<CallApiOptions, 'onPartialImage' | 'onImageItemCompleted' | 'commitBatchResult' | 'signal'>,
  signal: AbortSignal,
  userSlotSignal?: AbortSignal,
): Promise<CallApiResult> {
  let completedPayload: ResponsesApiResponse | null = null
  const outputItems: ResponsesOutputItem[] = []
  const pendingItems = new Map<number, ResponsesOutputItem>()
  let savedResult: CallApiResult | undefined
  let failedWithImages = false
  let committing = false

  await readJsonServerSentEvents(response, async (event) => {
    const type = getStringValue(event, 'type')
    if (type === 'response.image_generation_call.partial_image') {
      const b64 = getStringValue(event, 'partial_image_b64')
      if (b64) {
        opts.onPartialImage?.({
          image: normalizeBase64Image(b64, mime),
          partialImageIndex: getNumberValue(event, 'partial_image_index'),
        })
      }
      return
    }

    const payload = getResponsesStreamPayload(event)
    if (!payload) return

    if (type === 'response.output_item.done') {
      for (const item of payload.output ?? []) {
        if (!getCompletedResponsesImageBase64(item)) {
          // 个别兼容网关的 done 仍写 generating，需等该输出位的终态明确完成才能取图。
          const index = getNumberValue(event, 'output_index')
          if (index !== undefined && item?.type === 'image_generation_call' &&
              (item.status === 'generating' || item.status === 'in_progress') && getResponsesImageResultBase64(item.result)) {
            pendingItems.set(index, item)
          }
          continue
        }
        if (item.id && outputItems.some((existing) => existing.id === item.id)) continue
        outputItems.push(item)
        opts.onImageItemCompleted?.()
        if (opts.commitBatchResult) {
          const [result] = parseResponsesImageResults({ output: [item] }, mime)
          committing = true
          const actualParams = mergeActualParams(result.actualParams ?? {})
          const single = { images: [result.image], actualParams, actualParamsList: [actualParams], revisedPrompts: [result.revisedPrompt] }
          if (await opts.commitBatchResult(single)) savedResult = single
          committing = false
          if (savedResult) return
        }
      }
      return
    }

    if (type === 'response.completed') completedPayload = payload
  }, {
    signals: [signal],
    userSlotSignal,
    callerSignal: opts.signal,
    isTerminalEvent: (event) => Boolean(savedResult) || failedWithImages || event.type === 'response.completed',
    formatErrorMessage: appendStreamingFormatHint,
    getEventErrorMessage: (event) => {
      const message = getStreamEventErrorMessage(event)
      if (!message || !['error', 'response.failed', 'response.incomplete'].includes(String(event.type))) return message
      const snapshot = getResponsesStreamPayload(event)
      if (!outputItems.length && !(Array.isArray(snapshot?.output) && snapshot.output.some(getCompletedResponsesImageBase64))) return message
      completedPayload = snapshot
      failedWithImages = true
      return null
    },
  }).catch((error: unknown) => {
    // reader.read() 的断流或本地请求超时不应丢掉逐项最终图；主动停止和协议错误照常上报。
    if (committing || !outputItems.length || opts.signal?.aborted || !(error instanceof TypeError || error instanceof ImageRequestOutcomeUnknownError || signal.aborted)) throw error
  })

  if (savedResult) return savedResult
  const payload = completedPayload as ResponsesApiResponse | null
  if (!payload && !outputItems.length) {
    if (userSlotSignal) throw new ImageRequestOutcomeUnknownError('流式接口未返回最终图片数据')
    throw new Error('流式接口未返回最终图片数据')
  }
  const output = (Array.isArray(payload?.output) ? payload.output : []).map((item, index) => {
    const prior = pendingItems.get(index)
    if (item?.type === 'image_generation_call' && item.status === 'completed' && !getResponsesImageResultBase64(item.result) &&
        prior && (!item.id || !prior.id || item.id === prior.id)) {
      return { ...prior, ...item, result: prior.result }
    }
    return item
  })
  const omitted: ResponsesOutputItem[] = []
  for (const item of outputItems) {
    const index = output.findIndex((candidate) => candidate?.type === item.type && (item.id && candidate.id
      ? candidate.id === item.id : getResponsesImageResultBase64(candidate.result) === getResponsesImageResultBase64(item.result)))
    if (index < 0) omitted.push(item)
    else if (!getCompletedResponsesImageBase64(output[index])) output[index] = item
  }
  const imageResults = parseResponsesImageResults({ ...payload, output: [...omitted, ...output] }, mime)
  const actualParams = mergeActualParams(imageResults[0]?.actualParams ?? {})
  return {
    images: imageResults.map((result) => result.image),
    actualParams,
    actualParamsList: imageResults.map((result) => mergeActualParams(result.actualParams ?? {})),
    revisedPrompts: imageResults.map((result) => result.revisedPrompt),
  }
}

/** 按配置派发同步或异步图片请求；Grok 多图以独立单图请求保留部分成功结果。 */
export async function callOpenAICompatibleImageApi(opts: CallApiOptions, profile: ApiProfile, customProvider?: CustomProviderDefinition | null): Promise<CallApiResult> {
  if (customProvider) {
    const n = opts.params.n > 0 ? opts.params.n : 1
    const submitMapping = opts.inputImageDataUrls.length > 0 && customProvider.editSubmit
      ? customProvider.editSubmit
      : customProvider.submit
    const isAsync = Boolean(submitMapping.taskIdPath)
    if (!isAsync && (profile.provider === 'grok' || profile.codexCli && n > 1)) return callCustomHttpImageApiConcurrent(opts, profile, customProvider, n)
    return callCustomHttpImageApi(opts, profile, customProvider)
  }

  return profile.apiMode === 'responses'
    ? callResponsesImageApi(opts, profile)
    : callImagesApi(opts, profile)
}

/** 本站、有效 CLI 兼容模式及流式多图使用独立单图请求，合并成功结果与失败信息。 */
async function callImagesApi(opts: CallApiOptions, profile: ApiProfile): Promise<CallApiResult> {
  const n = opts.params.n > 0 ? opts.params.n : 1
  if (n > 1 && (usesCodexCli(profile) || profile.streamImages || IS_SITE_MODE && profile.provider === 'openai')) {
    return callImagesApiConcurrent(opts, profile, n)
  }

  return callOpenAIImageSingle(opts, profile)
}

/** 在共享队列拆分目标张数；保留每个位置的错误及官方图片组选择的质量。 */
async function callImagesApiConcurrent(opts: CallApiOptions, profile: ApiProfile, n: number): Promise<CallApiResult> {
  const singleOpts = {
    ...opts,
    params: {
      ...opts.params,
      n: 1,
      ...(usesCodexCli(profile) ? { quality: 'auto' as const } : {}),
    },
  }
  const results = await Promise.allSettled(
    Array.from({ length: n }).map((_, requestIndex) => callOpenAIImageSingle({
      ...singleOpts,
      onRequestState: (event) => opts.onRequestState?.({ ...event, requestIndex }),
      onPartialImage: opts.onPartialImage
        ? (partial) => opts.onPartialImage?.({ ...partial, requestIndex })
        : undefined,
    }, profile).then(async (result) => {
      await opts.onImageResult?.({ requestIndex, result })
      return result
    })),
  )

  return mergeConcurrentApiResults(results)
}

/** 调度一次 Images 或 Responses 生图；官方图片组共享账号槽，批次项在槽内等待最终图写盘。 */
async function callOpenAIImageSingle(opts: CallApiOptions, profile: ApiProfile): Promise<CallApiResult> {
  const request = profile.apiMode === 'responses' ? callResponsesImageApiImmediate : callImagesApiImmediate
  const commit = opts.commitBatchResult
  /** 逐项流已向调用方交付的图片无需在收到最终响应后重复写入。 */
  const run = async () => {
    if (!commit) return request(opts, profile)
    let delivered = false
    const result = await request({
      ...opts,
      commitBatchResult: (image) => {
        delivered = true
        return commit(image)
      },
    }, profile)
    if (!delivered && result.images.length) await commit(result)
    return result
  }
  if (!IS_SITE_MODE || profile.provider !== 'openai') return run()
  return enqueueImageRequest(run, {
    officialImageGroup: isSiteOfficialImageProfile(profile),
    agentBatch: opts.agentBatch,
    accountQuota: opts.accountQuota,
    beforeStart: opts.beforeStart,
    signal: opts.signal,
    isCancelled: opts.isCancelled,
    onState: (state, position) => opts.onRequestState?.({ requestIndex: 0, state, position }),
  })
}

/** 将调用者的取消传给在途请求，保留中止原因；返回解除监听的方法。 */
function forwardRequestAbort(controller: AbortController, signal?: AbortSignal) {
  const abort = () => controller.abort(signal?.reason)
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })
  return () => signal?.removeEventListener('abort', abort)
}

/** 获得槽位后提交生成或编辑请求，官方图片组按原生协议传参并使用默认 Base64 返回。 */
async function callImagesApiImmediate(opts: CallApiOptions, profile: ApiProfile): Promise<CallApiResult> {
  const { prompt: originalPrompt, params, inputImageDataUrls } = opts
  const aspectPrompt = usesImageAspectRatio(profile, opts.galleryTextToImage)
    ? appendImageAspectRatioPrompt(originalPrompt, params.size, getRequestedImageAspectRatio(params))
    : originalPrompt
  const prompt = usesCodexCli(profile) && !opts.settings.allowPromptRewrite
    ? `${PROMPT_REWRITE_GUARD_PREFIX}\n${aspectPrompt}`
    : aspectPrompt
  const isEdit = inputImageDataUrls.length > 0
  const mime = MIME_MAP[params.output_format] || 'image/png'
  const proxyConfig = readClientDevProxyConfig()
  const useApiProxy = shouldUseApiProxy(profile.apiProxy, proxyConfig)
  const requestHeaders = createRequestHeaders(profile)
  const paths = createOpenAICompatiblePaths()

  const controller = new AbortController()
  const detachAbort = forwardRequestAbort(controller, opts.signal)
  const userSlotSignal = IS_SITE_MODE && (opts.agentBatch || isSiteOfficialImageProfile(profile)) && profile.provider === 'openai' ? controller.signal : undefined
  const timeoutId = setTimeout(() => controller.abort(createRequestTimeoutError(profile.timeout)), profile.timeout * 1000)

  try {
    let response: Response

    if (isEdit) {
      const formData = new FormData()
      formData.append('model', profile.model)
      formData.append('prompt', prompt)
      for (const [key, value] of Object.entries(getImageRequestParameters(params, profile))) {
        formData.append(key, String(value))
      }
      if (opts.nativeTransparentBackground) {
        formData.append('background', 'transparent')
      }

      if (params.n > 1) {
        formData.append('n', String(params.n))
      }
      if (profile.responseFormatB64Json && !isSiteOfficialImageProfile(profile)) {
        formData.append('response_format', 'b64_json')
      }
      if (profile.streamImages) {
        formData.append('stream', 'true')
        formData.append('partial_images', String(getStreamPartialImages(profile)))
      }

      const imageBlobs: Blob[] = []
      for (let i = 0; i < inputImageDataUrls.length; i++) {
        const dataUrl = inputImageDataUrls[i]
        const blob = opts.maskDataUrl && i === 0
          ? await imageDataUrlToPngBlob(dataUrl)
          : await dataUrlToBlob(dataUrl)
        imageBlobs.push(blob)
      }

      const maskBlob = opts.maskDataUrl ? await maskDataUrlToPngBlob(opts.maskDataUrl) : null
      if (opts.maskDataUrl) {
        assertMaskEditFileSize('遮罩主图文件', imageBlobs[0]?.size ?? 0)
        assertMaskEditFileSize('遮罩文件', maskBlob?.size ?? 0)
      }
      assertImageInputPayloadSize(
        imageBlobs.reduce((sum, blob) => sum + blob.size, 0) + (maskBlob?.size ?? 0),
      )

      for (let i = 0; i < imageBlobs.length; i++) {
        const blob = imageBlobs[i]
        const ext = blob.type.split('/')[1] || 'png'
        formData.append('image[]', blob, `input-${i + 1}.${ext}`)
      }

      if (maskBlob) {
        formData.append('mask', maskBlob, 'mask.png')
      }

      response = await readImageTransport(apiFetch(buildApiUrl(profile.baseUrl, paths.editPath, proxyConfig, useApiProxy), {
        method: 'POST',
        headers: requestHeaders,
        cache: 'no-store',
        body: formData,
        signal: controller.signal,
      }), userSlotSignal, opts.signal)
    } else {
      const body: Record<string, unknown> = {
        model: profile.model,
        prompt,
        ...getImageRequestParameters(params, profile, opts.galleryTextToImage),
      }

      if (opts.nativeTransparentBackground) {
        body.background = 'transparent'
      }

      if (params.n > 1) {
        body.n = params.n
      }
      if (profile.responseFormatB64Json && !isSiteOfficialImageProfile(profile)) {
        body.response_format = 'b64_json'
      }
      if (profile.streamImages) {
        body.stream = true
        body.partial_images = getStreamPartialImages(profile)
      }

      response = await readImageTransport(apiFetch(buildApiUrl(profile.baseUrl, paths.generationPath, proxyConfig, useApiProxy), {
        method: 'POST',
        headers: {
          ...requestHeaders,
          'Content-Type': 'application/json',
        },
        cache: 'no-store',
        body: JSON.stringify(body),
        signal: controller.signal,
      }), userSlotSignal, opts.signal)
    }

    if (!response.ok) {
      const errorMessage = await getApiErrorMessage(response, userSlotSignal, isSiteOfficialImageProfile(profile))
      throw new Error(maybeAppendStreamingHint(errorMessage, response.status, profile.streamImages))
    }

    if (profile.streamImages && isEventStreamResponse(response)) {
      return await parseImagesApiStreamResponse(response, mime, opts.onPartialImage, controller.signal, userSlotSignal, opts.signal)
    }

    return await parseImagesApiResponse(JSON.parse(await readImageTransport(response.text(), userSlotSignal, opts.signal)) as ImageApiResponse, mime, controller.signal)
  } finally {
    detachAbort()
    clearTimeout(timeoutId)
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }, { once: true })
  })
}

function getTaskState(payload: unknown, poll: CustomProviderPollMapping): 'success' | 'failure' | 'pending' {
  const status = getByPath(payload, poll.statusPath)
  const statusText = typeof status === 'string' ? status : String(status ?? '')
  if (poll.successValues.includes(statusText)) return 'success'
  if (poll.failureValues.includes(statusText)) return 'failure'
  return 'pending'
}

function isRecoverablePollingError(err: unknown): boolean {
  if (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError') return true
  if (err instanceof FetchConnectError) return true
  const message = err instanceof Error ? err.message : String(err)
  return /abort|network|failed to fetch|fetch failed|load failed|timeout|连接|断开|中断/i.test(message)
}

function isRetryablePollingStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500
}

function buildTaskPath(path: string, taskId: string): string {
  return path
    .replace(/\{task_id\}/g, encodeURIComponent(taskId))
    .replace(/\{taskId\}/g, encodeURIComponent(taskId))
}

function resolveTemplateValue(value: unknown, context: Record<string, unknown>): unknown {
  if (typeof value === 'string' && value.startsWith('$')) {
    return getByPath(context, value.slice(1))
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveTemplateValue(item, context)).filter((item) => item !== undefined && item !== null)
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .map(([key, item]) => [key, resolveTemplateValue(item, context)] as const)
      .filter(([, item]) => item !== undefined && item !== null && (!Array.isArray(item) || item.length > 0))
    return Object.fromEntries(entries)
  }
  return value
}

/** 组装自定义供应商模板上下文；兼容通道按目标比例追加提示，模板中省略隐藏的原生参数。 */
function createCustomProviderContext(opts: CallApiOptions, profile: ApiProfile) {
  const aspectPrompt = usesImageAspectRatio(profile)
    ? appendImageAspectRatioPrompt(opts.prompt, opts.params.size, getRequestedImageAspectRatio(opts.params))
    : opts.prompt
  const prompt = profile.codexCli && !opts.settings.allowPromptRewrite
    ? `${PROMPT_REWRITE_GUARD_PREFIX}\n${aspectPrompt}`
    : aspectPrompt
  const params = {
    ...opts.params,
    ...(opts.nativeTransparentBackground ? { background: 'transparent' } : {}),
    ...(profile.codexCli ? {
      size: undefined, quality: undefined, complexity: undefined,
      output_format: undefined, output_compression: undefined, moderation: undefined,
      background: undefined, transparent_output: undefined,
    } : {}),
    ...(profile.provider === 'grok' ? {
      quality: profile.model === 'grok-imagine-image-2.0' ? opts.params.quality : undefined,
      aspect_ratio: opts.params.aspect_ratio === 'auto' ? undefined : opts.params.aspect_ratio,
    } : {}),
  }

  return {
    profile,
    prompt,
    params,
    inputImages: {
      dataUrls: opts.inputImageDataUrls.length ? opts.inputImageDataUrls : undefined,
      count: opts.inputImageDataUrls.length,
    },
    mask: {
      dataUrl: opts.maskDataUrl,
    },
  }
}

function renderQuery(query: Record<string, string> | undefined, context: Record<string, unknown>): Record<string, string> | undefined {
  if (!query) return undefined
  const entries = Object.entries(query)
    .map(([key, value]) => [key, resolveTemplateValue(value, context)] as const)
    .filter(([, value]) => value !== undefined && value !== null && String(value) !== '')
    .map(([key, value]) => [key, String(value)] as const)
  return entries.length ? Object.fromEntries(entries) : undefined
}

async function createCustomMultipartBody(mapping: CustomProviderSubmitMapping, opts: CallApiOptions, context: Record<string, unknown>): Promise<FormData> {
  const formData = new FormData()
  const body = resolveTemplateValue(mapping.body ?? {}, context)
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
      if (value === undefined || value === null) continue
      if (Array.isArray(value)) {
        for (const item of value) formData.append(key, String(item))
      } else {
        formData.append(key, String(value))
      }
    }
  }

  const needsInputImages = mapping.files?.some((file) => file.source === 'inputImages')
  const needsMask = mapping.files?.some((file) => file.source === 'mask')
  const imageBlobs: Blob[] = []
  if (needsInputImages) {
    for (let i = 0; i < opts.inputImageDataUrls.length; i++) {
      const dataUrl = opts.inputImageDataUrls[i]
      const blob = opts.maskDataUrl && i === 0 ? await imageDataUrlToPngBlob(dataUrl) : await dataUrlToBlob(dataUrl)
      imageBlobs.push(blob)
    }
  }
  const maskBlob = needsMask && opts.maskDataUrl ? await maskDataUrlToPngBlob(opts.maskDataUrl) : null
  if (opts.maskDataUrl && (needsInputImages || needsMask)) {
    assertMaskEditFileSize('遮罩主图文件', imageBlobs[0]?.size ?? 0)
    assertMaskEditFileSize('遮罩文件', maskBlob?.size ?? 0)
  }
  assertImageInputPayloadSize(imageBlobs.reduce((sum, blob) => sum + blob.size, 0) + (maskBlob?.size ?? 0))

  for (const file of mapping.files ?? []) {
    if (file.source === 'inputImages') {
      for (let i = 0; i < imageBlobs.length; i++) {
        const blob = imageBlobs[i]
        const ext = blob.type.split('/')[1] || 'png'
        formData.append(file.field, blob, `input-${i + 1}.${ext}`)
      }
    } else if (file.source === 'mask' && maskBlob) {
      formData.append(file.field, maskBlob, 'mask.png')
    }
  }

  return formData
}

async function extractCustomImages(payload: unknown, result: CustomProviderResultMapping, mime: string, signal?: AbortSignal): Promise<CallApiResult> {
  const images: string[] = []
  const imageUrls = (result.imageUrlPaths ?? []).flatMap((path) =>
    getAllByPath(payload, path).filter((value): value is string => isHttpUrl(value) || isDataUrl(value)),
  )
  const rawImageUrls = imageUrls.filter(isHttpUrl)
  try {
    for (const path of result.b64JsonPaths ?? []) {
      for (const value of getAllByPath(payload, path)) {
        if (typeof value === 'string' && value.trim()) images.push(normalizeBase64Image(value, mime))
      }
    }
    for (const url of imageUrls) {
      images.push(await fetchImageUrlAsDataUrl(url, mime, signal))
    }
  } catch (err) {
    if (rawImageUrls.length > 0 && err instanceof Error) {
      (err as any).rawImageUrls = rawImageUrls
    }
    throw err
  }

  if (!images.length) {
    const err = new Error('接口没有返回可识别的图片数据，请查看原始响应内容确认接口实际返回的数据结构，并根据 API 文档调整「自定义服务商」配置中的结果提取路径。')
    ;(err as any).rawResponsePayload = JSON.stringify(payload, null, 2)
    throw err
  }
  return { images, ...(rawImageUrls.length ? { rawImageUrls } : {}) }
}

async function submitCustomRequest(mapping: CustomProviderSubmitMapping, opts: CallApiOptions, profile: ApiProfile, controller: AbortController, proxyConfig: ReturnType<typeof readClientDevProxyConfig>, useApiProxy: boolean): Promise<unknown> {
  const requestHeaders = createRequestHeaders(profile)
  const context = createCustomProviderContext(opts, profile)
  const method = mapping.method ?? 'POST'
  const contentType = mapping.contentType ?? 'json'
  const path = appendQuery(mapping.path, renderQuery(mapping.query, context))
  const headers: Record<string, string> = { ...requestHeaders }
  let body: BodyInit | undefined

  if (method !== 'GET') {
    if (contentType === 'multipart') {
      const formData = await createCustomMultipartBody(mapping, opts, context)
      if (profile.responseFormatB64Json) {
        formData.append('response_format', 'b64_json')
      }
      body = formData
    } else {
      assertImageInputPayloadSize(
        opts.inputImageDataUrls.reduce((sum, dataUrl) => sum + getDataUrlEncodedByteSize(dataUrl), 0) +
          (opts.maskDataUrl ? getDataUrlEncodedByteSize(opts.maskDataUrl) : 0),
      )
      headers['Content-Type'] = 'application/json'
      const resolved = resolveTemplateValue(mapping.body ?? {}, context)
      if (profile.responseFormatB64Json && resolved && typeof resolved === 'object' && !Array.isArray(resolved)) {
        (resolved as Record<string, unknown>).response_format = 'b64_json'
      }
      body = JSON.stringify(resolved)
    }
  }

  const response = await apiFetch(buildApiUrl(profile.baseUrl, path, proxyConfig, useApiProxy), {
    method,
    headers,
    cache: 'no-store',
    body,
    signal: controller.signal,
  })

  if (!response.ok) {
    const errorMessage = await getApiErrorMessage(response)
    throw new Error(maybeAppendStreamingHint(errorMessage, response.status, profile.streamImages))
  }
  return response.json()
}

async function pollCustomTaskResult(
  profile: ApiProfile,
  poll: CustomProviderPollMapping,
  taskId: string,
  mime: string,
  signal?: AbortSignal,
): Promise<CallApiResult> {
  const proxyConfig = readClientDevProxyConfig()
  const requestHeaders = createRequestHeaders(profile)
  let isFirstPoll = true

  while (true) {
    if (isFirstPoll) {
      isFirstPoll = false
    } else if (signal) {
      await sleep((poll.intervalSeconds ?? 5) * 1000, signal)
    } else {
      await new Promise((resolve) => setTimeout(resolve, (poll.intervalSeconds ?? 5) * 1000))
    }

    const taskPath = appendQuery(buildTaskPath(poll.path, taskId), poll.query)
    let taskPayload: unknown
    try {
      const taskResponse = await apiFetch(buildApiUrl(profile.baseUrl, taskPath, proxyConfig, false), {
        method: poll.method ?? 'GET',
        headers: requestHeaders,
        cache: 'no-store',
        signal,
      })

      if (!taskResponse.ok) {
        if (isRetryablePollingStatus(taskResponse.status)) {
          // 不读的响应体要主动取消，否则客户端中连接会保留到服务端发完为止
          void taskResponse.body?.cancel().catch(() => undefined)
          continue
        }
        throw new Error(await getApiErrorMessage(taskResponse))
      }

      taskPayload = await taskResponse.json()
    } catch (err) {
      if (!signal?.aborted && isRecoverablePollingError(err)) continue
      throw err
    }

    const state = getTaskState(taskPayload, poll)
    if (state === 'failure') {
      const message = getByPath(taskPayload, poll.errorPath) || getByPath(taskPayload, 'message') || getByPath(taskPayload, 'data.fail_reason') || getByPath(taskPayload, 'error.message')
      const errorMessage = typeof message === 'string' && message.trim() ? message : '异步任务失败'
      throw new Error(maybeAppendTransparentBackgroundHint(errorMessage))
    }
    if (state === 'success') {
      try {
        return await extractCustomImages(taskPayload, poll.result, mime, signal)
      } catch (err) {
        if (!signal?.aborted && isRecoverablePollingError(err)) continue
        throw err
      }
    }
  }
}

/** 恢复自定义异步任务；轮询前检查本站连接，拒绝使用旧外站密钥。 */
export async function getCustomQueuedImageResult(
  profile: ApiProfile,
  customProvider: CustomProviderDefinition,
  taskId: string,
  params: TaskParams,
): Promise<CallApiResult> {
  const siteError = getSiteProfileError(profile)
  if (siteError) throw new Error(siteError)
  if (!customProvider.poll) throw new Error('自定义异步任务缺少 poll 配置')
  const mime = MIME_MAP[params.output_format] || 'image/png'
  return pollCustomTaskResult(profile, customProvider.poll, taskId, mime)
}

/** 根据 Manifest 提交图片请求；Grok 在独立请求内校验图片格式，使多图可保留部分成功。 */
async function callCustomHttpImageApi(opts: CallApiOptions, profile: ApiProfile, customProvider: CustomProviderDefinition): Promise<CallApiResult> {
  const { params, inputImageDataUrls } = opts
  const isEdit = inputImageDataUrls.length > 0
  const mime = MIME_MAP[params.output_format] || 'image/png'
  const controller = new AbortController()
  let timeoutId: ReturnType<typeof setTimeout> | null = setTimeout(() => controller.abort(createRequestTimeoutError(profile.timeout)), profile.timeout * 1000)

  try {
    const proxyConfig = readClientDevProxyConfig()
    const useApiProxy = shouldUseApiProxy(profile.apiProxy, proxyConfig)
    const submitMapping = isEdit && customProvider.editSubmit ? customProvider.editSubmit : customProvider.submit
    if (useApiProxy && (submitMapping.method ?? 'POST') !== 'POST') {
      throw new Error('API 代理暂不支持使用 GET 提交的自定义服务商。请关闭 API 代理，或改用 POST 提交的自定义服务商配置。')
    }
    if (useApiProxy && (submitMapping.taskIdPath || customProvider.poll)) {
      throw new Error('API 代理暂不支持使用异步任务的自定义服务商。请关闭 API 代理，或改用同步返回图片的自定义服务商配置。')
    }
    const submitPayload = await submitCustomRequest(submitMapping, opts, profile, controller, proxyConfig, useApiProxy)
    const taskIdValue = submitMapping.taskIdPath ? getByPath(submitPayload, submitMapping.taskIdPath) : undefined
    const taskId = typeof taskIdValue === 'string' ? taskIdValue.trim() : String(taskIdValue ?? '').trim()
    if (submitMapping.taskIdPath && !taskId) {
      const err = new Error('无法从响应中提取异步任务 ID，请查看原始响应内容确认接口实际返回的数据结构，并根据 API 文档调整「自定义服务商」配置中的 taskIdPath。')
      ;(err as any).rawResponsePayload = JSON.stringify(submitPayload, null, 2)
      throw err
    }
    if (!taskId) {
      const result = await extractCustomImages(submitPayload, submitMapping.result ?? {}, mime, controller.signal)
      return profile.provider === 'grok' ? normalizeGrokImageResult(result) : result
    }
    if (!customProvider.poll) throw new Error('异步接口返回了 task_id，但服务商配置缺少 poll')
    opts.onCustomTaskEnqueued?.({ taskId })
    if (timeoutId) {
      clearTimeout(timeoutId)
      timeoutId = null
    }
    return pollCustomTaskResult(profile, customProvider.poll, taskId, mime, controller.signal)
  } finally {
    if (timeoutId) clearTimeout(timeoutId)
  }
}

function mergeConcurrentApiResults(results: PromiseSettledResult<CallApiResult>[]): CallApiResult {
  const successfulResults = results
    .filter((result): result is PromiseFulfilledResult<CallApiResult> => result.status === 'fulfilled')
    .map((result) => result.value)
  if (!successfulResults.length) {
    const firstError = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')!
    throw firstError.reason
  }

  const images = successfulResults.flatMap((result) => result.images)
  const actualParamsList = successfulResults.flatMap((result) =>
    result.actualParamsList?.length ? result.actualParamsList : result.images.map(() => result.actualParams),
  )
  const revisedPrompts = successfulResults.flatMap((result) =>
    result.revisedPrompts?.length ? result.revisedPrompts : result.images.map(() => undefined),
  )
  const rawImageUrls = successfulResults.flatMap((result) => result.rawImageUrls ?? [])
  const failedRequests = results.flatMap((result, requestIndex) =>
    result.status === 'rejected' ? [{ requestIndex, error: getErrorMessage(result.reason) }] : [],
  )

  return {
    images,
    actualParams: mergeActualParams(successfulResults[0].actualParams ?? {}, { n: images.length }),
    actualParamsList,
    revisedPrompts,
    ...(rawImageUrls.length ? { rawImageUrls } : {}),
    ...(failedRequests.length ? { failedRequests } : {}),
  }
}

/** 合并独立请求结果；Grok 同页面最多并发十张，单张结束即保存并补位，取消等待项不再请求。 */
async function callCustomHttpImageApiConcurrent(
  opts: CallApiOptions,
  profile: ApiProfile,
  customProvider: CustomProviderDefinition,
  n: number,
): Promise<CallApiResult> {
  const results = await Promise.allSettled(Array.from({ length: n }, (_, requestIndex) => {
    const worker = async () => {
      const result = await callCustomHttpImageApi({ ...opts, params: { ...opts.params, n: 1 } }, profile, customProvider)
      await opts.onImageResult?.({ requestIndex, result })
      return result
    }
    return profile.provider === 'grok' ? enqueueImageRequest(worker, {
      lane: 'grok', signal: opts.signal, isCancelled: opts.isCancelled,
      onState: (state, position) => opts.onRequestState?.({ requestIndex, state, position }),
    }) : worker()
  }))
  return mergeConcurrentApiResults(results)
}

/** 拆分 Responses 图片请求并保留各输出位置，本站共享单图队列。 */
async function callResponsesImageApi(opts: CallApiOptions, profile: ApiProfile): Promise<CallApiResult> {
  const n = opts.params.n > 0 ? opts.params.n : 1
  if (n === 1) {
    return callOpenAIImageSingle(opts, profile)
  }

  const promises = Array.from({ length: n }).map((_, requestIndex) => callOpenAIImageSingle({
    ...opts,
    params: { ...opts.params, n: 1 },
    onRequestState: (event) => opts.onRequestState?.({ ...event, requestIndex }),
    onPartialImage: opts.onPartialImage
      ? (partial) => opts.onPartialImage?.({ ...partial, requestIndex })
      : undefined,
  }, profile).then(async (result) => {
    await opts.onImageResult?.({ requestIndex, result })
    return result
  }))
  const results = await Promise.allSettled(promises)
  return mergeConcurrentApiResults(results)
}

/** 提交 Responses 图片工具，保留目标比例并传递超时或主动停止；本站图片组的临时限流交回队列。 */
async function callResponsesImageApiImmediate(opts: CallApiOptions, profile: ApiProfile): Promise<CallApiResult> {
  const { prompt, params, inputImageDataUrls } = opts
  const requestPrompt = usesImageAspectRatio(profile)
    ? appendImageAspectRatioPrompt(prompt, params.size, getRequestedImageAspectRatio(params))
    : prompt
  const mime = MIME_MAP[params.output_format] || 'image/png'
  const proxyConfig = readClientDevProxyConfig()
  const useApiProxy = shouldUseApiProxy(profile.apiProxy, proxyConfig)
  const requestHeaders = createRequestHeaders(profile)
  const controller = new AbortController()
  const detachAbort = forwardRequestAbort(controller, opts.signal)
  const userSlotSignal = IS_SITE_MODE && (opts.agentBatch || isSiteOfficialImageProfile(profile)) && profile.provider === 'openai' ? controller.signal : undefined
  const timeoutId = setTimeout(() => controller.abort(createRequestTimeoutError(profile.timeout)), profile.timeout * 1000)

  try {
    if (opts.maskDataUrl) {
      assertMaskEditFileSize('遮罩主图文件', getDataUrlDecodedByteSize(inputImageDataUrls[0] ?? ''))
      assertMaskEditFileSize('遮罩文件', getDataUrlDecodedByteSize(opts.maskDataUrl))
    }
    assertImageInputPayloadSize(
      inputImageDataUrls.reduce((sum, dataUrl) => sum + getDataUrlEncodedByteSize(dataUrl), 0) +
        (opts.maskDataUrl ? getDataUrlEncodedByteSize(opts.maskDataUrl) : 0),
    )

    const body: Record<string, unknown> = {
      model: profile.model,
      input: createResponsesInput(supportsSiteResponsesFormats(profile) ? `Generate exactly one image. Call the image generation tool only once.\n\n${requestPrompt}` : requestPrompt, inputImageDataUrls, opts.settings.allowPromptRewrite),
      tools: [createResponsesImageTool(params, inputImageDataUrls.length > 0, profile, opts.maskDataUrl, opts.nativeTransparentBackground)],
      tool_choice: 'required',
      ...(supportsSiteResponsesFormats(profile) ? { stream: false, parallel_tool_calls: false } : {}),
    }
    if (profile.reasoningEffort) body.reasoning = { effort: profile.reasoningEffort }
    if (profile.streamImages) {
      body.stream = true
    }

    const response = await readImageTransport(apiFetch(buildApiUrl(profile.baseUrl, 'responses', proxyConfig, useApiProxy), {
      method: 'POST',
      headers: {
        ...requestHeaders,
        'Content-Type': 'application/json',
      },
      cache: 'no-store',
      body: JSON.stringify(body),
      signal: controller.signal,
    }), userSlotSignal, opts.signal)

    if (!response.ok) {
      const errorMessage = await getApiErrorMessage(response, userSlotSignal, isSiteOfficialImageProfile(profile))
      throw new Error(maybeAppendStreamingHint(maybeAppendImageToolDroppedHint(errorMessage), response.status, profile.streamImages))
    }

    if (profile.streamImages && isEventStreamResponse(response)) {
      return await parseResponsesApiStreamResponse(response, mime, opts, controller.signal, userSlotSignal)
    }

    const payload = JSON.parse(await readImageTransport(response.text(), userSlotSignal, opts.signal)) as ResponsesApiResponse
    const imageResults = parseResponsesImageResults(payload, mime)
    const actualParams = mergeActualParams(
      imageResults[0]?.actualParams ?? {},
    )
    return {
      images: imageResults.map((result) => result.image),
      actualParams,
      actualParamsList: imageResults.map((result) =>
        mergeActualParams(result.actualParams ?? {}),
      ),
      revisedPrompts: imageResults.map((result) => result.revisedPrompt),
    }
  } finally {
    detachAbort()
    clearTimeout(timeoutId)
  }
}
