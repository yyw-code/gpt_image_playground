import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_PARAMS } from '../types'
import { createDefaultOpenAIProfile, normalizeSettings } from './apiProfiles'
import { getImageParameterCapabilities, getImageRequestParameters, usesImageAspectRatio } from './imageModels'
import { getAgentImageParams, getImageSubmissionError, normalizeParamsForSettings } from './paramCompatibility'
import { getSiteImageKeyTag, setSiteConnection } from './siteProfiles'

const mode = vi.hoisted(() => ({ IS_SITE_MODE: true }))
vi.mock('./siteMode', () => mode)

const profile = createDefaultOpenAIProfile({ baseUrl: 'https://northbytehub.52ym.xyz/v1', codexCli: false })
afterEach(() => { setSiteConnection(); mode.IS_SITE_MODE = true })

describe('本站参数按实际通道限制', () => {
  it('Agent 提交保留图片组选择的 API 原生透明，其他分组和本地去背景独立处理', () => {
    setSiteConnection(profile)
    const selected = { ...profile, apiKey: 'fixture-agent', siteImageKeyTag: getSiteImageKeyTag(profile.baseUrl, 'fixture-agent'), transparentBackgroundMethod: 'api' as const }
    const params = { ...DEFAULT_PARAMS, n: 5, transparent_output: true }
    expect(getAgentImageParams(params, selected)).toMatchObject({ n: DEFAULT_PARAMS.n, transparent_output: true })
    expect(getAgentImageParams(params, { ...selected, siteImageKeyTag: undefined }).transparent_output).toBe(false)
    expect(getAgentImageParams(params, { ...selected, transparentBackgroundMethod: 'local' }).transparent_output).toBe(false)
  })

  it('更换为未识别密钥后保留已选像素并阻止提交，切回后恢复', () => {
    setSiteConnection(profile)
    const selected = { ...profile, model: 'gpt-image-2', streamImages: false, apiKey: 'fixture', siteImageKeyTag: getSiteImageKeyTag(profile.baseUrl, 'fixture') }
    const params = { ...DEFAULT_PARAMS, size: '2800x2000', sitePixelSize: true as const }
    for (const patch of [{ apiKey: 'other' }, { siteImageKeyTag: undefined }]) {
      const changed = { ...selected, ...patch }
      const settings = normalizeSettings({ profiles: [changed] })
      expect(usesImageAspectRatio(changed, true)).toBe(true)
      expect(getImageSubmissionError(params, settings, 1, true)).toContain(params.size)
      expect(normalizeParamsForSettings(params, settings, { galleryTextToImage: true })).toMatchObject(params)
    }
    expect(usesImageAspectRatio(selected, true)).toBe(false)
    expect(getImageSubmissionError(params, normalizeSettings({ profiles: [selected] }), 1, true)).toBeNull()
  })

  it.each(['gpt-image-2', 'gpt-image-2.5-flare', 'gpt-image-2.6-sunburst'])('图片组 %s 在生成、编辑和 Responses 工具上使用原生像素、格式与对应模型的质量', (model) => {
    setSiteConnection(profile)
    for (const apiMode of ['images', 'responses'] as const) {
      const selected = { ...profile, apiKey: 'fixture', siteImageKeyTag: getSiteImageKeyTag(profile.baseUrl, 'fixture'), apiMode,
        model: apiMode === 'images' ? model : 'gpt-6.1-sol', imageGenerationModel: model, codexCli: true, streamImages: true }
      const settings = normalizeSettings({ profiles: [selected] })
      const params = { ...DEFAULT_PARAMS, size: '3840x2160', quality: 'high' as const, output_format: 'webp' as const, output_compression: 70 }
      expect(usesImageAspectRatio(selected)).toBe(false)
      expect(getImageSubmissionError(params, settings)).toBeNull()
      expect(getImageRequestParameters(params, selected)).toMatchObject({ size: params.size, quality: 'high', output_format: 'webp', output_compression: 70 })
      expect(getImageParameterCapabilities(selected).qualities.includes('max')).toBe(model !== 'gpt-image-2')
      expect(getImageSubmissionError({ ...params, complexity: 'low' }, settings) === null).toBe(model === 'gpt-image-2.6-sunburst')
      expect(getImageSubmissionError({ ...params, size: '1537x864' }, settings)).toContain('尺寸')
    }
  })

  it.each(['gpt-image-2.5-sunburst', 'gpt-image-2.5-flare', 'gpt-image-2.6-sunburst', 'gpt-image-2.6-flare'])('%s 的画廊及 Agent 使用比例引导，不开放精确像素及未经验证的质量', (model) => {
    setSiteConnection(profile)
    for (const apiMode of ['images', 'responses'] as const) {
      for (const codexCli of [false, true]) {
        const selected = { ...profile, apiMode, codexCli, model: apiMode === 'images' ? model : 'gpt-6.1-sol', imageGenerationModel: model }
        expect(usesImageAspectRatio(selected)).toBe(true)
        expect(getImageParameterCapabilities(selected).qualities).toEqual(['auto'])
        const settings = normalizeSettings({ profiles: [selected], activeProfileId: selected.id })
        const stale = { ...DEFAULT_PARAMS, quality: 'max' as const, output_compression: 80 }
        expect(normalizeParamsForSettings(stale, settings)).toMatchObject({ quality: 'max', output_compression: 80 })
        expect(getImageSubmissionError(stale, settings)).toContain('质量不可用')
        expect(() => getImageRequestParameters(stale, selected)).toThrow('质量不可用')
      }
    }
  })

  it.each(['images', 'responses'] as const)('%s 只开放已确认格式和自动质量，不沿用官方模型全部能力', (apiMode) => {
    setSiteConnection(profile)
    const selected = { ...profile, apiMode, imageGenerationModel: profile.model }
    const capabilities = getImageParameterCapabilities(selected)
    expect(capabilities.formats).toEqual(['png'])
    expect(capabilities.qualities).toEqual(['auto'])
    expect(capabilities.compression).toBe(false)
    expect(capabilities.transparency).toBe(false)
    expect(capabilities.moderation).toBe(false)
    expect(capabilities.formatReasons.webp).toContain(apiMode === 'images' ? '实际返回 PNG' : '组合尚未验证')
    expect(getImageRequestParameters(DEFAULT_PARAMS, selected)).toMatchObject({ output_format: 'png', quality: 'auto' })
  })

  it.each([false, true])('CLI=%s 保留旧格式和质量草稿，提交明确拦截，不静默转 PNG', (codexCli) => {
    setSiteConnection(profile)
    const settings = normalizeSettings({ profiles: [{ ...profile, codexCli }] })
    const params = { ...DEFAULT_PARAMS, output_format: 'webp' as const, quality: 'high' as const, output_compression: 80, transparent_output: true }
    expect(normalizeParamsForSettings(params, settings)).toMatchObject(params)
    expect(getImageSubmissionError(params, settings)).not.toBeNull()
    expect(getImageSubmissionError({ ...DEFAULT_PARAMS, output_format: 'webp' }, settings)).toContain('格式')
    expect(getImageSubmissionError({ ...DEFAULT_PARAMS, output_compression: 80 }, settings)).toContain('压缩率')
    expect(getImageSubmissionError({ ...DEFAULT_PARAMS, transparent_output: true }, settings)).toContain('透明背景')
    expect(getImageSubmissionError(DEFAULT_PARAMS, settings)).toBeNull()
  })

  it('未支持的参数不能绕过 UI 进入本站请求构造', () => {
    setSiteConnection(profile)
    expect(() => getImageRequestParameters({ ...DEFAULT_PARAMS, output_format: 'webp' }, profile)).toThrow('格式')
  })

  it('本站限制不影响外站、非站点模式或其他供应商，切回支持通道后恢复能力', () => {
    setSiteConnection(profile)
    for (const selected of [{ ...profile, baseUrl: 'https://api.openai.com/v1' }, { ...profile, provider: 'custom' }]) {
      expect(getImageParameterCapabilities(selected).formats).toEqual(['png', 'jpeg', 'webp'])
      expect(getImageParameterCapabilities(selected).qualities).toContain('high')
    }
    mode.IS_SITE_MODE = false
    expect(getImageParameterCapabilities(profile).formats).toContain('webp')
    expect(getImageRequestParameters({ ...DEFAULT_PARAMS, output_format: 'webp', output_compression: 80 }, profile)).toMatchObject({ output_format: 'webp', output_compression: 80 })
  })
})


it('本站仅对实测 Responses 模型组合开放 JPEG/WebP，CLI 或流式仍禁用', () => {
  setSiteConnection(profile)
  const verified = { ...profile, apiMode: 'responses' as const, model: 'gpt-6.1-sol', imageGenerationModel: 'gpt-image-2.5-sunburst', streamImages: false }
  expect(getImageParameterCapabilities(verified).formats).toEqual(['png', 'jpeg', 'webp'])
  for (const patch of [{ codexCli: true }, { streamImages: true }, { model: 'other-text' }, { imageGenerationModel: 'gpt-image-2.6-sunburst' }]) {
    expect(getImageParameterCapabilities({ ...verified, ...patch }).formats).not.toContain('webp')
  }
  expect(getImageRequestParameters({ ...DEFAULT_PARAMS, output_format: 'webp' }, verified)).toMatchObject({ output_format: 'webp' })
})
