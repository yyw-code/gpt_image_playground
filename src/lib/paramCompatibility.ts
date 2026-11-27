import { DEFAULT_PARAMS, type ApiProfile, type AppSettings, type TaskParams } from '../types'
import { getActiveApiProfile, isOpenAICompatibleProvider } from './apiProfiles'
import { getImageOutputIssues, getImageParameterCapabilities, getSitePixelSizeError, supportsSitePixelSize, usesImageAspectRatio } from './imageModels'
import { getImageRatioSize, getRequestedImageAspectRatio, normalizeImageAspectRatio, normalizeImageSize, normalizeModelImageSize } from './size'
import { getGrokAspectRatios, normalizeGrokResolution } from './grokImage'
import { isSiteOfficialImageProfile, usesCodexCli } from './siteProfiles'

export const DEFAULT_FAL_IMAGE_SIZE = '1360x1024'
export const MAX_FAL_OUTPUT_IMAGES = 4
export const MAX_OPENAI_OUTPUT_IMAGES = 10

/** Agent 由工具决定张数；官方图片组保留原生透明选项交给提交校验，本地去背景仅在画廊执行。 */
export function getAgentImageParams(params: TaskParams, profile: ApiProfile): TaskParams {
  return {
    ...params,
    n: DEFAULT_PARAMS.n,
    transparent_output: isSiteOfficialImageProfile(profile) && profile.transparentBackgroundMethod === 'api' && params.transparent_output,
  }
}

/** 返回单个画廊任务的目标张数上限；与拆分请求的并发数无关。 */
export function getOutputImageLimitForSettings(settings: AppSettings) {
  return getActiveApiProfile(settings).provider === 'fal' ? MAX_FAL_OUTPUT_IMAGES : MAX_OPENAI_OUTPUT_IMAGES
}

/** 根据有效通道规范尺寸与数量；保留本站不再可用的草稿供用户修正。 */
export function normalizeParamsForSettings(
  params: TaskParams,
  settings: AppSettings,
  options: { hasInputImages?: boolean; galleryTextToImage?: boolean } = {},
): TaskParams {
  const activeProfile = getActiveApiProfile(settings)
  const capabilities = getImageParameterCapabilities(activeProfile)
  const galleryTextToImage = options.galleryTextToImage && !options.hasInputImages
  const pixelSizeError = getSitePixelSizeError(params, activeProfile, galleryTextToImage)
  const outputImageLimit = getOutputImageLimitForSettings(settings)
  const nextParams: TaskParams = {
    ...params,
    size: normalizeImageSize(params.size) || DEFAULT_PARAMS.size,
    n: Math.min(outputImageLimit, Math.max(1, Number.isFinite(params.n) ? Math.trunc(params.n) : 1)),
  }
  if (!capabilities.siteRestricted && (!capabilities.complexity || !['low', 'medium', 'high'].includes(params.complexity ?? ''))) delete nextParams.complexity
  if (pixelSizeError) return { ...nextParams, size: params.size }

  if (activeProfile.provider === 'grok') {
    delete nextParams.imageAspectRatio
    return {
      ...nextParams,
      size: 'auto',
      resolution: normalizeGrokResolution(params.resolution) ?? '1k',
      aspect_ratio: getGrokAspectRatios(activeProfile.model).includes(params.aspect_ratio ?? '') ? params.aspect_ratio : '1:1',
      quality: capabilities.qualities.includes(params.quality) ? params.quality : 'auto',
      output_format: 'png',
      output_compression: null,
      moderation: 'auto',
      transparent_output: false,
    }
  }

  if (isOpenAICompatibleProvider(settings, activeProfile.provider) && usesCodexCli(activeProfile)) {
    nextParams.size = normalizeModelImageSize(nextParams.size, 'composition')
  }

  if (activeProfile.provider === 'fal') {
    if (!options.hasInputImages && nextParams.size === 'auto') nextParams.size = DEFAULT_FAL_IMAGE_SIZE
    if (nextParams.quality === 'auto') nextParams.quality = 'high'
    nextParams.moderation = DEFAULT_PARAMS.moderation
    nextParams.output_compression = DEFAULT_PARAMS.output_compression
  }

  if (activeProfile.provider === 'openai') nextParams.size = normalizeModelImageSize(params.size, capabilities.sizeMode)
  if (usesImageAspectRatio(activeProfile, galleryTextToImage)) {
    nextParams.imageAspectRatio = getRequestedImageAspectRatio(params)
    nextParams.size = getImageRatioSize(nextParams)
  } else {
    // 切换为原生像素或 Grok 配置时，不把 ChatGPT 的比例快照带入下一次请求。
    delete nextParams.imageAspectRatio
    if (nextParams.size !== 'auto' && supportsSitePixelSize(activeProfile, galleryTextToImage)) nextParams.sitePixelSize = true
    else delete nextParams.sitePixelSize
  }
  if (!capabilities.siteRestricted && !capabilities.qualities.includes(nextParams.quality)) {
    nextParams.quality = capabilities.qualities.includes('high') ? 'high' : 'auto'
  }
  if (!capabilities.siteRestricted && !capabilities.nativeOutput) {
    nextParams.output_format = 'png'
    nextParams.output_compression = null
    nextParams.moderation = 'auto'
    // 受限通道只允许明确选择的本地去背景，不借用接口原生透明能力。
    if (activeProfile.transparentBackgroundMethod !== 'local' || capabilities.sizeMode === 'auto') nextParams.transparent_output = false
  }

  if (!capabilities.siteRestricted && nextParams.output_format === 'png') {
    nextParams.output_compression = DEFAULT_PARAMS.output_compression
  }

  return nextParams
}

/** 提交变化及被移除的可选参数，避免隐藏选项残留或规范化 effect 重复更新。 */
export function getChangedParams(current: TaskParams, next: TaskParams): Partial<TaskParams> {
  const patch: Partial<TaskParams> = {}
  for (const key of new Set([...Object.keys(current), ...Object.keys(next)]) as Set<keyof TaskParams>) {
    if (current[key] !== next[key]) {
      ;(patch as Record<keyof TaskParams, TaskParams[keyof TaskParams]>)[key] = next[key]
    }
  }
  return patch
}

/** 提交前校验张数及硬参数；禁止静默降级，返回可操作的错误，不修改草稿。 */
export function getImageSubmissionError(params: TaskParams, settings: AppSettings, promptCount = 1, galleryTextToImage = false): string | null {
  if (!Number.isInteger(params.n) || params.n < 1 || params.n > getOutputImageLimitForSettings(settings) || params.n * promptCount > 10) return '一次提交最多生成 10 张图片，请调整提示词条数或每条张数。'
  const profile = getActiveApiProfile(settings)
  const capabilities = getImageParameterCapabilities(profile)
  const sizeError = getSitePixelSizeError(params, profile, galleryTextToImage)
  if (sizeError) return sizeError
  if (capabilities.siteRestricted) {
    const outputError = Object.values(getImageOutputIssues(params, profile))[0]
    if (outputError) return outputError
  }
  if (usesImageAspectRatio(profile, galleryTextToImage) && params.imageAspectRatio !== undefined && !normalizeImageAspectRatio(params.imageAspectRatio)) return '画布比例无效，请选择 1:3 至 3:1 范围内的比例。'
  if (profile.provider === 'grok') {
    if (params.aspect_ratio !== undefined && !getGrokAspectRatios(profile.model).includes(params.aspect_ratio)) return '当前 Grok 模型不支持所选比例，请重新选择。'
    if (params.resolution !== undefined && !normalizeGrokResolution(params.resolution)) return 'Grok 仅支持 1K/2K 分辨率档位，请重新选择。'
  } else if (profile.provider === 'openai' && !usesImageAspectRatio(profile, galleryTextToImage) && capabilities.sizeMode !== 'composition' && params.size !== 'auto' && normalizeModelImageSize(params.size, capabilities.sizeMode) !== params.size) {
    return '当前模型不支持所选尺寸，请重新选择。'
  }
  if (profile.provider !== 'fal' && !capabilities.qualities.includes(params.quality)) return '当前模型或通道不支持所选质量，请重新选择。'
  return null
}
