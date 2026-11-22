import { describe, expect, it } from 'vitest'
import type { AgentConversation, AppSettings, FavoriteCollection } from '../types'
import { DEFAULT_PARAMS } from '../types'
import { DEFAULT_IMAGES_MODEL, DEFAULT_SETTINGS, switchApiProfileProvider } from './apiProfiles'
import { DEFAULT_FAVORITE_COLLECTION_ID } from './favoriteState'
import { createPersistedState, mergePersistedAgentConversations, migratePersistedState, normalizePersistedState } from './persistedState'

const imageA = { id: 'image-a', dataUrl: 'data:image/png;base64,image-a' }
const collectionA: FavoriteCollection = { id: 'collection-a', name: '收藏夹 A', createdAt: 1, updatedAt: 1 }

it('分组随原持久化状态往返，旧设置缺少字段时不改变配置、收藏或草稿', () => {
  const original = source()
  const galleryGroups = [{ id: 'group', name: '作品', taskIds: ['old-task'] }]
  const stored = createPersistedState({ ...original, galleryGroups })
  expect(normalizePersistedState(stored, fallback())!.state.galleryGroups).toEqual(galleryGroups)
  const legacy = normalizePersistedState(createPersistedState(original), fallback())!.state
  expect(legacy.galleryGroups).toEqual([])
  expect(legacy.settings).toEqual(stored.settings)
  expect(legacy.favoriteCollections).toEqual(stored.favoriteCollections)
  expect(legacy.prompt).toBe(original.prompt)
})

it('重载后保留画廊和 Agent 的独立比例，并丢弃不合法的导入值', () => {
  const restored = normalizePersistedState({
    galleryParams: { ...DEFAULT_PARAMS, size: '1280x544', imageAspectRatio: '21:9' },
    agentParams: { ...DEFAULT_PARAMS, size: '864x1536', imageAspectRatio: '9:16' },
  }, fallback(), 1)!.state
  expect(restored.galleryParams?.imageAspectRatio).toBe('21:9')
  expect(restored.agentParams?.imageAspectRatio).toBe('9:16')
  expect(normalizePersistedState({ params: { ...DEFAULT_PARAMS, imageAspectRatio: 'bad' } }, fallback(), 1)!.state.params).not.toHaveProperty('imageAspectRatio')
  expect(normalizePersistedState({ params: DEFAULT_PARAMS }, fallback(), 1)!.state.params).not.toHaveProperty('imageAspectRatio')
})

function conversation(patch: Partial<AgentConversation> = {}): AgentConversation {
  return {
    id: 'conversation-a',
    title: '对话 A',
    activeRoundId: null,
    createdAt: 1,
    updatedAt: 1,
    rounds: [],
    messages: [],
    ...patch,
  }
}

function source(settings: AppSettings = DEFAULT_SETTINGS) {
  return {
    settings,
    params: { ...DEFAULT_PARAMS },
    prompt: '画廊输入',
    inputImages: [imageA],
    maskDraft: null,
    maskEditorImageId: null,
    dismissedCodexCliPrompts: [],
    appMode: 'gallery' as const,
    galleryInputDraft: null,
    agentConversations: [conversation()],
    activeAgentConversationId: 'conversation-a',
    agentInputDrafts: {},
    agentSidebarCollapsed: true,
    agentAssetTab: 'outputs' as const,
    agentAssetPanelCollapsed: false,
    favoriteCollections: [collectionA],
    defaultFavoriteCollectionId: collectionA.id,
    supportPromptDismissed: false,
    supportPromptOpen: false,
    supportPromptSkippedForImportedData: false,
  }
}

function fallback() {
  return {
    settings: DEFAULT_SETTINGS,
    params: { ...DEFAULT_PARAMS },
    dismissedCodexCliPrompts: ['current'],
    agentConversations: [conversation({ id: 'indexed-conversation' })],
    favoriteCollections: [collectionA],
    defaultFavoriteCollectionId: collectionA.id,
  }
}

describe('persisted state codec', () => {
  it.each(['gallery', 'agent'] as const)('在 %s 模式持久化并恢复两边草稿的有效画板布局', (appMode) => {
    const sketchLayout = { width: 100, height: 80, imageBounds: { x: 10, y: 5, width: 60, height: 70 } }
    const inputImages = [
      { ...imageA, sketchLayout },
      { id: 'invalid', dataUrl: 'data:ignore', sketchLayout: { ...sketchLayout, width: 0 } },
      { id: 'legacy', dataUrl: 'data:legacy' },
    ]
    const draft = { prompt: '保留参考图', inputImages, maskEditorImageId: null, maskDraft: null, updatedAt: 10 }
    const saved = createPersistedState({ ...source(), ...draft, appMode, galleryInputDraft: draft, agentInputDrafts: { 'conversation-a': draft } })
    const expected = [{ id: imageA.id, dataUrl: '', sketchLayout }, { id: 'invalid', dataUrl: '' }, { id: 'legacy', dataUrl: '' }]
    expect(saved.inputImages).toEqual(expected)
    expect(saved.galleryInputDraft?.inputImages).toEqual(expected)
    expect(saved.agentInputDrafts['conversation-a'].inputImages).toEqual(expected)
    const restored = normalizePersistedState(JSON.parse(JSON.stringify(saved)), fallback(), 11)!.state
    expect(restored.inputImages).toEqual(expected)
    expect(restored.galleryInputDraft?.inputImages).toEqual(expected)
    expect(restored.agentInputDrafts['conversation-a'].inputImages).toEqual(expected)
  })

  it('草稿刷新后保留临时复用的配置身份，关闭输入恢复则清除', () => {
    const saved = createPersistedState({ ...source({ ...DEFAULT_SETTINGS, persistInputOnRestart: true }), reusedTaskApiProfileId: 'original', reusedTaskApiProfileScope: 'agent', reusedTaskApiModel: 'original-model', reusedTaskApiProfileName: '原配置' })
    expect(normalizePersistedState(saved, fallback())!.state).toMatchObject({ reusedTaskApiProfileId: 'original', reusedTaskApiProfileScope: 'agent', reusedTaskApiModel: 'original-model' })
    expect(normalizePersistedState({ ...saved, settings: { ...saved.settings, persistInputOnRestart: false } }, fallback())!.state.reusedTaskApiProfileId).toBeNull()
  })
  it('restores valid optional complexity independently and discards invalid external values', () => {
    const saved = createPersistedState({ ...source(), params: { ...DEFAULT_PARAMS, complexity: 'low' }, galleryParams: DEFAULT_PARAMS, agentParams: { ...DEFAULT_PARAMS, complexity: 'medium' } })
    const restored = normalizePersistedState(JSON.parse(JSON.stringify(saved)), fallback())!.state
    expect(restored.galleryParams?.complexity).toBe('low')
    expect(restored.agentParams?.complexity).toBe('medium')
    for (const complexity of ['auto', 'max', {}, 1, null]) {
      expect(normalizePersistedState({ params: { ...DEFAULT_PARAMS, complexity } }, fallback())!.state.params).not.toHaveProperty('complexity')
    }
  })
  it('两套生成参数分别保存和恢复，旧版共享参数仅复制一次', () => {
    const saved = createPersistedState({ ...source(), appMode: 'agent', params: { ...DEFAULT_PARAMS, size: '1024x1536' }, galleryParams: { ...DEFAULT_PARAMS, size: '1536x1024' }, agentParams: DEFAULT_PARAMS })
    const restored = normalizePersistedState(JSON.parse(JSON.stringify(saved)), fallback())!.state
    expect(restored.params.size).toBe('1024x1536')
    expect(restored.galleryParams?.size).toBe('1536x1024')
    expect(restored.agentParams?.size).toBe('1024x1536')
    const legacy = normalizePersistedState({ params: { ...DEFAULT_PARAMS, size: '1024x1024' } }, fallback())!.state
    expect(legacy.galleryParams?.size).toBe('1024x1024')
    expect(legacy.agentParams?.size).toBe('1024x1024')
    expect(legacy.galleryParams).not.toBe(legacy.agentParams)
  })
  it('restores Grok geometry without losing legacy GPT parameters', () => {
    const restored = normalizePersistedState({ params: { ...DEFAULT_PARAMS, resolution: '2k', aspect_ratio: '9:16' } }, fallback(), 1)!.state.params
    expect(restored).toMatchObject({ ...DEFAULT_PARAMS, resolution: '2k', aspect_ratio: '9:16' })
    expect(normalizePersistedState({ params: DEFAULT_PARAMS }, fallback(), 1)!.state.params).toEqual(DEFAULT_PARAMS)
  })

  it('discards invalid external Grok geometry', () => {
    const restored = normalizePersistedState({ params: { ...DEFAULT_PARAMS, resolution: '4k', aspect_ratio: 'invalid' } }, fallback(), 1)!.state.params
    expect(restored).not.toHaveProperty('resolution')
    expect(restored).not.toHaveProperty('aspect_ratio')
  })

  it.each([undefined, 'custom-image-model', '', '   '])('restores profile and legacy top-level tool model %s without autofilling', (imageGenerationModel) => {
    const profile = { apiMode: 'responses', model: 'legacy-text-model', ...(imageGenerationModel === undefined ? {} : { imageGenerationModel }) }
    for (const settings of [profile, { profiles: [profile] }]) {
      const result = normalizePersistedState({ settings }, fallback(), 100)!
      expect(result.state.settings.profiles[0]).toMatchObject({
        model: 'legacy-text-model',
        imageGenerationModel: imageGenerationModel?.trim() ?? '',
      })
    }
  })

  it.each([undefined, 'draft-image-model', ''])('restores saved provider tool model %s instead of inheriting the active model', (imageGenerationModel) => {
    const result = normalizePersistedState({ settings: { profiles: [{
      provider: 'fal',
      imageGenerationModel: DEFAULT_IMAGES_MODEL,
      providerDrafts: { openai: { apiMode: 'responses', model: 'saved-text-model', ...(imageGenerationModel === undefined ? {} : { imageGenerationModel }) } },
    }] } }, fallback(), 100)!
    expect(switchApiProfileProvider(result.state.settings.profiles[0], 'openai')).toMatchObject({
      apiMode: 'responses',
      model: 'saved-text-model',
      imageGenerationModel: imageGenerationModel ?? '',
    })
  })

  it('retains new defaults when no settings were persisted', () => {
    expect(normalizePersistedState({}, fallback(), 100)!.state.settings.profiles[0].imageGenerationModel).toBe(DEFAULT_IMAGES_MODEL)
  })

  it.each(['xhigh', 'max'] as const)('restores the %s GPT Image 2.5 quality level', (quality) => {
    const result = normalizePersistedState({ params: { ...DEFAULT_PARAMS, quality } }, fallback(), 100)!

    expect(result.state.params.quality).toBe(quality)
  })

  it('rejects non-record unknown data and falls back field-by-field for an invalid record', () => {
    class ExternalState {}

    expect(normalizePersistedState(null, fallback(), 100)).toBeNull()
    expect(normalizePersistedState([], fallback(), 100)).toBeNull()
    expect(normalizePersistedState(new Date(), fallback(), 100)).toBeNull()
    expect(normalizePersistedState(new Map(), fallback(), 100)).toBeNull()
    expect(normalizePersistedState(new ExternalState(), fallback(), 100)).toBeNull()

    const result = normalizePersistedState({
      params: { quality: 'invalid', n: Number.NaN },
      dismissedCodexCliPrompts: 'invalid',
      favoriteCollections: 'invalid',
      appMode: 'invalid',
      setPrompt: 'external action must not escape the codec',
    }, fallback(), 100)!

    expect(result.state.params).toEqual(DEFAULT_PARAMS)
    expect(result.state.dismissedCodexCliPrompts).toEqual(['current'])
    expect(result.state.favoriteCollections).toEqual([collectionA])
    expect(result.state.agentConversations.map((item) => item.id)).toEqual(['indexed-conversation'])
    expect(result.state.appMode).toBe('gallery')
    expect(result.state).not.toHaveProperty('setPrompt')
  })

  it('migrates old Agent conversations without retaining generated image payloads', () => {
    const legacy = conversation({
      activeRoundId: 'round-a',
      rounds: [{
        id: 'round-a',
        index: 1,
        parentRoundId: null,
        userMessageId: 'user-a',
        prompt: '画一张图',
        inputImageIds: [],
        outputTaskIds: [],
        responseOutput: [
          { type: 'image_generation_call', id: 'image-call-a', result: 'legacy-base64-a' },
          { type: 'image_generation_call', id: 'image-call-b', result: { b64_json: 'legacy-base64-b', base64: 'legacy-base64-c' } },
        ],
        status: 'done',
        error: null,
        createdAt: 1,
        finishedAt: 2,
      }],
    })

    const migrated = migratePersistedState({ agentConversations: [legacy] }, 1)
    const serialized = JSON.stringify(migrated)
    expect(serialized).toContain('image_generation_call')
    expect(serialized).not.toContain('legacy-base64')
    expect(migratePersistedState('invalid', 1)).toBe('invalid')
  })

  it('normalizes legacy conversations, active ID, and top-level Agent draft fallback', () => {
    const result = normalizePersistedState({
      settings: DEFAULT_SETTINGS,
      appMode: 'agent',
      agentConversations: [{
        ...conversation(),
        rounds: [{
          id: 'round-a',
          userMessageId: 'user-a',
          prompt: '旧轮次',
          status: 'running',
        }],
      }],
      activeAgentConversationId: 'conversation-a',
      prompt: '旧版 Agent 草稿',
      inputImages: [imageA],
    }, fallback(), 100)!

    expect(result.hasLegacyAgentConversations).toBe(true)
    expect(result.shouldMigrateAgentConversations).toBe(true)
    expect(result.state.activeAgentConversationId).toBe('conversation-a')
    expect(result.state.agentConversations[0].rounds[0]).toMatchObject({ status: 'error', error: '上次请求已中断' })
    expect(result.state.agentInputDrafts['conversation-a']).toMatchObject({ prompt: '旧版 Agent 草稿', inputImages: [imageA] })
    expect(result.state.prompt).toBe('旧版 Agent 草稿')
  })

  it('persists gallery and Agent drafts only when input persistence is enabled', () => {
    const previousPresetConfig = {
      customProviders: [],
      profiles: [DEFAULT_SETTINGS.profiles[0]],
    }
    const enabled = createPersistedState({
      ...source(),
      previousPresetConfig,
      agentInputDrafts: {
        'conversation-a': {
          prompt: 'Agent 草稿',
          inputImages: [imageA],
          maskDraft: null,
          maskEditorImageId: null,
          updatedAt: 1,
        },
      },
    })
    const disabled = createPersistedState({
      ...source({ ...DEFAULT_SETTINGS, persistInputOnRestart: false }),
      appMode: 'agent',
      prompt: '不应持久化的可见 Agent 输入',
      agentInputDrafts: {
        'conversation-a': {
          prompt: '不应持久化的 Agent 草稿',
          inputImages: [imageA],
          maskDraft: null,
          maskEditorImageId: null,
        },
      },
    })
    const legacyConversation = conversation({
      activeRoundId: 'round-a',
      rounds: [{
        id: 'round-a',
        index: 1,
        parentRoundId: null,
        userMessageId: 'user-a',
        prompt: '旧轮次',
        inputImageIds: [],
        outputTaskIds: [],
        responseOutput: [{ type: 'image_generation_call', result: 'legacy-conversation-base64' }],
        status: 'done',
        error: null,
        createdAt: 1,
        finishedAt: 2,
      }],
    })
    const withLegacyConversation = createPersistedState({ ...source(), agentConversations: [legacyConversation] }, true)

    expect(enabled.prompt).toBe('画廊输入')
    expect(enabled.inputImages).toEqual([{ id: imageA.id, dataUrl: '' }])
    expect(enabled.galleryInputDraft?.inputImages).toEqual([{ id: imageA.id, dataUrl: '' }])
    expect(enabled.agentInputDrafts['conversation-a'].inputImages).toEqual([{ id: imageA.id, dataUrl: '' }])
    expect(enabled.previousPresetConfig).toEqual(previousPresetConfig)
    expect(disabled).not.toHaveProperty('prompt')
    expect(disabled).not.toHaveProperty('inputImages')
    expect(disabled.galleryInputDraft).toBeNull()
    expect(disabled.agentInputDrafts).toEqual({})
    expect(JSON.stringify(withLegacyConversation.agentConversations)).not.toContain('legacy-conversation-base64')
  })

  it('preserves an empty deployed profile snapshot when restoring persisted state', () => {
    const result = normalizePersistedState({
      previousPresetConfig: {
        customProviders: [{ id: 'provider-a', name: 'Provider A', submit: { path: 'generate' } }],
        profiles: [],
      },
    }, fallback())!

    expect(result.state.previousPresetConfig?.profiles).toEqual([])
    expect(result.state.previousPresetConfig?.customProviders).toEqual([
      expect.objectContaining({ id: 'provider-a' }),
    ])
  })

  it('does not restore Agent drafts or legacy top-level input when input persistence is disabled', () => {
    const result = normalizePersistedState({
      settings: { ...DEFAULT_SETTINGS, persistInputOnRestart: false },
      appMode: 'agent',
      activeAgentConversationId: 'indexed-conversation',
      prompt: '旧版顶层 Agent 输入',
      inputImages: [imageA],
      galleryInputDraft: { prompt: '画廊草稿', inputImages: [imageA] },
      agentInputDrafts: {
        'indexed-conversation': { prompt: 'Agent 草稿', inputImages: [imageA] },
      },
    }, fallback(), 100)!

    expect(result.state.activeAgentConversationId).toBe('indexed-conversation')
    expect(result.state.galleryInputDraft).toBeNull()
    expect(result.state.agentInputDrafts).toEqual({})
    expect(result.state.prompt).toBe('')
    expect(result.state.inputImages).toEqual([])
    expect(result.state.maskDraft).toBeNull()
    expect(result.state.maskEditorImageId).toBeNull()
  })

  it('filters malformed external response output before later payload stripping', () => {
    const result = normalizePersistedState({
      agentConversations: [{
        ...conversation(),
        activeRoundId: 'round-a',
        rounds: [{
          id: 'round-a',
          userMessageId: 'user-a',
          responseOutput: [
            null,
            [],
            'invalid',
            {},
            { type: '' },
            { type: 'message', content: 'invalid' },
            { type: 'message', content: [
              null,
              { type: 'output_text', text: 123 },
              { type: 'output_text', text: '安全文本' },
              { type: 'refusal', refusal: '拒绝文本' },
              { type: 'future_content_part', custom: true },
            ] },
            { type: 'function_call', call_id: 'bad-call', name: 'tool', arguments: null },
            { type: 'function_call_output', call_id: 'bad-call', output: null },
            { type: 'function_call', call_id: 'paired', name: 'tool', arguments: '{}' },
            { type: 'function_call_output', call_id: 'paired', output: '{}' },
            { type: 'function_call', call_id: 'content-output', name: 'tool', arguments: '{}' },
            { type: 'function_call_output', call_id: 'content-output', output: [
              { type: 'input_text', text: '数组工具输出' },
              { type: 'future_input_part', custom: true },
            ] },
            { type: 'future_response_item', custom: true },
            { type: 'image_generation_call', result: 'external-base64' },
            { type: 'image_generation_call', id: 'pending-image', result: null },
          ],
        }],
      }],
    }, fallback(), 100)!
    const encoded = createPersistedState({
      ...source(),
      agentConversations: result.state.agentConversations,
    }, true)

    expect(result.state.agentConversations[0].rounds[0].responseOutput).toEqual([
      { type: 'message', content: [
        { type: 'output_text', text: '安全文本' },
        { type: 'refusal', refusal: '拒绝文本' },
        { type: 'future_content_part', custom: true },
      ] },
      { type: 'function_call', call_id: 'paired', name: 'tool', arguments: '{}' },
      { type: 'function_call_output', call_id: 'paired', output: '{}' },
      { type: 'function_call', call_id: 'content-output', name: 'tool', arguments: '{}' },
      { type: 'function_call_output', call_id: 'content-output', output: [
        { type: 'input_text', text: '数组工具输出' },
        { type: 'future_input_part', custom: true },
      ] },
      { type: 'future_response_item', custom: true },
      { type: 'image_generation_call', result: 'external-base64' },
      { type: 'image_generation_call', id: 'pending-image', result: null },
    ])
    expect(JSON.stringify(encoded.agentConversations)).not.toContain('external-base64')
    expect(encoded.agentConversations?.[0].rounds[0].responseOutput).toContainEqual({
      type: 'function_call_output',
      call_id: 'content-output',
      output: [
        { type: 'input_text', text: '数组工具输出' },
        { type: 'future_input_part', custom: true },
      ],
    })
    expect(encoded.agentConversations?.[0].rounds[0].responseOutput).toContainEqual({ type: 'image_generation_call', id: 'pending-image', result: null })
  })

  it('restores old gallery and keyed Agent drafts while normalizing favorites and default ID', () => {
    const gallery = normalizePersistedState({
      settings: DEFAULT_SETTINGS,
      prompt: '旧画廊草稿',
      inputImages: [{ id: imageA.id, dataUrl: 123 }],
      favoriteCollections: [
        { id: '', name: '无效' },
        { id: 'collection-b', name: '  收藏夹 B  ', createdAt: 2, updatedAt: 3 },
      ],
      defaultFavoriteCollectionId: 'missing',
    }, fallback(), 100)!
    const agent = normalizePersistedState({
      settings: DEFAULT_SETTINGS,
      appMode: 'agent',
      activeAgentConversationId: 'indexed-conversation',
      agentInputDrafts: {
        'indexed-conversation': { prompt: 'IndexedDB 对话草稿', inputImages: [imageA], updatedAt: 1 },
        orphan: { prompt: '兼容保留的 keyed 草稿', inputImages: [], updatedAt: 1 },
      },
    }, fallback(), 100)!
    const emptyFavorites = normalizePersistedState({ favoriteCollections: [] }, fallback(), 100)!

    expect(gallery.state.galleryInputDraft).toMatchObject({ prompt: '旧画廊草稿', inputImages: [{ id: imageA.id, dataUrl: '' }] })
    expect(gallery.state.favoriteCollections).toEqual([{ id: 'collection-b', name: '收藏夹 B', createdAt: 2, updatedAt: 3 }])
    expect(gallery.state.defaultFavoriteCollectionId).toBe('collection-b')
    expect(agent.state.activeAgentConversationId).toBe('indexed-conversation')
    expect(agent.state.prompt).toBe('IndexedDB 对话草稿')
    expect(Object.keys(agent.state.agentInputDrafts)).toEqual(['indexed-conversation', 'orphan'])
    expect(emptyFavorites.state.favoriteCollections[0].id).toBe(DEFAULT_FAVORITE_COLLECTION_ID)
    expect(emptyFavorites.state.defaultFavoriteCollectionId).toBe(DEFAULT_FAVORITE_COLLECTION_ID)
  })

  it('plans legacy and IndexedDB conversation merging by freshness and creation order', () => {
    const merged = mergePersistedAgentConversations(
      [conversation({ id: 'same', createdAt: 2, updatedAt: 5, title: 'IndexedDB' })],
      [
        conversation({ id: 'same', createdAt: 2, updatedAt: 6, title: 'legacy' }),
        conversation({ id: 'first', createdAt: 1, updatedAt: 1 }),
      ],
    )

    expect(merged.map((item) => item.id)).toEqual(['first', 'same'])
    expect(merged[1].title).toBe('legacy')
  })
})
