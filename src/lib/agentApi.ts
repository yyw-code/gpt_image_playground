import { DEFAULT_AGENT_MAX_TOOL_ROUNDS, DEFAULT_STREAM_PARTIAL_IMAGES, type ApiProfile, type AppSettings, type ResponsesApiResponse, type ResponsesOutputItem, type TaskParams } from '../types'
import { buildApiUrl, readClientDevProxyConfig, shouldUseApiProxy } from './devProxy'
import { appendStreamingFormatHint, createRequestTimeoutError, ImageRequestOutcomeUnknownError, readImageTransport, getApiErrorMessage, getResponsesImageResultBase64, maybeAppendImageToolDroppedHint, maybeAppendStreamingHint, MIME_MAP, normalizeBase64Image, pickActualParams, PROMPT_REWRITE_GUARD_PREFIX } from './imageApiShared'
import { getImageGenerationModel, getImageRequestParameters, usesImageAspectRatio } from './imageModels'
import { apiFetch } from './platform'
import { getSiteProfileError, isSiteOfficialImageProfile } from './siteProfiles'
import { normalizeResponsesOutputItems } from './responsesOutputState'
import { isEventStreamResponse, readJsonServerSentEvents, throwIfAborted } from './serverSentEvents'
import { appendImageAspectRatioPrompt, getImageAspectRatioInstruction, getRequestedImageAspectRatio } from './size'
import { IS_SITE_MODE } from './siteMode'
import { enqueueImageRequest, type ImageQueueQuota } from './imageRequestQueue'
import { SiteImageRateLimitError } from './siteUserConcurrency'
import { prepareSiteImageQuota } from './siteImageQuota'

export interface AgentApiResultImage {
  toolCallId?: string
  action?: string
  dataUrl: string
  actualParams?: Partial<TaskParams>
  revisedPrompt?: string
}

export interface AgentApiImageToolFailure {
  toolCallId: string
  error: string
}

export interface AgentApiResult {
  responseId?: string
  /** 已有可交付输出但回合失败时的原因；调用方应先保存图片，再结束回合。 */
  responseError?: string
  text: string
  images: AgentApiResultImage[]
  outputItems: ResponsesApiResponse['output']
  rawResponsePayload?: string
}

const AGENT_IMAGE_INSTRUCTIONS = [
  'You are an image-generation assistant in a multi-turn gallery app.',
  '',
  '## Progressive Batch Generation',
  'For multi-image requests, use a progressive batching strategy to ensure consistency:',
  '  1. **Base Reference First:** If the images need to share a consistent style, character, or layout (e.g. PPT slides, storyboards), generate ONE primary image first to establish the visual baseline, then call continue_generation to get another round.',
  '  2. **Batch Remaining Tasks:** Once the base reference is available, list all remaining images to be generated. The app will generate them concurrently for you. In your descriptions, explicitly instruct to reference the base image to maintain consistency.',
  '  3. **Independent Images:** If the requested images are completely independent (e.g. "3 different cats"), generate them together in ONE response. Do NOT generate them one by one across multiple responses.',
  'As the turn continues, output a brief progress note before each tool call.',
  'For single-image requests, generate directly without any listing.',
  '',
  '## Generating images',
  '- One image_generation call per distinct image. Never collage.',
  '- Dependent images (a later image needs to reference an earlier one) → generate the prerequisite first, then call continue_generation. The next round will have the result available as `<ref id="..." />`.',
  '- Only generate when explicitly requested; otherwise reply with text.',
  '- Preserve the user\'s original intent faithfully. Never substitute requested subjects for copyright/trademark reasons.',
  '',
  '## Reference tags and generated images in context',
  'NEVER output `<ref>`, `<available_refs>`, `<removed_ref>`, or any XML reference tags in visible assistant text — the system injects them automatically and your raw output will be shown directly to the user.',
  '- Previously generated images are injected as user messages containing the actual image (input_image) followed by a `<ref id="round-N-image-M" prompt="..." />` tag identifying it.',
  '- Deleted images appear as `<removed_ref id="..." />` without an accompanying image — do not reference them.',
  '- In user messages: `<ref id="..." />` may also point to user-attached/cited images.',
  '- In generate_image_batch tool arguments, include matching `<ref id="..." />` tags inside each image prompt when the prompt refers to a reference image. Do not use separate bare reference ids.',
  'Resolve user mentions ("the first image") to the matching id. Only use existing ids in image_generation prompts and generate_image_batch prompts.',
].join('\n')

const AGENT_MATH_FORMATTING_INSTRUCTIONS = [
  '## Math formatting',
  '- When a response contains mathematical formulas, output them using Markdown math delimiters supported by this app.',
  '- Use `$...$` for inline formulas.',
  '- Use block math with opening and closing `$$` on their own lines for display formulas.',
  '- Do not use LaTeX delimiters like `\\(...\\)` or `\\[...\\]` in visible assistant text.',
].join('\n')

/** 生成 Agent 工具策略；要求站点/兼容图片通道的每次单图、参考图和批量调用遵循目标画布比例。 */
function createAgentInstructions(settings: AppSettings, params: TaskParams, imageProfile: ApiProfile) {
  const maxToolRounds = Number.isFinite(settings.agentMaxToolRounds)
    ? Math.max(1, Math.trunc(settings.agentMaxToolRounds))
    : DEFAULT_AGENT_MAX_TOOL_ROUNDS
  const imageToolInstruction = settings.agentApiConfigMode === 'hybrid'
    ? 'Use generate_image for single-image requests and generate_image_batch for concurrent multi-image requests. The built-in image_generation tool is not available in this session.'
    : 'Use image_generation for single-image requests and generate_image_batch for concurrent multi-image requests.'
  const imageInstructions = settings.agentApiConfigMode === 'hybrid'
    ? AGENT_IMAGE_INSTRUCTIONS.replace(/image_generation/g, 'generate_image')
    : AGENT_IMAGE_INSTRUCTIONS
  const instructions = [
    imageInstructions,
    '',
    '## Tool policy',
    `- Current maximum tool-use rounds for this Agent turn: ${maxToolRounds}.`,
    `- ${imageToolInstruction}`,
    '- Call continue_generation ONLY when you have generated a prerequisite image and need another round to generate dependent images. Do NOT call it when the task is complete.',
    '- When web_search is available, use it only when current external information would improve the answer or the user asks for research/news/facts.',
    '- When the requested task is complete, stop calling tools and provide the final response.',
  ]

  if (usesImageAspectRatio(imageProfile)) {
    const aspectInstruction = getImageAspectRatioInstruction(params.size, getRequestedImageAspectRatio(params))
    if (aspectInstruction) instructions.push('', `- Append this composition instruction to every image prompt, including reference-image edits and batch items: "${aspectInstruction}"`)
  }

  if (settings.agentMathFormattingPrompt) instructions.push('', AGENT_MATH_FORMATTING_INSTRUCTIONS)

  return instructions.join('\n')
}

const AGENT_TITLE_INSTRUCTIONS = [
  'Generate a concise conversation title from the first user message.',
  'Output exactly one XML element in this form: <title>short title</title>',
  'Do not output markdown, code fences, explanations, attributes, or additional XML elements.',
  'Use the main language of the user message. Chinese titles should be no more than 12 characters. English titles should be no more than 5 words.',
  'Escape XML special characters when necessary.',
].join('\n')

const AGENT_TITLE_MAX_LENGTH = 28

function createHeaders(profile: ApiProfile): Record<string, string> {
  return {
    Authorization: `Bearer ${profile.apiKey}`,
    'Content-Type': 'application/json',
  }
}

/** 按图片模型和通道组装 Agent 工具，官方图片组的原生透明背景交给工具处理。 */
function createImageTool(params: TaskParams, profile: ApiProfile, maskDataUrl?: string): Record<string, unknown> {
  const tool: Record<string, unknown> = {
    type: 'image_generation',
    action: 'auto',
    ...getImageRequestParameters(params, profile),
  }
  const imageModel = getImageGenerationModel(profile)
  if (imageModel) tool.model = imageModel
  if (isSiteOfficialImageProfile(profile) && params.transparent_output && profile.transparentBackgroundMethod === 'api') tool.background = 'transparent'

  if (profile.streamImages) {
    tool.partial_images = profile.streamPartialImages ?? DEFAULT_STREAM_PARTIAL_IMAGES
  }

  if (maskDataUrl) {
    tool.input_image_mask = {
      image_url: maskDataUrl,
    }
  }

  return tool
}

function createGenerateImageFunctionTool() {
  return {
    type: 'function',
    name: 'generate_image',
    description: [
      'Generate one image through the app image API. Use this for single-image requests or prerequisite/base images that later images must reference.',
      'The prompt must be self-contained and include full visual style descriptions.',
      'If it refers to an existing image, include the corresponding XML tag, e.g. <ref id="round-1-image-1" />, inside the prompt so the app can attach the reference image automatically.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'Short stable identifier for this image, e.g. "cover", "base_character", "scene_1".',
        },
        prompt: {
          type: 'string',
          description: 'Complete image generation prompt with all visual details. Include matching XML ref tags when referring to existing images.',
        },
      },
      required: ['id', 'prompt'],
      additionalProperties: false,
    },
    strict: true,
  }
}

function createAgentTools(params: TaskParams, profile: ApiProfile, settings: AppSettings, maskDataUrl?: string): Array<Record<string, unknown>> {
  const tools: Array<Record<string, unknown>> = settings.agentApiConfigMode === 'hybrid'
    ? [createGenerateImageFunctionTool()]
    : [createImageTool(params, profile, maskDataUrl)]
  const singleImageToolInstruction = settings.agentApiConfigMode === 'hybrid'
    ? 'For single images or prerequisite/base images, use the generate_image tool instead.'
    : 'For single images or prerequisite/base images, use the built-in image_generation tool instead.'

  // generate_image_batch: custom function tool for concurrent multi-image generation
  tools.push({
    type: 'function',
    name: 'generate_image_batch',
    description: [
      'Generate multiple images concurrently. Use this ONLY when:',
      '1. There are 2+ remaining images whose prerequisites (base references) are ALL already generated.',
      '2. These images are independent of each other (none references another image in this same batch).',
      singleImageToolInstruction,
      'Each image prompt must be self-contained and include full visual style descriptions.',
      'If an image needs to match a previously generated image, include the corresponding XML tag (e.g. <ref id="round-1-image-1" />) inside that image prompt so the app can attach the reference image automatically.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        images: {
          type: 'array',
          description: 'Array of images to generate concurrently.',
          items: {
            type: 'object',
            properties: {
              id: {
                type: 'string',
                description: 'Short stable identifier for this image, e.g. "slide_2_problem", "scene_3".',
              },
              prompt: {
                type: 'string',
                description: 'Complete image generation prompt with all visual details. If it refers to a previous image, include the matching XML tag, e.g. <ref id="round-1-image-1" />.',
              },
            },
            required: ['id', 'prompt'],
            additionalProperties: false,
          },
        },
      },
      required: ['images'],
      additionalProperties: false,
    },
    strict: true,
  })

  // continue_generation: model calls this to request another round (e.g. after generating a prerequisite image)
  tools.push({
    type: 'function',
    name: 'continue_generation',
    description: [
      'Request another round to continue generating images.',
      'Call this ONLY when you have just generated a prerequisite/base image and still need to generate dependent images that reference it.',
      'Do NOT call this when the task is already complete.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description: 'Brief explanation of why another round is needed and what will be generated next.',
        },
      },
      required: ['reason'],
      additionalProperties: false,
    },
    strict: true,
  })

  if (settings.agentWebSearch) {
    tools.push({ type: 'web_search' })
  }
  return tools
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function getStringValue(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key]
  return typeof value === 'string' && value ? value : undefined
}

function getNumberValue(source: Record<string, unknown>, key: string): number | undefined {
  const value = source[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function escapeMarkdownLinkLabel(text: string) {
  return text.replace(/\\/g, '\\\\').replace(/\]/g, '\\]')
}

type ResponseTextAnnotation = NonNullable<NonNullable<ResponsesOutputItem['content']>[number]['annotations']>[number]

function applyUrlCitations(text: string, annotations: ResponseTextAnnotation[] | undefined) {
  const citations = (annotations ?? [])
    .filter((annotation) =>
      annotation.type === 'url_citation' &&
      typeof annotation.url === 'string' &&
      annotation.url.trim() &&
      typeof annotation.start_index === 'number' &&
      typeof annotation.end_index === 'number' &&
      annotation.start_index >= 0 &&
      annotation.end_index > annotation.start_index &&
      annotation.end_index <= text.length,
    )
    .sort((a, b) => (a.start_index ?? 0) - (b.start_index ?? 0))

  if (citations.length === 0) return text

  let cursor = 0
  let output = ''
  for (const citation of citations) {
    const start = citation.start_index ?? 0
    const end = citation.end_index ?? start
    if (start < cursor) continue

    output += text.slice(cursor, start)
    const label = text.slice(start, end) || citation.title || citation.url || 'source'
    output += `[${escapeMarkdownLinkLabel(label)}](${citation.url})`
    cursor = end
  }
  output += text.slice(cursor)
  return output
}

/** 解析 Responses 整体失败状态；HTTP 和 SSE 均可在响应对象内返回错误或未完成的原因。 */
function getAgentResponseError(value: unknown, eventStatus?: string): string | null {
  if (!isRecordValue(value)) return null
  const status = getStringValue(value, 'status') ?? eventStatus
  const error = getErrorMessageFromValue(value.error)
  if (error) return error
  if (status === 'incomplete') {
    const details = value.incomplete_details
    const reason = isRecordValue(details) ? getStringValue(details, 'reason') : undefined
    return reason ? `Agent 响应未完成：${reason}` : 'Agent 响应未完成'
  }
  if (status === 'cancelled') return '上游已取消 Agent 请求'
  return status === 'failed' ? 'Agent 请求失败' : null
}

/** 优先传递 SSE 中的上游失败详情；可单独失败的搜索工具仍交给输出项处理。 */
function getStreamEventErrorMessage(event: Record<string, unknown>): string | null {
  const type = getStringValue(event, 'type')
  if (type === 'response.web_search_call.failed') return null
  const response = isRecordValue(event.response) ? event.response : {}
  const error = getErrorMessageFromValue(response.error) ?? getErrorMessageFromValue(event.error)
  if (error) return error
  if (type === 'error' || type?.endsWith('.failed')) return getStringValue(event, 'message') ?? 'Agent 流式请求失败'
  return getAgentResponseError(response, type?.replace(/^response\./, ''))
}

function getErrorMessageFromValue(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (!isRecordValue(value)) return null

  return getStringValue(value, 'message')
    ?? getStringValue(value, 'code')
    ?? null
}

function getImageToolFailureFromOutputItem(event: Record<string, unknown>, item?: ResponsesOutputItem): AgentApiImageToolFailure | null {
  if (item?.type !== 'image_generation_call' || item.status !== 'failed') return null

  const toolCallId = (typeof item?.id === 'string' && item.id)
    || getStringValue(event, 'item_id')
  if (!toolCallId) return null

  const itemRecord = item as Record<string, unknown> | undefined
  const error = getErrorMessageFromValue(itemRecord?.error)
    ?? getErrorMessageFromValue(event.error)
    ?? getStringValue(event, 'message')
    ?? '内置 image_generation 工具调用失败'

  return {
    toolCallId,
    error,
  }
}

function extractText(payload: ResponsesApiResponse) {
  const chunks: string[] = []

  for (const item of payload.output ?? []) {
    if (item.type !== 'message') continue
    for (const part of item.content ?? []) {
      if ((part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string') {
        chunks.push(applyUrlCitations(part.text, part.annotations))
      } else if (part.type === 'refusal' && typeof part.refusal === 'string') {
        chunks.push(part.refusal)
      }
    }
  }

  return chunks.join('\n').trim()
}

function decodeXmlText(text: string) {
  return text.replace(/&(?:#(\d+)|#x([\da-fA-F]+)|amp|lt|gt|quot|apos);/g, (entity, decimal: string | undefined, hex: string | undefined) => {
    if (decimal) return String.fromCodePoint(Number(decimal))
    if (hex) return String.fromCodePoint(Number.parseInt(hex, 16))
    switch (entity) {
      case '&amp;': return '&'
      case '&lt;': return '<'
      case '&gt;': return '>'
      case '&quot;': return '"'
      case '&apos;': return "'"
      default: return entity
    }
  })
}

function parseAgentConversationTitleXml(text: string) {
  const match = text.match(/<title>([\s\S]*?)<\/title>/i)
  const title = match ? decodeXmlText(match[1]).trim() : ''
  const chars = Array.from(title)
  if (chars.length <= AGENT_TITLE_MAX_LENGTH) return title
  return `${chars.slice(0, AGENT_TITLE_MAX_LENGTH - 3).join('')}...`
}

/** 提取响应中已产出的图片，跳过失败或仍在执行的工具项。 */
function extractImages(payload: ResponsesApiResponse, fallbackMime: string): AgentApiResultImage[] {
  const images: AgentApiResultImage[] = []

  for (const item of payload.output ?? []) {
    const image = extractImageFromOutputItem(item, fallbackMime)
    if (image) images.push(image)
  }

  return images
}

/** 从图像工具的最终结果构造可保存图片；兼容省略 status 的完成事件。 */
function extractImageFromOutputItem(item: ResponsesOutputItem, fallbackMime: string): AgentApiResultImage | null {
  if (item.type !== 'image_generation_call' || ['failed', 'incomplete', 'cancelled', 'in_progress', 'queued', 'generating'].includes(item.status ?? '')) return null

  const b64 = getResponsesImageResultBase64(item.result)
  if (!b64) return null
  return {
    toolCallId: typeof item.id === 'string' ? item.id : undefined,
    action: typeof item.action === 'string' ? item.action : undefined,
    dataUrl: normalizeBase64Image(b64, fallbackMime),
    actualParams: pickActualParams(item),
    revisedPrompt: typeof item.revised_prompt === 'string' ? item.revised_prompt : undefined,
  }
}

/** 规范化 HTTP 与 SSE 的响应快照并保留原始状态和失败详情。 */
function normalizeResponsePayload(value: unknown): ResponsesApiResponse | null {
  if (!isRecordValue(value)) return null
  return {
    ...value,
    ...(typeof value.id === 'string' ? { id: value.id } : { id: undefined }),
    output: normalizeResponsesOutputItems(value.output),
  }
}

/** 从终态快照交付文字、完整图片及错误；整轮失败且无可保存图片时直接抛出原因。 */
function buildAgentResult(payload: ResponsesApiResponse, mime: string, streamedText = '', streamError?: string): AgentApiResult {
  const images = extractImages(payload, mime)
  const text = extractText(payload) || streamedText.trim()
  let responseError = streamError ?? getAgentResponseError(payload)
  if (responseError && !images.length) throw new Error(responseError)
  const hasFunctionCall = payload.output?.some((item) => item.type === 'function_call')
  const failedImage = payload.output?.find((item) => item.type === 'image_generation_call' && ['failed', 'incomplete', 'cancelled'].includes(item.status ?? ''))
  if (!responseError && failedImage && !hasFunctionCall) {
    responseError = getAgentResponseError(failedImage) ?? '内置 image_generation 工具调用失败'
    if (!images.length && !text) throw new Error(responseError)
  }
  if (!images.length && !text && !hasFunctionCall) throw new Error('Agent 接口未返回文字、图片或工具调用')
  return {
    responseId: payload.id,
    ...(responseError ? { responseError } : {}),
    text,
    images,
    outputItems: payload.output,
    rawResponsePayload: JSON.stringify(payload, null, 2),
  }
}

function getStreamResponsePayload(event: Record<string, unknown>): ResponsesApiResponse | null {
  const response = event.response
  const payload = normalizeResponsePayload(response)
  if (payload) return payload

  const item = event.item
  const output = normalizeResponsesOutputItems([item])
  if (output.length) return { output }

  return null
}

/** 按 SSE 交付输出；单图批次确认最终图片写入后可结束本请求，普通会话仍接收到整体终态。 */
async function parseAgentStreamResponse(
  response: Response,
  mime: string,
  signal: AbortSignal,
  callerSignal: AbortSignal | undefined,
  callbacks: Pick<Parameters<typeof callAgentResponsesImmediate>[0],
    'onTextDelta' | 'onOutputItems' | 'onImageToolStarted' | 'onImagePartialImage' | 'onImageToolCompleted' | 'onImageToolFailed'>,
  fallbackImageToolCallId?: string,
  userSlotSignal?: AbortSignal,
  commitBatchImage?: (image: AgentApiResultImage) => Promise<boolean>,
): Promise<AgentApiResult> {
  let savedBatchImage: AgentApiResultImage | undefined
  let committingBatchImage = false
  let completedPayload: ResponsesApiResponse | null = null
  let responseId: string | undefined
  let streamError: string | undefined
  const outputItems: ResponsesOutputItem[] = []
  const finishedItems = new Set<ResponsesOutputItem>()
  let streamedText = ''

  const publishOutputItems = (items: ResponsesOutputItem[], outputIndices?: Array<number | undefined>) => {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]
      const outputIndex = outputIndices?.[i]
      let index = item.id ? outputItems.findIndex((existing) => existing.id === item.id) : -1
      // `response.completed` snapshots can omit item ids; match by output slot before appending.
      if (index < 0 && !item.id && typeof outputIndex === "number" && outputIndex >= 0 && outputIndex < outputItems.length) {
        const candidate = outputItems[outputIndex]
        if (candidate?.type === item.type) index = outputIndex
      }
      if (index < 0 && !item.id && item.type) {
        // Fallback for snapshots that do not expose output indices.
        const sameTypeIndices = outputItems
          .map((existing, idx) => existing.type === item.type ? idx : -1)
          .filter((idx) => idx >= 0)
        if (sameTypeIndices.length === 1) index = sameTypeIndices[0]
      }
      if (index >= 0) outputItems[index] = item
      else outputItems.push(item)
    }
    callbacks.onOutputItems?.([...outputItems])
  }

  const publishWebSearchStatus = (event: Record<string, unknown>, status: string, actionType?: string) => {
    const id = getStringValue(event, 'item_id')
    if (!id) return

    const index = outputItems.findIndex((item) => item.id === id)
    const current = index >= 0 ? outputItems[index] : { id, type: 'web_search_call' }
    const next: ResponsesOutputItem = {
      ...current,
      id,
      type: 'web_search_call',
      status,
      ...(actionType ? { action: { type: actionType } } : {}),
    }
    if (index >= 0) outputItems[index] = next
    else outputItems.push(next)
    callbacks.onOutputItems?.([...outputItems])
  }

  await readJsonServerSentEvents(response, async (event) => {
    const type = getStringValue(event, 'type')

    if (type === 'response.image_generation_call.partial_image') {
      const toolCallId = getStringValue(event, 'item_id') ?? fallbackImageToolCallId
      const b64 = getStringValue(event, 'partial_image_b64')
      if (toolCallId && b64) {
        await callbacks.onImagePartialImage?.({
          toolCallId,
          image: normalizeBase64Image(b64, mime),
          partialImageIndex: getNumberValue(event, 'partial_image_index'),
          outputIndex: getNumberValue(event, 'output_index'),
        })
      }
      return
    }

    if (type === 'response.web_search_call.searching') {
      publishWebSearchStatus(event, 'in_progress', 'search')
      return
    }
    if (type === 'response.web_search_call.completed') {
      publishWebSearchStatus(event, 'completed')
      return
    }
    if (type === 'response.web_search_call.failed') {
      publishWebSearchStatus(event, 'failed')
      return
    }
    if (type === 'response.web_search_call.in_progress') {
      publishWebSearchStatus(event, 'in_progress')
      return
    }

    if (type === 'response.output_text.delta') {
      const delta = getStringValue(event, 'delta')
      if (delta) {
        streamedText += delta
        callbacks.onTextDelta?.(delta)
      }
      return
    }

    const payload = getStreamResponsePayload(event)
    if (!payload) return
    responseId = payload.id ?? responseId

    if (Array.isArray(payload.output)) {
      // `response.completed` uses the output array position as the implicit output index.
      const indices = type === "response.completed" ? payload.output.map((_, idx) => idx) : undefined
      publishOutputItems(payload.output, indices)
    }

    if (type === 'response.output_item.added') {
      const item = payload.output?.[0]
      if (item?.type === 'image_generation_call' && typeof item.id === 'string' && item.id) {
        await callbacks.onImageToolStarted?.({
          toolCallId: item.id,
          outputIndex: getNumberValue(event, 'output_index'),
        })
      }
      return
    }

    if (type === 'response.output_item.done') {
      const item = payload.output?.[0]
      const imageFailure = getImageToolFailureFromOutputItem(event, item)
      if (imageFailure) {
        await callbacks.onImageToolFailed?.(imageFailure)
      } else {
        const image = item ? extractImageFromOutputItem(item, mime) : null
        if (image && commitBatchImage && (!item?.status || item.status === 'completed')) {
          committingBatchImage = true
          if (await commitBatchImage(image)) savedBatchImage = image
          committingBatchImage = false
        } else if (image) {
          await callbacks.onImageToolCompleted?.(image)
        }
      }
      if (item) finishedItems.add(item)
      return
    }

    // 兼容只推送完整 response 快照的代理，同时排除明确的开始/进行中事件。
    const snapshot = isRecordValue(event.response) ? event.response : undefined
    const unnamedSnapshot = !type && snapshot && !snapshot.status && payload.output?.some((item) =>
      item.status === 'completed' || (item.type === 'message' && Boolean(item.content?.length)) ||
      (item.type === 'image_generation_call' && Boolean(item.result)) || (item.type === 'function_call' && Boolean(item.arguments)),
    )
    if (type === 'response.completed' || snapshot?.status === 'completed' || unnamedSnapshot) {
      completedPayload = payload
    }
  }, {
    signals: [signal, callerSignal],
    userSlotSignal,
    callerSignal,
    isTerminalEvent: (event) => Boolean(savedBatchImage) || event.type === 'response.completed' || (isRecordValue(event.response) && event.response.status === 'completed'),
    formatErrorMessage: appendStreamingFormatHint,
    getEventErrorMessage: (event) => {
      const error = getStreamEventErrorMessage(event)
      if (error) {
        streamError = error
        const snapshot = normalizeResponsePayload(event.response)
        // 失败快照可能包含已产出的图片；也有网关仅在之前的逐项 done 里发过结果。
        completedPayload = {
          ...snapshot,
          id: snapshot?.id ?? responseId,
          output: snapshot?.output ?? [],
        }
      }
      return error
    },
  }).catch((err: unknown) => {
    // 本地写入失败必须原样返回，即使前面已经收过其他完成事件。
    if (committingBatchImage) throw err
    if (streamError) return
    // 文本等工具项结束，并不能确认同一请求里的图片是否已经生成。
    if (err instanceof ImageRequestOutcomeUnknownError && ![...finishedItems].some((item) =>
      item.type === 'image_generation_call' && Boolean(getResponsesImageResultBase64(item.result)),
    )) throw err
    if (!finishedItems.size || callerSignal?.aborted) throw err
    streamError = err instanceof Error ? err.message : String(err)
  })

  throwIfAborted(callerSignal)
  if (savedBatchImage) return { responseId, text: '', images: [savedBatchImage], outputItems: [] }
  if (!streamError) throwIfAborted(signal)
  // 部分兼容接口只发送逐项 done；开始快照和未完成的工具不能作为完整响应。
  if (!completedPayload && (!outputItems.length || outputItems.some((item) => !finishedItems.has(item)))) {
    if (userSlotSignal && !streamError) throw new ImageRequestOutcomeUnknownError('Agent 流式接口未返回最终响应数据')
    streamError ??= 'Agent 流式接口未返回最终响应数据'
  }
  const payload: ResponsesApiResponse = completedPayload ?? { id: responseId, output: [...finishedItems] }
  if (completedPayload) {
    // 终态快照有时只带剩余失败项，或相同 ID 的图像项省略了先前已完整交付的结果。
    const output = [...(payload.output ?? [])]
    const omitted: ResponsesOutputItem[] = []
    for (const item of finishedItems) {
      if (item.type !== 'image_generation_call') continue
      const result = getResponsesImageResultBase64(item.result)
      if (!result) continue
      const index = output.findIndex((candidate) => candidate.type === item.type && (candidate.id && item.id
        ? candidate.id === item.id : getResponsesImageResultBase64(candidate.result) === result))
      if (index < 0) omitted.push(item)
      else if (!getResponsesImageResultBase64(output[index].result)) output[index] = item
    }
    payload.output = [...omitted, ...output]
  }
  return buildAgentResult(payload, mime, streamedText, streamError)
}

/** 原生 Agent 的图片工具按实际发送 Key 共享图片队列和官方图片组的账号额度。 */
export async function callAgentResponsesApi(opts: Parameters<typeof callAgentResponsesImmediate>[0]): Promise<AgentApiResult> {
  if (!IS_SITE_MODE || opts.profile.provider !== 'openai' || opts.settings.agentApiConfigMode === 'hybrid') return callAgentResponsesImmediate(opts)
  const officialImageGroup = isSiteOfficialImageProfile(opts.profile)
  const accountQuota = officialImageGroup ? await prepareSiteImageQuota(opts.profile, opts.signal) : undefined
  return enqueueImageRequest(() => callAgentResponsesImmediate(opts), { officialImageGroup, accountQuota, signal: opts.signal })
}

/** 发送 Agent 对话与工具调用，获得槽位后开始超时；官方图片组的临时限流通知共享队列。 */
async function callAgentResponsesImmediate(opts: {
  settings: AppSettings
  profile: ApiProfile
  imageProfile?: ApiProfile
  params: TaskParams
  input: unknown
  maskDataUrl?: string
  signal?: AbortSignal
  onTextDelta?: (delta: string) => void
  onOutputItems?: (outputItems: ResponsesOutputItem[]) => void
  onImageToolStarted?: (event: { toolCallId: string; outputIndex?: number }) => void | Promise<void>
  onImagePartialImage?: (event: { toolCallId: string; image: string; partialImageIndex?: number; outputIndex?: number }) => void | Promise<void>
  onImageToolCompleted?: (image: AgentApiResultImage) => void | Promise<void>
  onImageToolFailed?: (event: AgentApiImageToolFailure) => void | Promise<void>
}): Promise<AgentApiResult> {
  const { settings, profile, imageProfile, params, input, maskDataUrl, signal } = opts
  const siteError = getSiteProfileError(profile) ?? (imageProfile ? getSiteProfileError(imageProfile) : null)
  if (siteError) throw new Error(siteError)
  const mime = MIME_MAP[params.output_format] || 'image/png'
  const proxyConfig = readClientDevProxyConfig()
  const useApiProxy = shouldUseApiProxy(profile.apiProxy, proxyConfig)
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(createRequestTimeoutError(profile.timeout)), profile.timeout * 1000)
  const abortFromCaller = () => controller.abort()
  if (signal?.aborted) controller.abort()
  signal?.addEventListener('abort', abortFromCaller, { once: true })

  try {
    const body: Record<string, unknown> = {
      model: profile.model,
      instructions: createAgentInstructions(settings, params, imageProfile ?? profile),
      input,
      tools: createAgentTools(params, profile, settings, maskDataUrl),
    }
    if (profile.reasoningEffort) body.reasoning = { effort: profile.reasoningEffort }
    if (profile.streamImages) {
      body.stream = true
    }

    const response = await apiFetch(buildApiUrl(profile.baseUrl, 'responses', proxyConfig, useApiProxy), {
      method: 'POST',
      headers: createHeaders(profile),
      cache: 'no-store',
      body: JSON.stringify(body),
      signal: controller.signal,
    })

    const officialImageGroup = isSiteOfficialImageProfile(profile) && settings.agentApiConfigMode !== 'hybrid'
    if (!response.ok) {
      const errorMessage = await getApiErrorMessage(response, officialImageGroup ? controller.signal : undefined, officialImageGroup)
      throw new Error(maybeAppendStreamingHint(errorMessage, response.status, profile.streamImages))
    }

    if (isEventStreamResponse(response)) {
      return await parseAgentStreamResponse(response, mime, controller.signal, signal, opts, undefined, officialImageGroup ? controller.signal : undefined)
    }

    const rawPayload = await response.json() as unknown
    const payload = normalizeResponsePayload(rawPayload)
    if (!payload) throw new Error('Agent 接口返回格式无效')
    throwIfAborted(controller.signal, signal)
    return buildAgentResult(payload, mime)
  } finally {
    clearTimeout(timeoutId)
    signal?.removeEventListener('abort', abortFromCaller)
  }
}

/** 使用当前文本配置生成会话标题，请求前检查本站连接，失败时抛出错误。 */
export async function callAgentConversationTitleApi(opts: {
  settings: AppSettings
  profile: ApiProfile
  prompt: string
  imageDataUrls?: string[]
  signal?: AbortSignal
}): Promise<string> {
  const { settings, profile, prompt, imageDataUrls, signal } = opts
  const siteError = getSiteProfileError(profile)
  if (siteError) throw new Error(siteError)
  const proxyConfig = readClientDevProxyConfig()
  const useApiProxy = shouldUseApiProxy(profile.apiProxy, proxyConfig)
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(createRequestTimeoutError(profile.timeout)), profile.timeout * 1000)
  const abortFromCaller = () => controller.abort()
  if (signal?.aborted) controller.abort()
  signal?.addEventListener('abort', abortFromCaller, { once: true })

  try {
    const content: Array<Record<string, string>> = [
      { type: 'input_text', text: `The following is the first message the user sent in a conversation. Generate a title for this conversation.\n\n${prompt}` },
    ]
    for (const dataUrl of imageDataUrls ?? []) {
      content.push({ type: 'input_image', image_url: dataUrl })
    }

    const body: Record<string, unknown> = {
      model: profile.model,
      instructions: AGENT_TITLE_INSTRUCTIONS,
      input: [{ role: 'user', content }],
    }
    if (profile.reasoningEffort) body.reasoning = { effort: profile.reasoningEffort }

    const response = await apiFetch(buildApiUrl(profile.baseUrl, 'responses', proxyConfig, useApiProxy), {
      method: 'POST',
      headers: createHeaders(profile),
      cache: 'no-store',
      body: JSON.stringify(body),
      signal: controller.signal,
    })

    if (!response.ok) {
      throw new Error(await getApiErrorMessage(response))
    }

    const payload = normalizeResponsePayload(await response.json())
    if (!payload) throw new Error('Agent 标题接口返回格式无效')
    return parseAgentConversationTitleXml(extractText(payload))
  } finally {
    clearTimeout(timeoutId)
    signal?.removeEventListener('abort', abortFromCaller)
  }
}

// ---------------------------------------------------------------------------
// Batch image generation: execute a single image via Responses API.
// Uses the same pattern as gallery Responses API mode.
// ---------------------------------------------------------------------------

export interface BatchImageCallResult {
  /** The batch item id from the model's function call */
  batchItemId: string
  image: AgentApiResultImage | null
  error: string | null
  /** 请求已发出且传输中断，需用户核对后才能补图。 */
  resultUnknown?: boolean
  rawResponsePayload?: string
}

/**
 * 使用 Responses API 生成一张批量图片；官方组与同账号画廊共用容量，用户槽未受理时交回队列。
 */
export async function callBatchImageSingle(opts: Parameters<typeof callBatchImageSingleImmediate>[0]): Promise<BatchImageCallResult> {
  if (!IS_SITE_MODE || opts.profile.provider !== 'openai') return callBatchImageSingleImmediate(opts)
  return enqueueImageRequest(() => callBatchImageSingleImmediate(opts), {
    officialImageGroup: isSiteOfficialImageProfile(opts.profile),
    agentBatch: true, accountQuota: opts.accountQuota, beforeStart: opts.beforeStart, signal: opts.signal,
    isCancelled: opts.isCancelled, onState: opts.onRequestState, isSuccessful: (result) => Boolean(result.image),
  })
}

/** 向批次槽提交一次生图；已保存成图可结束读取，图片组限流交由队列处理。 */
async function callBatchImageSingleImmediate(opts: {
  profile: ApiProfile
  params: TaskParams
  batchItemId: string
  prompt: string
  referenceImageDataUrls: string[]
  referenceIds?: string[]
  maskDataUrl?: string
  allowPromptRewrite?: boolean
  signal?: AbortSignal
  isCancelled?: () => boolean
  /** 当前批次已验证的站点账号容量读取入口。 */
  accountQuota?: ImageQueueQuota
  /** 每次真正发送前持久化该图片的运行状态，失败时终止本次提交。 */
  beforeStart?: () => Promise<void>
  onRequestState?: (state: 'queued' | 'running' | 'finished', position: number) => void
  onImageToolStarted?: () => void | Promise<void>
  onPartialImage?: (event: { image: string; partialImageIndex?: number }) => void | Promise<void>
  /** true 确认成图及任务引用已落盘，false 表示拒绝，void 兼容旧的通知回调。 */
  onImageToolCompleted?: (image: AgentApiResultImage) => boolean | void | Promise<boolean | void>
}): Promise<BatchImageCallResult> {
  const { profile, params, batchItemId, prompt, referenceImageDataUrls, referenceIds, allowPromptRewrite, signal, onImageToolStarted, onPartialImage, onImageToolCompleted } = opts
  let completedImage: AgentApiResultImage | null = null
  let imageSaveError: string | undefined
  /** 每个批次项最多交付一次成图；记录调用方是否确认了持久化。 */
  const commitImage = async (image: AgentApiResultImage) => {
    if (completedImage) return false
    try {
      const saved = await onImageToolCompleted?.(image)
      if (saved === false) throw new Error('图片任务已取消或删除，未保存结果')
      completedImage = image
      return saved === true
    } catch (err) {
      // 图片已送达；本地写盘错误不能被并发重排或同时到达的网络超时覆盖。
      imageSaveError = err instanceof Error ? err.message : String(err)
      throw err
    }
  }
  const siteError = getSiteProfileError(profile)
  if (siteError) throw new Error(siteError)
  const mime = MIME_MAP[params.output_format] || 'image/png'
  const proxyConfig = readClientDevProxyConfig()
  const useApiProxy = shouldUseApiProxy(profile.apiProxy, proxyConfig)
  const controller = new AbortController()
  const userSlotSignal = IS_SITE_MODE && profile.provider === 'openai' ? controller.signal : undefined
  const timeoutId = setTimeout(() => controller.abort(createRequestTimeoutError(profile.timeout)), profile.timeout * 1000)
  const abortFromCaller = () => controller.abort()
  if (signal?.aborted) controller.abort()
  signal?.addEventListener('abort', abortFromCaller, { once: true })

  try {
    const referenceMapping = referenceImageDataUrls.length > 0
      ? `Attached reference images correspond to these ids, in order: ${(referenceIds ?? []).map((id) => `<ref id="${id}" />`).join(', ') || 'reference images'}.`
      : ''
    const aspectPrompt = usesImageAspectRatio(profile)
      ? appendImageAspectRatioPrompt(prompt, params.size, getRequestedImageAspectRatio(params))
      : prompt
    const promptText = allowPromptRewrite ? aspectPrompt : `${PROMPT_REWRITE_GUARD_PREFIX}\n${aspectPrompt}`
    const guardedPrompt = [referenceMapping, promptText].filter(Boolean).join('\n\n')
    let input: unknown
    if (referenceImageDataUrls.length > 0) {
      input = [{
        role: 'user',
        content: [
          { type: 'input_text', text: guardedPrompt },
          ...referenceImageDataUrls.map((dataUrl) => ({
            type: 'input_image',
            image_url: dataUrl,
          })),
        ],
      }]
    } else {
      input = guardedPrompt
    }

    const tool = createImageTool(params, profile, opts.maskDataUrl)
    tool.action = referenceImageDataUrls.length > 0 ? 'auto' : 'generate'

    const body: Record<string, unknown> = {
      model: profile.model,
      input,
      tools: [tool],
      tool_choice: 'required',
    }
    if (profile.reasoningEffort) body.reasoning = { effort: profile.reasoningEffort }
    if (profile.streamImages) {
      body.stream = true
    }

    const response = await readImageTransport(apiFetch(buildApiUrl(profile.baseUrl, 'responses', proxyConfig, useApiProxy), {
      method: 'POST',
      headers: createHeaders(profile),
      cache: 'no-store',
      body: JSON.stringify(body),
      signal: controller.signal,
    }), userSlotSignal, signal)

    if (!response.ok) {
      const errorMsg = await getApiErrorMessage(response, userSlotSignal, isSiteOfficialImageProfile(profile))
      return { batchItemId, image: null, error: maybeAppendStreamingHint(maybeAppendImageToolDroppedHint(errorMsg), response.status, profile.streamImages) }
    }

    if (isEventStreamResponse(response)) {
      await onImageToolStarted?.()
      const result = await parseAgentStreamResponse(response, mime, controller.signal, signal, {
        onImagePartialImage: onPartialImage,
      }, batchItemId, userSlotSignal, commitImage)
      const image = completedImage ?? result.images[0] ?? null
      if (image && !completedImage) await commitImage(image)
      return {
        batchItemId,
        image,
        error: image ? null : result.responseError ?? '流式响应未返回图片',
        rawResponsePayload: result.rawResponsePayload,
      }
    }

    const payload = normalizeResponsePayload(JSON.parse(await readImageTransport(response.text(), userSlotSignal, signal)))
    if (!payload) throw new Error('图像接口返回格式无效')
    const result = buildAgentResult(payload, mime)
    const image = result.images[0] ?? null
    if (image) await commitImage(image)
    return {
      batchItemId,
      image,
      error: image ? null : result.responseError ?? '接口未返回图片数据',
      rawResponsePayload: result.rawResponsePayload,
    }
  } catch (err) {
    if (signal?.aborted) {
      return { batchItemId, image: null, error: '请求已取消' }
    }
    if (imageSaveError !== undefined) return { batchItemId, image: null, error: imageSaveError }
    // 单图结果已收到且已交给调用方后，后续流错误不会使该图失效。
    if (completedImage) return { batchItemId, image: completedImage, error: null }
    if (controller.signal.aborted) {
      return { batchItemId, image: null, error: createRequestTimeoutError(profile.timeout).message, ...(userSlotSignal ? { resultUnknown: true } : {}) }
    }
    if (err instanceof SiteImageRateLimitError) throw err
    if (err instanceof ImageRequestOutcomeUnknownError) return { batchItemId, image: null, error: err.message, resultUnknown: true }
    return { batchItemId, image: null, error: err instanceof Error ? err.message : String(err) }
  } finally {
    clearTimeout(timeoutId)
    signal?.removeEventListener('abort', abortFromCaller)
  }
}

/** Parse the arguments of a generate_image_batch function call */
export function parseBatchImageCallArguments(args: string): Array<{ id: string; prompt: string }> | null {
  try {
    const parsed = JSON.parse(args) as { images?: unknown }
    if (!parsed || !Array.isArray(parsed.images)) return null
    const items: Array<{ id: string; prompt: string }> = []
    const ids = new Set<string>()
    for (const raw of parsed.images) {
      if (!raw || typeof raw !== 'object') continue
      const item = raw as Record<string, unknown>
      const prompt = typeof item.prompt === 'string' ? item.prompt.trim() : ''
      if (!prompt) continue
      const baseId = (typeof item.id === 'string' ? item.id.trim() : '') || `image_${items.length + 1}`
      let id = baseId
      for (let suffix = 2; ids.has(id); suffix++) id = `${baseId}_${suffix}`
      ids.add(id)
      items.push({ id, prompt })
    }
    return items.length > 0 ? items : null
  } catch {
    return null
  }
}
