import { getActiveApiProfile, getCustomProviderDefinition } from './apiProfiles'
import { callFalAiImageApi } from './falAiImageApi'
import { callOpenAICompatibleImageApi } from './openaiCompatibleImageApi'
import type { CallApiOptions, CallApiResult } from './imageApiShared'
import { getGrokImageInputError } from './grokImage'
import { normalizeParamsForSettings } from './paramCompatibility'
import { getSiteProfileError, isSiteOfficialImageProfile } from './siteProfiles'
import { prepareSiteImageQuota } from './siteImageQuota'
import { getImageParameterCapabilities, getSitePixelSizeError } from './imageModels'
import { getBase64ImageFormat, normalizeBase64Image } from './imageApiShared'

export type { CallApiOptions, CallApiResult } from './imageApiShared'
export { normalizeBaseUrl } from './devProxy'

/** 校验连接与供应商限制，图片组按任务读取一次账号额度，统一落盘回调和最终返回的格式、张数。 */
export async function callImageApi(opts: CallApiOptions): Promise<CallApiResult> {
  const profile = getActiveApiProfile(opts.settings)
  const siteError = getSiteProfileError(profile)
  if (siteError) throw new Error(siteError)
  const galleryTextToImage = Boolean(opts.galleryTextToImage && !opts.inputImageDataUrls.length && !opts.maskDataUrl)
  const sizeError = getSitePixelSizeError(opts.params, profile, galleryTextToImage)
  if (sizeError) throw new Error(sizeError)
  if (profile.provider === 'fal') return callFalAiImageApi(opts, profile)
  if (profile.provider === 'grok') {
    const error = getGrokImageInputError(profile, opts.inputImageDataUrls.length, Boolean(opts.maskDataUrl))
    if (error) throw new Error(error)
    if (!opts.prompt.trim()) throw new Error('请输入提示词')
  }
  const params = normalizeParamsForSettings(opts.params, opts.settings, { hasInputImages: opts.inputImageDataUrls.length > 0, galleryTextToImage })
  let delivered = false
  const commitBatchResult = opts.commitBatchResult
  const result = await callOpenAICompatibleImageApi({
    ...opts,
    accountQuota: !opts.agentBatch && !opts.accountQuota && isSiteOfficialImageProfile(profile)
      ? await prepareSiteImageQuota(profile, opts.signal) : opts.accountQuota,
    galleryTextToImage,
    params,
    commitBatchResult: opts.agentBatch && params.n === 1 && profile.provider === 'openai' && commitBatchResult
      ? (result) => commitBatchResult(normalizeFinalImageResult(result))
      : undefined,
    onImageResult: opts.onImageResult ? async (event) => {
      delivered = true
      await opts.onImageResult?.({ ...event, result: profile.provider === 'openai' ? normalizeFinalImageResult(event.result) : event.result })
    } : undefined,
    nativeTransparentBackground: getImageParameterCapabilities(profile).transparency
      && (profile.provider !== 'openai' || params.output_format !== 'jpeg') && opts.nativeTransparentBackground,
  }, profile, getCustomProviderDefinition(opts.settings, profile.provider))
  if (!delivered) await opts.onImageResult?.({ requestIndex: 0, result: profile.provider === 'openai' ? normalizeFinalImageResult(result) : result })
  if (profile.provider !== 'openai') return result
  return normalizeFinalImageResult(result)
}

/** 最终回调与整批返回使用相同的 MIME 和实际格式，避免逐张保存丢失元数据。 */
function normalizeFinalImageResult(result: CallApiResult): CallApiResult {
  const actualParamsList = result.images.map((image, index) => {
    const format = getBase64ImageFormat(image)
    return { ...(result.actualParamsList?.[index] ?? result.actualParams), ...(format ? { output_format: format } : {}) }
  })
  return {
    ...result,
    images: result.images.map((image) => normalizeBase64Image(image, 'image/png')),
    actualParams: { ...result.actualParams, ...actualParamsList[0], n: result.images.length },
    actualParamsList,
  }
}
