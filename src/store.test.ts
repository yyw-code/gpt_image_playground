import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import { DEFAULT_PARAMS } from './types'
import { createDefaultFalProfile, createDefaultOpenAIProfile, DEFAULT_RESPONSES_MODEL, DEFAULT_SETTINGS, migrateLegacyGrokTask, normalizeSettings } from './lib/apiProfiles'
import type { AgentConversation, AgentConversationChange, ExportData, StoredImage, StoredImageThumbnail, TaskRecord } from './types'
import { getSelectedImageMentionLabel } from './lib/promptImageMentions'
import { hasActiveDataOperations, hasInterruptibleOperations, trackDataTransfer } from './lib/dataOperations'
import { cancelDataProgress, useDataProgress } from './lib/dataProgress'
import { deleteAgentRoundFromConversation, getActiveAgentRounds, getAgentConversationTaskIds, getAgentRoundTaskIds, remapAgentRoundMentionsForPathChange } from './lib/agentConversationState'
import { cleanStaleAgentInputDrafts } from './lib/inputDraftState'
import { normalizePersistedState } from './lib/persistedState'
import { setPresetConfig } from './lib/presetConfig'
import * as platform from './lib/platform'
import * as imageCacheModule from './lib/imageCache'
import * as saveFileModule from './lib/saveFile'
import { readExportZipManifest } from './lib/exportZip'
import { FetchConnectError } from './lib/platform'
import { enqueueImageRequest } from './lib/imageRequestQueue'
vi.mock('./lib/db', async () => {
  const { mergeAgentConversationChange } = await import('./lib/agentConversationChanges')
  const { mergeImportedAgentConversations } = await import('./lib/agentConversationState')
  const tasks = new Map<string, TaskRecord>()
  const images = new Map<string, StoredImage>()
  const thumbnails = new Map<string, StoredImageThumbnail>()
  const agentConversations = new Map<string, AgentConversation>()
  let imageSeq = 0

  /** 测试使用与真实数据库相同的会话合并语义，Map 模拟原子事务中的当前存储值。 */
  function applyChanges(changes: AgentConversationChange[]) {
    for (const change of changes) {
      const id = (change.next ?? change.previous)!.id
      const result = mergeAgentConversationChange(agentConversations.get(id), change)
      if (result) agentConversations.set(id, result)
      else agentConversations.delete(id)
    }
  }

  return {
    CURRENT_THUMBNAIL_VERSION: 2,
    addTaskIfMissing: vi.fn(async (task: TaskRecord) => {
      if (tasks.has(task.id)) return false
      tasks.set(task.id, task)
      return true
    }),
    addImageIfMissing: async (image: StoredImage) => {
      if (images.has(image.id)) return false
      images.set(image.id, image)
      return true
    },
    addThumbnailIfMissing: async (thumbnail: StoredImageThumbnail) => {
      if (thumbnails.has(thumbnail.id)) return false
      thumbnails.set(thumbnail.id, thumbnail)
      return true
    },
    getAllTasks: vi.fn(async () => [...tasks.values()]),
    /** 模拟只读按编号获取，并包含所观察轮次在别页新产生的图片任务。 */
    readObservedGenerations: vi.fn(async (rounds: ReadonlyMap<string, ReadonlySet<string>>, taskIds: ReadonlySet<string>) => {
      const selected = new Map([...agentConversations].filter(([id]) => rounds.has(id)))
      const ids = new Set(taskIds)
      for (const conversation of selected.values()) for (const round of conversation.rounds) {
        if (rounds.get(conversation.id)?.has(round.id)) for (const taskId of round.outputTaskIds) ids.add(taskId)
      }
      return { conversations: selected, tasks: new Map([...tasks].filter(([id]) => ids.has(id))) }
    }),
    putTask: vi.fn(async (task: TaskRecord) => {
      tasks.set(task.id, task)
      return task.id
    }),
    deleteTask: vi.fn(async (id: string) => {
      tasks.delete(id)
    }),
    commitTaskDeletion: vi.fn(async (deletedTaskIds: string[], updatedTasks: TaskRecord[], changes: AgentConversationChange[]) => {
      for (const id of deletedTaskIds) tasks.delete(id)
      for (const task of updatedTasks) tasks.set(task.id, task)
      applyChanges(changes)
    }),
    clearTasks: async () => {
      tasks.clear()
    },
    getAllAgentConversations: vi.fn(async () => [...agentConversations.values()].sort((a, b) => a.createdAt - b.createdAt)),
    applyAgentConversationChanges: vi.fn(async (changes: AgentConversationChange[]) => applyChanges(changes)),
    mergeAgentConversationBackups: vi.fn(async (backups: AgentConversation[]) => {
      const merged = mergeImportedAgentConversations([...agentConversations.values()], backups)
      for (const conversation of merged) agentConversations.set(conversation.id, conversation)
      return merged
    }),
    putAgentConversation: async (conversation: AgentConversation) => {
      agentConversations.set(conversation.id, conversation)
      return conversation.id
    },
    deleteAgentConversation: async (id: string) => {
      agentConversations.delete(id)
    },
    clearAgentConversations: async () => {
      agentConversations.clear()
    },
    replaceAgentConversations: async (conversations: AgentConversation[]) => {
      agentConversations.clear()
      for (const conversation of conversations) agentConversations.set(conversation.id, conversation)
    },
    getImage: async (id: string) => images.get(id),
    getStoredImageThumbnail: async (id: string) => thumbnails.get(id),
    getImageThumbnail: async (id: string) => thumbnails.get(id),
    getImageMeta: async (id: string) => images.get(id),
    getAllImageIds: vi.fn(async () => [...images.keys()]),
    getAllImages: async () => [...images.values()],
    putImage: async (image: StoredImage) => {
      images.set(image.id, image)
      return image.id
    },
    putImageThumbnail: async (thumbnail: StoredImageThumbnail) => {
      thumbnails.set(thumbnail.id, thumbnail)
      return thumbnail.id
    },
    deleteImage: vi.fn(async (id: string) => {
      images.delete(id)
      thumbnails.delete(id)
    }),
    clearImages: async () => {
      images.clear()
      thumbnails.clear()
    },
    storeImage: async (dataUrl: string, source: StoredImage['source'] = 'upload') => {
      const id = `stored-image-${++imageSeq}`
      images.set(id, { id, dataUrl, source, createdAt: Date.now() })
      return id
    },
    /** 正常夹具用内存图片替身；损坏结果交给实际存储入口验证是否在写入前被拒绝。 */
    storeImageWithSize: async (dataUrl: string, source: StoredImage['source'] = 'upload', requireDecoded = false) => {
      if (requireDecoded && dataUrl === invalidImageDataUrl) {
        const db = await vi.importActual<typeof import('./lib/db')>('./lib/db')
        return db.storeImageWithSize(dataUrl, source, true)
      }
      const id = `stored-image-${++imageSeq}`
      const size = dataUrl.match(/(\d+)x(\d+)/)
      const width = size ? Number(size[1]) : undefined
      const height = size ? Number(size[2]) : undefined
      images.set(id, { id, dataUrl, source, createdAt: Date.now(), width, height })
      return { id, width, height }
    },
  }
})
vi.mock('./lib/api', () => ({
  callImageApi: vi.fn(async () => ({
    images: [],
    actualParams: {},
    actualParamsList: [],
    revisedPrompts: [],
  })),
}))
vi.mock('./lib/falAiImageApi', () => ({
  getFalErrorMessage: vi.fn((err: unknown) => err instanceof Error ? err.message : String(err)),
  getFalQueuedImageResult: vi.fn(async () => ({
    images: [],
    actualParams: {},
    actualParamsList: [],
    revisedPrompts: [],
  })),
}))
vi.mock('./lib/transparentImage', () => ({
  GREEN_KEY_COLOR: '#00FF00',
  MAGENTA_KEY_COLOR: '#FF00FF',
  createTransparentOutputMeta: vi.fn((prompt: string) => ({
    transparentOutput: true,
    effectivePrompt: `transparent:${prompt}`,
  })),
  getTransparentRequestParams: vi.fn((params: typeof DEFAULT_PARAMS) => ({
    ...params,
    output_format: params.output_format === 'webp' ? 'webp' : 'png',
    output_compression: params.output_format === 'webp' ? params.output_compression : null,
    transparent_output: true,
  })),
  removeKeyedBackgroundFromDataUrl: vi.fn(async (dataUrl: string) => `transparent:${dataUrl}`),
}))
vi.mock('./lib/agentApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lib/agentApi')>()
  return {
    ...actual,
    callAgentConversationTitleApi: vi.fn(async () => '标题'),
    callAgentResponsesApi: vi.fn(() => new Promise(() => {})),
    callBatchImageSingle: vi.fn(async (opts: { batchItemId: string; prompt: string }) => ({
      batchItemId: opts.batchItemId,
      image: { dataUrl: 'data:image/png;base64,batch-output', revisedPrompt: opts.prompt },
      error: null,
    })),
  }
})
vi.mock('./lib/browserNotification', async (importOriginal) => ({
  ...await importOriginal<typeof import('./lib/browserNotification')>(),
  showBrowserNotification: vi.fn(() => true),
}))
import { showBrowserNotification } from './lib/browserNotification'
import { clearAgentConversations, clearImages, clearTasks, commitTaskDeletion, deleteImage as deleteDbImage, deleteTask as deleteDbTask, getAllAgentConversations, getAllImageIds, getAllTasks, getImage, getStoredImageThumbnail, putAgentConversation, putImage, putImageThumbnail, putTask as putDbTask } from './lib/db'
import { callImageApi } from './lib/api'
import { callAgentConversationTitleApi, callAgentResponsesApi, callBatchImageSingle } from './lib/agentApi'
import { getFalQueuedImageResult } from './lib/falAiImageApi'
import { removeKeyedBackgroundFromDataUrl } from './lib/transparentImage'
import { clearData, clearFailedTasks, deleteFavoriteCollection, editOutputs, exportData, getErrorToastMessage, getPersistedState, getTaskApiProfile, importData, initStore, openImageRegeneration, submitImageRegeneration, regenerateAgentAssistantMessage, removeMultipleTasks, removeTask, restoreExplicitPresetConfig, retryTask, reuseConfig, stopAgentResponse, stopBatchPrompts, submitAgentMessage, submitTask, taskMatchesFilterStatus, taskMatchesSearchQuery, useStore } from './store'
import { createGalleryGroup, deleteGalleryGroup, moveTasksToGalleryGroup, renameGalleryGroup } from './store'
import { refreshObservedGenerations } from './store'
import { hasObservedGenerations } from './lib/observedGenerations'
import { applyAgentConversationChanges, readObservedGenerations } from './lib/db'

const commitTaskDeletionImplementation = vi.mocked(commitTaskDeletion).getMockImplementation()!
const deleteDbImageImplementation = vi.mocked(deleteDbImage).getMockImplementation()!
const deleteDbTaskImplementation = vi.mocked(deleteDbTask).getMockImplementation()!
const callBatchImageSingleImplementation = vi.mocked(callBatchImageSingle).getMockImplementation()!

const imageA = { id: 'image-a', dataUrl: 'data:image/png;base64,a' }
const imageB = { id: 'image-b', dataUrl: 'data:image/png;base64,b' }
const invalidImageDataUrl = 'data:image/png;base64,bm90LWFuLWltYWdl'

describe('画廊分组与原数据保留', () => {
  beforeEach(async () => {
    await clearTasks()
    await clearImages()
    await clearAgentConversations()
    const original = task({ id: 'group-old', outputImages: [imageA.id, imageB.id], isFavorite: true, favoriteCollectionIds: ['keep-favorite'] })
    await putDbTask(original)
    await putImage({ ...imageA, source: 'generated', createdAt: 1 })
    await putImage({ ...imageB, source: 'generated', createdAt: 1 })
    useStore.setState({ galleryGroups: [], activeGalleryGroupId: null, galleryGroupDialog: null, tasks: [original], selectedTaskIds: [], agentConversations: [], showToast: vi.fn(), batchProgress: null })
    vi.mocked(putDbTask).mockClear()
    vi.mocked(deleteDbImage).mockClear()
  })

  it('创建、改名、单任务/批量移动与删除分组均不重写任务或原图', async () => {
    const original = useStore.getState().tasks
    const first = createGalleryGroup(' 产品 ')
    const second = createGalleryGroup('灵感')
    renameGalleryGroup(first, '作品')
    moveTasksToGalleryGroup(['group-old', 'missing', 'group-old'], first)
    expect(useStore.getState().galleryGroups[0].taskIds).toEqual(['group-old'])
    moveTasksToGalleryGroup(['group-old'], second)
    expect(useStore.getState().galleryGroups[0].taskIds).toEqual([])
    useStore.getState().setActiveGalleryGroupId(second)
    deleteGalleryGroup(second)
    expect(useStore.getState().activeGalleryGroupId).toBe('__ungrouped__')
    expect(useStore.getState().tasks).toBe(original)
    expect(await getAllTasks()).toEqual(original)
    expect(await getImage(imageA.id)).toMatchObject(imageA)
    expect(await getImage(imageB.id)).toMatchObject(imageB)
    expect(putDbTask).not.toHaveBeenCalled()
    expect(deleteDbImage).not.toHaveBeenCalled()
  })

  it('空名、重名、超长及失效目标拒绝保存；切组清空上组选择', () => {
    const id = createGalleryGroup('产品')
    for (const name of ['', '   ', '产品', 'a'.repeat(61)]) expect(() => createGalleryGroup(name)).toThrow()
    expect(() => moveTasksToGalleryGroup(['group-old'], 'missing')).toThrow('不存在')
    expect(() => renameGalleryGroup('missing', '新名称')).toThrow('不存在')
    expect(useStore.getState().galleryGroups).toHaveLength(1)
    useStore.setState({ selectedTaskIds: ['group-old'] })
    useStore.getState().setActiveGalleryGroupId(id)
    expect(useStore.getState().selectedTaskIds).toEqual([])
  })

  it('导入旧备份保留原分组；导入新备份解决分组冲突并保留原图片', async () => {
    const id = createGalleryGroup('本地作品')
    moveTasksToGalleryGroup(['group-old'], id)
    expect(await importData(importFile({ version: 3, exportedAt: '2026-11-16', tasks: [] }), { importTasks: true, importConfig: false })).toBe(true)
    expect(useStore.getState().galleryGroups[0].taskIds).toEqual(['group-old'])
    const imported = task({ id: 'group-imported', outputImages: [imageB.id] })
    expect(await importData(importFile({ version: 3, exportedAt: '2026-11-16', tasks: [imported], galleryGroups: [{ id, name: '外部作品', taskIds: ['group-old', imported.id] }] }), { importTasks: true, importConfig: false })).toBe(true)
    expect(useStore.getState().galleryGroups).toEqual([
      { id, name: '本地作品', taskIds: ['group-old'] },
      { id: expect.any(String), name: '外部作品', taskIds: [imported.id], importedFrom: { id, name: '外部作品' } },
    ])
    expect(useStore.getState().galleryGroups[1].id).not.toBe(id)
    expect(await getImage(imageA.id)).toMatchObject(imageA)
    expect(await getImage(imageB.id)).toMatchObject(imageB)
  })
})

describe('独立图片重生成', () => {
  beforeEach(async () => {
    await clearTasks()
    await clearImages()
    vi.mocked(callImageApi).mockReset()
    vi.mocked(callImageApi).mockResolvedValue({ images: ['data:image/png;base64,new'], actualParams: {}, actualParamsList: [], revisedPrompts: [] })
    const profile = createDefaultOpenAIProfile({ id: 'regeneration-profile', baseUrl: 'https://api.example.com/v1', apiKey: 'test-key', codexCli: false })
    useStore.setState({ settings: normalizeSettings({ ...DEFAULT_SETTINGS, profiles: [profile], activeProfileId: profile.id }), tasks: [task({ outputImages: [imageA.id, imageB.id], params: { ...DEFAULT_PARAMS, n: 2 }, apiProfileId: profile.id, apiModel: profile.model, apiConfigScope: 'gallery', apiMode: profile.apiMode })], prompt: '底部未发送草稿', inputImages: [imageB], batchProgress: null, imageRegeneration: null, showToast: vi.fn() })
    await putImage({ ...imageA, source: 'generated', createdAt: 1 })
    await putImage({ ...imageB, source: 'generated', createdAt: 1 })
  })

  it('对成功批次中的单张提交新版本，保留原图和输入草稿', async () => {
    const original = useStore.getState().tasks[0]
    openImageRegeneration([{ taskId: original.id, requestIndex: 1, imageId: imageB.id }])
    const draft = useStore.getState().imageRegeneration!
    const ids = await submitImageRegeneration({ ...draft, prompt: '把背景改为蓝色' })
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledTimes(1))
    expect(vi.mocked(callImageApi).mock.calls[0][0]).toMatchObject({ prompt: '把背景改为蓝色', params: { n: 1 }, inputImageDataUrls: [imageB.dataUrl] })
    expect(useStore.getState()).toMatchObject({ prompt: '底部未发送草稿', inputImages: [imageB] })
    expect(useStore.getState().tasks.find((t) => t.id === original.id)).toEqual(original)
    expect(useStore.getState().tasks.find((t) => t.id === ids[0])?.regeneration).toMatchObject({ taskId: original.id, requestIndex: 1, imageId: imageB.id, mode: 'edit' })
    await vi.waitFor(() => expect(useStore.getState().tasks.find((t) => t.id === ids[0])?.status).toBe('done'))
  })

  it('单图与批量使用同一简化操作规则，重生成为原提示词加可选要求', () => {
    const original = useStore.getState().tasks[0]
    const targets = [imageA, imageB].map((image, requestIndex) => ({ taskId: original.id, requestIndex, imageId: image.id }))
    openImageRegeneration(targets)
    expect(useStore.getState().imageRegeneration).toMatchObject({ mode: 'edit', promptMode: 'replace', prompt: '' })
    openImageRegeneration(targets, 'rerun')
    expect(useStore.getState().imageRegeneration).toMatchObject({ mode: 'rerun', promptMode: 'append', prompt: '' })
  })

  it('画板参考图与位置评论进入真实发送入口，但不进入底部输入', async () => {
    const original = useStore.getState().tasks[0]
    openImageRegeneration([{ taskId: original.id, requestIndex: 0, imageId: imageA.id }])
    await submitImageRegeneration({ ...useStore.getState().imageRegeneration!, prompt: '', annotation: { image: { id: 'annotated', dataUrl: 'data:image/png;base64,annotated' }, comments: [{ x: .7, y: .5, text: '改成圆形' }] } })
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledTimes(1))
    expect(vi.mocked(callImageApi).mock.calls[0][0].inputImageDataUrls).toEqual(['data:image/png;base64,annotated'])
    expect(vi.mocked(callImageApi).mock.calls[0][0].prompt).toContain('X=70%')
    expect(vi.mocked(callImageApi).mock.calls[0][0].prompt).toContain('改成圆形')
    expect(useStore.getState().inputImages).toEqual([imageB])
    await vi.waitFor(() => expect(useStore.getState().tasks[0].status).toBe('done'))
  })

  it('多张来源逐张传图，每张生成两张候选，参数覆盖生效', async () => {
    const original = useStore.getState().tasks[0]
    const targets = [imageA, imageB].map((image, requestIndex) => ({ taskId: original.id, requestIndex, imageId: image.id }))
    const ids = await submitImageRegeneration({ targets, mode: 'edit', promptMode: 'replace', prompt: '改为蓝色', count: 2, params: { ...DEFAULT_PARAMS, size: '1536x1024', quality: 'high', output_format: 'webp', output_compression: 80 } })
    expect(ids).toHaveLength(2)
    expect(callImageApi).toHaveBeenCalledTimes(2)
    const calls = vi.mocked(callImageApi).mock.calls.map(([request]) => request)
    expect(calls.map((request) => request.inputImageDataUrls)).toEqual([[imageA.dataUrl], [imageB.dataUrl]])
    for (const request of calls) expect(request.params).toMatchObject({ n: 2, size: '1536x1024', quality: 'high', output_format: 'webp', output_compression: 80 })
    expect(useStore.getState().tasks.find((item) => item.id === original.id)).toEqual(original)
  })

  it.each([0, -1, 1.5, 2224, NaN, Infinity, 6])('非法或整批超限数量 %s 在写库和发送前拦截', async (count) => {
    const original = useStore.getState().tasks[0]
    const targets = [imageA, imageB].map((image, requestIndex) => ({ taskId: original.id, requestIndex, imageId: image.id }))
    await expect(submitImageRegeneration({ targets, mode: 'edit', promptMode: 'replace', prompt: '修改', count })).rejects.toThrow(/数量|10 张/)
    expect(callImageApi).not.toHaveBeenCalled()
    expect(useStore.getState().tasks).toEqual([original])
  })

  it('批量即使绕过页面带入标注也拒绝发送', async () => {
    const original = useStore.getState().tasks[0]
    const targets = [imageA, imageB].map((image, requestIndex) => ({ taskId: original.id, requestIndex, imageId: image.id }))
    await expect(submitImageRegeneration({ targets, mode: 'edit', promptMode: 'replace', prompt: '修改', count: 1, annotation: { image: imageA, comments: [] } })).rejects.toThrow('画板标注')
    expect(callImageApi).not.toHaveBeenCalled()
  })

  it('保留 Agent 来源的配置归属，新版本不复制对话关系', async () => {
    const state = useStore.getState()
    const profile = { ...state.settings.profiles[0], id: 'agent-image', apiKey: 'agent-test-key' }
    const source = { ...state.tasks[0], sourceMode: 'agent' as const, apiConfigScope: 'agent' as const, apiProfileId: profile.id, agentConversationId: 'conversation-a' }
    useStore.setState({ settings: normalizeSettings({ ...state.settings, agentProfiles: [profile] }), tasks: [source] })
    openImageRegeneration([{ taskId: source.id, requestIndex: 0, imageId: imageA.id }], 'rerun')
    const ids = await submitImageRegeneration(useStore.getState().imageRegeneration!)
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledTimes(1))
    const result = useStore.getState().tasks.find((item) => item.id === ids[0])!
    expect(result.apiConfigScope).toBe('agent')
    expect(result.apiProfileId).toBe(profile.id)
    expect(result.agentConversationId).toBeUndefined()
    await vi.waitFor(() => expect(useStore.getState().tasks.find((item) => item.id === ids[0])?.status).toBe('done'))
  })

  it('任一源图或原配置丢失时，整批校验失败且不发请求', async () => {
    const original = useStore.getState().tasks[0]
    const targets = [{ taskId: original.id, requestIndex: 0, imageId: imageA.id }, { taskId: original.id, requestIndex: 1, imageId: 'missing' }]
    await expect(submitImageRegeneration({ targets, mode: 'edit', promptMode: 'replace', prompt: '修改', count: 1 })).rejects.toThrow('来源')
    expect(callImageApi).not.toHaveBeenCalled()
    expect(useStore.getState().tasks).toHaveLength(1)
  })

  it('持久化失败时不发送未保存任务，也不覆盖来源', async () => {
    const original = useStore.getState().tasks[0]
    openImageRegeneration([{ taskId: original.id, requestIndex: 0, imageId: imageA.id }])
    vi.mocked(putDbTask).mockRejectedValueOnce(new Error('本地空间不足'))
    await expect(submitImageRegeneration({ ...useStore.getState().imageRegeneration!, prompt: '修改' })).rejects.toThrow('本地空间不足')
    expect(callImageApi).not.toHaveBeenCalled()
    expect(useStore.getState().tasks).toEqual([original])
  })

  it('整批持久化失败时保留面板草稿并抛出错误，不误报提交成功', async () => {
    const original = useStore.getState().tasks[0]
    const targets = [imageA, imageB].map((image, requestIndex) => ({ taskId: original.id, requestIndex, imageId: image.id }))
    openImageRegeneration(targets)
    const draft = { ...useStore.getState().imageRegeneration!, promptMode: 'replace' as const, prompt: '修改' }
    vi.mocked(putDbTask).mockRejectedValueOnce(new Error('本地空间不足')).mockRejectedValueOnce(new Error('本地空间不足'))
    await expect(submitImageRegeneration(draft)).rejects.toThrow('本地空间不足')
    expect(callImageApi).not.toHaveBeenCalled()
    expect(useStore.getState().imageRegeneration).not.toBeNull()
    expect(useStore.getState().batchProgress).toBeNull()
  })

  it('停止剩余提交不重发已开始图片，重复点击被拒绝', async () => {
    const original = useStore.getState().tasks[0]
    const targets = [imageA, imageB].map((image, requestIndex) => ({ taskId: original.id, requestIndex, imageId: image.id }))
    useStore.setState({ settings: { ...useStore.getState().settings, batchPromptMode: 'queue' } })
    let finish!: (value: Awaited<ReturnType<typeof callImageApi>>) => void
    vi.mocked(callImageApi).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const draft = { targets, mode: 'edit' as const, promptMode: 'replace' as const, prompt: '修改', count: 1 }
    const pending = submitImageRegeneration(draft)
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledTimes(1))
    await expect(submitImageRegeneration(draft)).rejects.toThrow('重复提交')
    stopBatchPrompts()
    expect(await pending).toHaveLength(1)
    expect(useStore.getState().batchProgress).toBeNull()
    finish({ images: ['data:image/png;base64,stopped-output'], actualParams: {}, actualParamsList: [], revisedPrompts: [] })
    await vi.waitFor(() => expect(useStore.getState().tasks[0].status).toBe('done'))
    expect(callImageApi).toHaveBeenCalledTimes(1)
  })

  it('原配置已删除时拒绝提交，显式选择新配置后才发送', async () => {
    const original = { ...useStore.getState().tasks[0], apiProfileId: 'deleted-profile' }
    useStore.setState({ tasks: [original] })
    openImageRegeneration([{ taskId: original.id, requestIndex: 0, imageId: imageA.id }])
    const draft = { ...useStore.getState().imageRegeneration!, prompt: '修改' }
    await expect(submitImageRegeneration(draft)).rejects.toThrow('配置或模型')
    expect(callImageApi).not.toHaveBeenCalled()
    const profile = useStore.getState().settings.profiles[0]
    const ids = await submitImageRegeneration({ ...draft, profile: { id: profile.id, scope: 'gallery', model: profile.model } })
    await vi.waitFor(() => expect(useStore.getState().tasks.find((item) => item.id === ids[0])?.status).toBe('done'))
    expect(callImageApi).toHaveBeenCalledTimes(1)
  })

  it('逐图检查继承的不可用输出参数，不静默清洗后计费', async () => {
    const first = useStore.getState().tasks[0]
    const second = { ...first, id: 'invalid-output-source', params: { ...first.params, output_compression: 80 } }
    useStore.setState({ tasks: [first, second] })
    const targets = [first, second].map((task) => ({ taskId: task.id, requestIndex: 0, imageId: imageA.id }))
    await expect(submitImageRegeneration({ targets, mode: 'edit', promptMode: 'replace', prompt: '修改', count: 1 })).rejects.toThrow('压缩率')
    expect(callImageApi).not.toHaveBeenCalled()
    expect(useStore.getState().tasks).toHaveLength(2)
  })
})

describe('error toast messages', () => {
  it('drops long error detail after the failure title', () => {
    expect(getErrorToastMessage('Agent 请求失败：接口拒绝了很长的提示词内容')).toBe('Agent 请求失败')
  })

  it('uses a generic message for long raw errors without a title', () => {
    expect(getErrorToastMessage(`invalid request ${'x'.repeat(90)}`)).toBe('操作失败，请查看详情')
  })
})

function agentConversation(overrides: Partial<AgentConversation> = {}): AgentConversation {
  return {
    id: 'conversation-a',
    title: '新对话',
    activeRoundId: null,
    createdAt: 1,
    updatedAt: 1,
    rounds: [],
    messages: [],
    ...overrides,
  }
}

function task(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 'task-a',
    prompt: 'prompt',
    params: { ...DEFAULT_PARAMS },
    inputImageIds: [],
    maskTargetImageId: null,
    maskImageId: null,
    outputImages: [],
    status: 'done',
    error: null,
    createdAt: 1,
    finishedAt: 2,
    elapsed: 1,
    ...overrides,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function importFile(data: ExportData, files: Record<string, Uint8Array> = {}): File {
  const zipped = zipSync({ ...files, 'manifest.json': strToU8(JSON.stringify(data)) })
  const buffer = zipped.buffer.slice(zipped.byteOffset, zipped.byteOffset + zipped.byteLength)
  return { name: 'backup.zip', size: zipped.byteLength, arrayBuffer: async () => buffer.slice(0) } as File
}

describe('data operation locking', () => {
  it('detects running and recoverable work before import or export', () => {
    expect(hasActiveDataOperations([task({ status: 'running' })], [])).toBe(true)
    expect(hasActiveDataOperations([task({ falRecoverable: true })], [])).toBe(true)
    expect(hasActiveDataOperations([], [agentConversation({
      rounds: [{
        id: 'round-a',
        index: 1,
        userMessageId: 'message-a',
        prompt: 'prompt',
        inputImageIds: [],
        outputTaskIds: [],
        status: 'running',
        error: null,
        createdAt: 1,
        finishedAt: null,
      }],
    })])).toBe(true)
    expect(hasActiveDataOperations([task()], [])).toBe(false)
  })

  it('closing the client only warns about work that cannot resume after restart', async () => {
    expect(hasInterruptibleOperations([task({ status: 'running' })], [], null)).toBe(true)
    expect(hasInterruptibleOperations([task({ status: 'running', apiProvider: 'fal', falRequestId: 'req', falEndpoint: 'fal-ai/x' })], [], null)).toBe(false)
    expect(hasInterruptibleOperations([task({ status: 'running', apiProvider: 'fal', falRequestId: 'req' })], [], null)).toBe(true)
    expect(hasInterruptibleOperations([task({ status: 'running', customTaskId: 'job' })], [], null)).toBe(false)
    expect(hasInterruptibleOperations([task({ falRecoverable: true, apiProvider: 'fal', falRequestId: 'req', falEndpoint: 'fal-ai/x' })], [], null)).toBe(false)
    expect(hasInterruptibleOperations([task()], [agentConversation({
      rounds: [{
        id: 'round-a',
        index: 1,
        userMessageId: 'message-a',
        prompt: 'prompt',
        inputImageIds: [],
        outputTaskIds: [],
        status: 'running',
        error: null,
        createdAt: 1,
        finishedAt: null,
      }],
    })], null)).toBe(true)

    let release = () => {}
    const transfer = trackDataTransfer(() => new Promise<void>((resolve) => { release = resolve }))
    expect(hasInterruptibleOperations([], [], null)).toBe(true)
    release()
    await transfer
    expect(hasInterruptibleOperations([], [], null)).toBe(false)

    // 批量中尚未开始的提示词只在内存中，即使已开始的任务都可恢复也要提示
    const recoverable = [task({ status: 'running', customTaskId: 'job' })]
    expect(hasInterruptibleOperations(recoverable, [], { total: 3, started: 1, finished: 0 })).toBe(true)
    expect(hasInterruptibleOperations(recoverable, [], { total: 3, started: 3, finished: 2 })).toBe(false)
    expect(hasInterruptibleOperations(recoverable, [], null)).toBe(false)
  })
})

describe('favorite collection deletion', () => {
  const collectionA = { id: 'collection-a', name: '收藏夹 A', createdAt: 1, updatedAt: 1 }
  const collectionB = { id: 'collection-b', name: '收藏夹 B', createdAt: 1, updatedAt: 1 }

  beforeEach(async () => {
    await clearTasks()
    await clearImages()
    useStore.setState({
      tasks: [],
      favoriteCollections: [collectionA, collectionB],
      defaultFavoriteCollectionId: collectionA.id,
      activeFavoriteCollectionId: collectionA.id,
      selectedFavoriteCollectionIds: [collectionA.id],
      selectedTaskIds: [],
      inputImages: [],
      galleryInputDraft: null,
      agentConversations: [],
      showToast: vi.fn(),
    })
  })

  it('keeps tasks that are still referenced by another collection when deleting collection tasks', async () => {
    const sharedTask = task({
      id: 'shared-task',
      isFavorite: true,
      favoriteCollectionIds: [collectionA.id, collectionB.id],
    })
    const collectionOnlyTask = task({
      id: 'collection-only-task',
      isFavorite: true,
      favoriteCollectionIds: [collectionA.id],
    })
    useStore.setState({ tasks: [sharedTask, collectionOnlyTask] })
    await putDbTask(sharedTask)
    await putDbTask(collectionOnlyTask)

    await deleteFavoriteCollection(collectionA.id, true)

    const state = useStore.getState()
    expect(state.favoriteCollections.map((collection) => collection.id)).toEqual([collectionB.id])
    expect(state.activeFavoriteCollectionId).toBeNull()
    expect(state.selectedFavoriteCollectionIds).toEqual([])
    expect(state.tasks).toHaveLength(1)
    expect(state.tasks[0]).toMatchObject({
      id: sharedTask.id,
      isFavorite: true,
      favoriteCollectionIds: [collectionB.id],
    })
    expect((await getAllTasks()).map((item) => item.id)).toEqual([sharedTask.id])
  })
})

describe('task retry', () => {
  /** 新任务均记录创建时的配置；无归属旧记录在独立用例检查拒绝重试。 */
  function boundTask(overrides: Partial<TaskRecord>) {
    const profile = normalizeSettings(useStore.getState().settings).profiles[0]
    return task({ apiProfileId: profile.id, apiConfigScope: 'gallery', apiModel: profile.model, ...overrides })
  }
  beforeEach(async () => {
    await clearTasks()
    await clearImages()
    vi.mocked(callImageApi).mockReset()
    useStore.setState({
      settings: { ...DEFAULT_SETTINGS, baseUrl: 'https://api.example.com/v1', apiKey: 'test-key', retryMode: 'overwriteFailed' },
      tasks: [],
      showToast: vi.fn(),
      detailTaskId: null,
    })
  })

  it('retries a failed task in place regardless of the legacy default setting', async () => {
    const failed = boundTask({ status: 'error', error: '上次失败' })
    useStore.setState({ settings: { ...useStore.getState().settings, retryMode: DEFAULT_SETTINGS.retryMode }, tasks: [failed] })
    const request = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    vi.mocked(callImageApi).mockImplementationOnce(() => request.promise)

    await retryTask(failed)
    expect(useStore.getState().tasks).toHaveLength(1)
    expect(useStore.getState().tasks[0]).toMatchObject({ id: failed.id, status: 'running', createdAt: failed.createdAt })
    request.resolve({ images: [], actualParams: {}, actualParamsList: [], revisedPrompts: [] })
    await vi.waitFor(() => expect(useStore.getState().tasks[0].status).toBe('done'))
  })

  it.each([1, undefined])('旧中断任务补图前确认可能计费，保留已有图片（位置 %s）', async (index) => {
    const source = boundTask({ status: 'error', error: '请求中断', params: { ...DEFAULT_PARAMS, n: 2 }, outputImages: ['saved'] })
    const setConfirmDialog = vi.fn()
    useStore.setState({ tasks: [source], setConfirmDialog })
    vi.mocked(callImageApi).mockResolvedValueOnce({ images: ['data:image/png;base64,1024x1024'] })
    await retryTask(source, index)
    expect(setConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('计费') }))
    expect(callImageApi).not.toHaveBeenCalled()
    expect(useStore.getState().tasks[0]).toBe(source)
    setConfirmDialog.mock.calls[0][0].action()
    await vi.waitFor(() => expect(useStore.getState().tasks[0].status).toBe('done'))
    expect(callImageApi).toHaveBeenCalledOnce()
    expect(vi.mocked(callImageApi).mock.calls[0][0].params.n).toBe(1)
    expect(useStore.getState().tasks[0].outputImages).toEqual(['saved', expect.any(String)])
  })

  it.each(['queued', 'failed'] as const)('旧中断任务中明确为 %s 的位置可直接补图', async (state) => {
    const source = boundTask({ status: 'error', error: '请求中断', params: { ...DEFAULT_PARAMS, n: 2 }, outputImages: [],
      imageRequests: [{ state, queuedAt: 1 }] })
    const setConfirmDialog = vi.fn()
    useStore.setState({ tasks: [source], setConfirmDialog })
    vi.mocked(callImageApi).mockResolvedValueOnce({ images: ['data:image/png;base64,1024x1024'] })
    await retryTask(source, 0)
    await vi.waitFor(() => expect(useStore.getState().tasks[0].status).toBe('done'))
    expect(setConfirmDialog).not.toHaveBeenCalled()
    expect(callImageApi).toHaveBeenCalledOnce()
    expect(useStore.getState().tasks[0].imageRequests?.[1].state).toBe('unknown')
  })

  it.each(['首次提交', '原位重试', '另建重试'])('画廊写盘失败可再次提交并保留原数据（%s）', async (mode) => {
    const source = boundTask({ status: mode === '原位重试' ? 'error' : 'done', outputImages: ['saved'],
      error: mode === '原位重试' ? '上次失败' : null, isFavorite: true })
    await putDbTask(source)
    useStore.setState({ appMode: 'gallery', tasks: [source], prompt: '待提交', inputImages: [], maskDraft: null,
      settings: { ...useStore.getState().settings, clearInputAfterSubmit: true }, params: DEFAULT_PARAMS, batchProgress: null })
    vi.mocked(putDbTask).mockRejectedValueOnce(new Error('QuotaExceededError'))
    const submit = () => mode === '首次提交' ? submitTask() : retryTask(source)
    await submit()
    expect(useStore.getState().tasks).toEqual([source])
    expect(await getAllTasks()).toEqual([source])
    expect(useStore.getState().prompt).toBe('待提交')
    expect(useStore.getState().showToast).toHaveBeenCalledWith(expect.stringContaining('保存任务失败'), 'error')
    expect(callImageApi).not.toHaveBeenCalled()
    vi.mocked(callImageApi).mockResolvedValueOnce({ images: ['data:image/png;base64,1024x1024'] })
    await submit()
    await vi.waitFor(() => expect(useStore.getState().tasks[0].status).toBe('done'))
    expect(callImageApi).toHaveBeenCalledOnce()
  })

  it.each(['未编辑', '草稿已改', '只改参数', '切换到 Agent'])('画廊仅清理本次提交的未编辑草稿（%s）', async (change) => {
    const write = deferred<string>()
    const writing = deferred<void>()
    vi.mocked(putDbTask).mockImplementationOnce(() => { writing.resolve(); return write.promise })
    useStore.setState({ appMode: 'gallery', params: DEFAULT_PARAMS, prompt: '原提示词', inputImages: [], maskDraft: null,
      maskEditorImageId: null, batchProgress: null, reusedTaskApiProfileId: null, reusedTaskApiProfileMissing: false,
      settings: { ...useStore.getState().settings, clearInputAfterSubmit: true } })
    vi.mocked(callImageApi).mockResolvedValueOnce({ images: ['data:image/png;base64,1024x1024'] })
    const submission = submitTask()
    await writing.promise
    if (change === '切换到 Agent') useStore.getState().setAppMode('agent')
    if (change === '只改参数') useStore.getState().setParams({ n: 3 })
    else if (change !== '未编辑') {
      useStore.getState().setPrompt('下一条提示词')
      useStore.getState().setInputImages([imageB])
      useStore.getState().setMaskDraft({ targetImageId: imageB.id, maskDataUrl: 'data:image/png;base64,mask', updatedAt: 2 })
      useStore.getState().setMaskEditorImageId(imageB.id)
      useStore.getState().setReusedTaskApiProfile('next-profile')
    }
    write.resolve('saved')
    await submission
    await vi.waitFor(() => expect(useStore.getState().tasks[0].status).toBe('done'))
    expect(vi.mocked(callImageApi).mock.calls[0][0].prompt).toBe('原提示词')
    if (change === '只改参数') expect(useStore.getState()).toMatchObject({ prompt: '原提示词', params: { n: 3 } })
    else expect(useStore.getState()).toMatchObject(change === '未编辑'
      ? { prompt: '', inputImages: [], maskDraft: null, reusedTaskApiProfileId: null }
      : { prompt: '下一条提示词', inputImages: [imageB], maskDraft: { targetImageId: imageB.id },
        maskEditorImageId: imageB.id, reusedTaskApiProfileId: 'next-profile' })
    useStore.getState().setReusedTaskApiProfile(null)
    useStore.setState({ appMode: 'gallery', maskDraft: null, inputImages: [], maskEditorImageId: null })
  })

  it('画廊写盘失败时保留同时收藏的原任务，刷新后仍可重试', async () => {
    const { updateTaskInStore } = await import('./store')
    const source = boundTask({ status: 'error', error: '原任务失败', outputImages: ['saved'] })
    await putDbTask(source)
    useStore.setState({ tasks: [source] })
    const write = deferred<string>()
    vi.mocked(putDbTask).mockImplementationOnce(() => write.promise)
    const retry = retryTask(source)
    await updateTaskInStore(source.id, { isFavorite: true })
    write.reject(new Error('QuotaExceededError'))
    await retry
    expect(callImageApi).not.toHaveBeenCalled()
    expect(useStore.getState().tasks[0]).toMatchObject({ status: 'error', isFavorite: true, outputImages: ['saved'] })
    expect(await getAllTasks()).toEqual(useStore.getState().tasks)
  })

  it('画廊批量写盘全部失败时保留草稿，批次退出后可以再次提交', async () => {
    const prompt = '第一个任务\n\n\n第二个任务'
    useStore.setState({ appMode: 'gallery', prompt, inputImages: [], maskDraft: null, params: DEFAULT_PARAMS, batchProgress: null,
      settings: { ...useStore.getState().settings, showBatchPrompt: true, batchPromptEnabled: true, batchPromptMode: 'queue', clearInputAfterSubmit: true } })
    vi.mocked(putDbTask).mockRejectedValueOnce(new Error('QuotaExceededError')).mockRejectedValueOnce(new Error('QuotaExceededError'))
    await submitTask()
    expect(useStore.getState()).toMatchObject({ tasks: [], batchProgress: null, prompt })
    expect(callImageApi).not.toHaveBeenCalled()
    vi.mocked(callImageApi).mockResolvedValue({ images: ['data:image/png;base64,1024x1024'] })
    await submitTask()
    expect(useStore.getState().tasks.map((item) => item.status)).toEqual(['done', 'done'])
    expect(useStore.getState().prompt).toBe('')
    expect(callImageApi).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['sourceMode', { sourceMode: 'agent' as const, agentConversationId: 'conversation-1', agentRoundId: 'round-1' }],
    ['legacy conversation id', { agentConversationId: 'conversation-1' }],
  ])('always creates a gallery task when retrying an Agent task (%s)', async (_label, agentFields) => {
    const failed = boundTask({ status: 'error', error: '上次失败', ...agentFields })
    useStore.setState({ settings: { ...useStore.getState().settings, retryMode: 'overwriteAll' }, tasks: [failed] })
    const request = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    vi.mocked(callImageApi).mockImplementationOnce(() => request.promise)

    await retryTask(failed)
    expect(useStore.getState().tasks).toHaveLength(2)
    expect(useStore.getState().tasks[0].sourceMode).toBeUndefined()
    expect(useStore.getState().tasks[0].agentConversationId).toBeUndefined()
    expect(useStore.getState().tasks[1]).toEqual(failed)
    request.resolve({ images: [], actualParams: {}, actualParamsList: [], revisedPrompts: [] })
    await vi.waitFor(() => expect(useStore.getState().tasks[0].status).toBe('done'))
  })

  it('creates a new group for a successful task even with the legacy overwrite setting', async () => {
    const original = boundTask({ outputImages: ['old-output'], isFavorite: true })
    await putImage({ id: 'old-output', dataUrl: 'data:image/png;base64,old', source: 'generated', createdAt: 1 })
    useStore.setState({ settings: { ...useStore.getState().settings, alwaysShowRetryButton: true, retryMode: 'overwriteAll' }, tasks: [original] })
    const request = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    vi.mocked(callImageApi).mockImplementationOnce(() => request.promise)

    await retryTask(original)
    expect(useStore.getState().tasks).toHaveLength(2)
    expect(useStore.getState().tasks[0].id).not.toBe(original.id)
    expect(useStore.getState().tasks[1]).toEqual(original)
    expect(await getImage('old-output')).toBeDefined()
    request.resolve({ images: ['data:image/png;base64,new'], actualParams: {}, actualParamsList: [], revisedPrompts: [] })
    await vi.waitFor(() => expect(useStore.getState().tasks[0].status).toBe('done'))
    expect(useStore.getState().tasks[0].outputImages).toHaveLength(1)
    expect(useStore.getState().tasks[0].outputImages[0]).not.toBe('old-output')
  })

  it('retries a failed task in place without losing its metadata', async () => {
    const failed = boundTask({
      status: 'error',
      error: '上次失败',
      outputErrors: [{ requestIndex: 0, error: '上次失败' }],
      rawResponsePayload: '旧响应',
      falRequestId: '旧请求',
      falEndpoint: '旧 endpoint',
      favoriteCollectionIds: ['collection-1'],
      isFavorite: true,
    })
    await putDbTask(failed)
    useStore.setState({ tasks: [failed] })
    const request = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    vi.mocked(callImageApi).mockImplementationOnce(() => request.promise)

    await retryTask(failed)
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledOnce())
    expect(useStore.getState().tasks).toHaveLength(1)
    expect(useStore.getState().tasks[0]).toMatchObject({ id: failed.id, status: 'running', error: null, createdAt: failed.createdAt, favoriteCollectionIds: ['collection-1'], isFavorite: true })
    expect(useStore.getState().tasks[0].startedAt).toBeGreaterThan(failed.createdAt)
    expect(useStore.getState().tasks[0].rawResponsePayload).toBeUndefined()
    expect(useStore.getState().tasks[0].falRequestId).toBeUndefined()
    await retryTask(failed)
    expect(callImageApi).toHaveBeenCalledOnce()

    request.resolve({ images: ['data:image/png;base64,retried'], actualParams: {}, actualParamsList: [], revisedPrompts: [] })
    await vi.waitFor(() => expect(useStore.getState().tasks[0].status).toBe('done'))
    expect(useStore.getState().tasks).toHaveLength(1)
    expect(useStore.getState().tasks[0].outputImages).toHaveLength(1)
    await vi.waitFor(async () => expect((await getAllTasks()).map((item) => item.id)).toEqual([failed.id]))
  })

  it('ignores a late response from the failed attempt after an in-place retry', async () => {
    const oldRequest = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    const newRequest = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    vi.mocked(callImageApi).mockImplementationOnce(() => oldRequest.promise).mockImplementationOnce(() => newRequest.promise)
    // 第一轮仍在网络层执行，但界面已经判定超时。
    useStore.setState({ prompt: 'prompt', inputImages: [], params: { ...DEFAULT_PARAMS } })
    await submitTask()
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledOnce())
    const original = useStore.getState().tasks[0]
    useStore.setState({ tasks: useStore.getState().tasks.map((item) => item.id === original.id ? { ...item, status: 'error', error: '超时' } : item) })
    await retryTask(original)
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledTimes(2))
    oldRequest.resolve({ images: [], actualParams: {}, actualParamsList: [], revisedPrompts: [] })
    await vi.waitFor(() => expect(useStore.getState().tasks.find((item) => item.id === original.id)?.status).toBe('running'))
    newRequest.resolve({ images: ['data:image/png;base64,new'], actualParams: {}, actualParamsList: [], revisedPrompts: [] })
    await vi.waitFor(() => expect(useStore.getState().tasks.find((item) => item.id === original.id)?.status).toBe('done'))
    expect(useStore.getState().tasks.find((item) => item.id === original.id)?.outputImages).toHaveLength(1)
  })

  it('ignores a late failure and late stream previews from the replaced attempt', async () => {
    let emitOldPartial: () => void = () => {}
    const oldRequest = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    const newRequest = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    vi.mocked(callImageApi)
      .mockImplementationOnce((opts) => {
        emitOldPartial = () => opts.onPartialImage?.({ image: 'data:image/png;base64,old-partial', requestIndex: 0 })
        return oldRequest.promise
      })
      .mockImplementationOnce(() => newRequest.promise)
    useStore.setState({ appMode: 'gallery', prompt: 'prompt', inputImages: [], params: { ...DEFAULT_PARAMS } })
    await submitTask()
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledOnce())
    const original = useStore.getState().tasks[0]
    useStore.setState({ tasks: useStore.getState().tasks.map((item) => item.id === original.id ? { ...item, status: 'error', error: '超时' } : item) })
    await retryTask(original)
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledTimes(2))

    emitOldPartial()
    expect(useStore.getState().streamPreviews[original.id]).toBeUndefined()
    oldRequest.reject(new Error('旧请求失败'))
    await oldRequest.promise.catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(useStore.getState().tasks[0]).toMatchObject({ id: original.id, status: 'running', error: null })
    expect(useStore.getState().tasks[0].streamPartialImageIds).toBeUndefined()
    expect(await getAllImageIds()).toEqual([])

    newRequest.resolve({ images: [], actualParams: {}, actualParamsList: [], revisedPrompts: [] })
    await vi.waitFor(() => expect(useStore.getState().tasks[0].status).toBe('done'))
  })

  it('does not show the Codex CLI prompt for a replaced attempt', async () => {
    const postProcess = deferred<string>()
    const newRequest = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    const setConfirmDialog = vi.fn()
    vi.mocked(callImageApi)
      .mockResolvedValueOnce({ images: ['data:image/png;base64,old'], actualParams: {}, actualParamsList: [], revisedPrompts: ['完全不同的提示词'] })
      .mockImplementationOnce(() => newRequest.promise)
    vi.mocked(removeKeyedBackgroundFromDataUrl).mockImplementationOnce(() => postProcess.promise)
    useStore.setState({
      settings: normalizeSettings({
        ...useStore.getState().settings,
        profiles: useStore.getState().settings.profiles.map((profile) => ({ ...profile, apiKey: 'test-key', baseUrl: 'https://api.example.com/v1', apiMode: 'responses', codexCli: false, transparentBackgroundMethod: 'local' })),
        agentProfiles: useStore.getState().settings.agentProfiles.map((profile) => ({ ...profile, apiMode: 'responses', codexCli: false, transparentBackgroundMethod: 'local' })),
      }),
      appMode: 'gallery',
      prompt: 'prompt',
      inputImages: [],
      params: { ...DEFAULT_PARAMS, output_format: 'png', transparent_output: true },
      dismissedCodexCliPrompts: [],
      setConfirmDialog,
    })
    await submitTask()
    // 旧请求已通过成功前检查，正在做透明背景后处理时被判定失败并重试
    await vi.waitFor(() => expect(removeKeyedBackgroundFromDataUrl).toHaveBeenCalledOnce())
    const original = useStore.getState().tasks[0]
    useStore.setState({ tasks: useStore.getState().tasks.map((item) => item.id === original.id ? { ...item, status: 'error', error: '超时' } : item) })
    await retryTask(original)
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledTimes(2))

    postProcess.resolve('data:image/png;base64,old-transparent')
    await vi.waitFor(async () => expect(await getAllImageIds()).toEqual([]))
    expect(setConfirmDialog).not.toHaveBeenCalled()
    expect(useStore.getState().tasks[0]).toMatchObject({ id: original.id, status: 'running' })

    newRequest.resolve({ images: [], actualParams: {}, actualParamsList: [], revisedPrompts: [] })
    await vi.waitFor(() => expect(useStore.getState().tasks[0].status).toBe('done'))
  })

  it.each([undefined, 2])('partial retry only requests selected failed positions (%s) and preserves the original group', async (index) => {
    const original = boundTask({ params: { ...DEFAULT_PARAMS, n: 3 }, outputImages: ['old-output'],
      outputErrors: [{ requestIndex: 0, error: 'busy' }, { requestIndex: 2, error: 'busy' }],
      actualParamsByImage: { 'old-output': { quality: 'medium', size: '1024x1024' } },
      rawImageUrls: ['https://image.example/old'], favoriteCollectionIds: ['favorites'], isFavorite: true })
    const other = boundTask({ id: 'other' })
    await putImage({ id: 'old-output', dataUrl: 'data:image/png;base64,old', source: 'generated', createdAt: 1 })
    useStore.setState({ tasks: [other, original] })
    const request = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    vi.mocked(callImageApi).mockImplementationOnce(() => request.promise)
    await retryTask(original, index)
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledOnce())
    expect(vi.mocked(callImageApi).mock.calls[0][0].params.n).toBe(index === undefined ? 2 : 1)
    expect(useStore.getState().tasks[1]).toMatchObject({ id: original.id, status: 'running', outputImages: ['old-output'], params: { n: 3 } })
    await retryTask(original, index)
    expect(callImageApi).toHaveBeenCalledOnce()
    request.resolve({ images: ['data:image/png;base64,new'], actualParams: { quality: 'low' }, actualParamsList: [{ quality: 'low' }],
      failedRequests: index === undefined ? [{ requestIndex: 0, error: 'still busy' }] : undefined })
    await vi.waitFor(() => expect(useStore.getState().tasks[1].status).toBe('done'))
    const result = useStore.getState().tasks[1]
    expect(useStore.getState().tasks).toHaveLength(2)
    expect(result).toMatchObject({ id: original.id, createdAt: original.createdAt, isFavorite: true, favoriteCollectionIds: ['favorites'], params: { n: 3 }, actualParams: { n: 2 } })
    expect(result.outputImages[0]).toBe('old-output')
    expect(result.outputImages).toHaveLength(2)
    expect(result.outputErrors).toEqual([{ requestIndex: 0, error: index === undefined ? 'still busy' : 'busy' }])
    expect(result.actualParamsByImage?.['old-output']).toEqual(original.actualParamsByImage?.['old-output'])
    expect(result.actualParamsByImage?.[result.outputImages[1]].quality).toBe('low')
    expect(result.rawImageUrls?.[0]).toBe('https://image.example/old')
    expect(await getImage('old-output')).toBeDefined()
    expect(useStore.getState().showToast).toHaveBeenCalledWith('生成完成：成功 2 张，失败 1 张', 'error')
  })

  it.each([
    ['native', true], ['composition', false], ['default', false],
  ] as const)('rejects partial retry changing %s mode before mutating saved results', async (imageParameterMode, codexCli) => {
    const profile = createDefaultOpenAIProfile({ id: 'retry-profile', apiKey: 'test-key', codexCli })
    const original = task({ apiProfileId: profile.id, apiProvider: 'openai', apiModel: profile.model, imageParameterMode,
      params: { ...DEFAULT_PARAMS, n: 2, output_format: 'webp' }, outputImages: ['old-output'],
      outputErrors: [{ requestIndex: 1, error: 'busy' }], actualParamsByImage: { 'old-output': { output_format: 'png' } } })
    useStore.setState({ settings: normalizeSettings({ ...DEFAULT_SETTINGS, profiles: [profile], activeProfileId: profile.id }), tasks: [original] })
    await putDbTask(original)
    await retryTask(original, 1)
    expect(useStore.getState().tasks[0]).toEqual(original)
    expect((await getAllTasks())[0]).toEqual(original)
    expect(callImageApi).not.toHaveBeenCalled()
    expect(useStore.getState().showToast).toHaveBeenCalledWith(expect.stringContaining('恢复原配置'), 'error')
  })

  it('rejects partial retry when normalization would overwrite a saved parameter', async () => {
    const profile = createDefaultOpenAIProfile({ id: 'retry-profile', apiKey: 'test-key', codexCli: false })
    const original = task({ apiProfileId: profile.id, apiProvider: 'openai', apiModel: profile.model, imageParameterMode: 'native',
      params: { ...DEFAULT_PARAMS, n: 2, complexity: 'high' }, outputImages: ['old-output'], outputErrors: [{ requestIndex: 1, error: 'busy' }] })
    useStore.setState({ settings: normalizeSettings({ ...DEFAULT_SETTINGS, profiles: [profile], activeProfileId: profile.id }), tasks: [original] })
    await retryTask(original, 1)
    expect(useStore.getState().tasks[0]).toEqual(original)
    expect(callImageApi).not.toHaveBeenCalled()
    expect(useStore.getState().showToast).toHaveBeenCalledWith(expect.stringContaining('恢复原配置'), 'error')
  })

  it.each(['native', undefined] as const)('retains original parameter verification through successful partial retry (%s)', async (imageParameterMode) => {
    const profile = createDefaultOpenAIProfile({ id: 'retry-profile', apiKey: 'test-key', codexCli: false })
    const original = task({ apiProfileId: profile.id, apiProvider: 'openai', apiModel: profile.model, imageParameterMode,
      params: { ...DEFAULT_PARAMS, n: 2, output_format: 'webp' }, outputImages: ['old-output'], outputErrors: [{ requestIndex: 1, error: 'busy' }],
      actualParamsByImage: { 'old-output': { output_format: 'png' } } })
    useStore.setState({ settings: normalizeSettings({ ...DEFAULT_SETTINGS, profiles: [profile], activeProfileId: profile.id }), tasks: [original] })
    vi.mocked(callImageApi).mockResolvedValueOnce({ images: ['data:image/png;base64,new'], actualParams: { output_format: 'png' } })
    await retryTask(original, 1)
    await vi.waitFor(() => expect(useStore.getState().tasks[0].status).toBe('done'))
    const result = useStore.getState().tasks[0]
    expect(result.params).toEqual(original.params)
    expect(result.imageParameterMode).toBe(imageParameterMode)
    expect(result.outputImages[0]).toBe('old-output')
    const { getImageParameterCheck, getTaskImageActualParams } = await import('./lib/paramDisplay')
    expect(getImageParameterCheck(result, getTaskImageActualParams(result, 'old-output')).mismatches.map((item) => item.key)).toEqual(['output_format'])
  })

  it.each([
    [{}, 200], [{ resolution: '2k' }, 200], [{ aspect_ratio: '16:9' }, 200],
    [{ aspect_ratio: 'auto' }, 200], [{ resolution: '2k', aspect_ratio: '16:9' }, 200], [{}, 500],
  ] as const)('fills missing Grok defaults only in requests, preserving legacy results (%j, HTTP %s)', async (geometry, status) => {
    const profile = { id: 'legacy-grok', name: 'Grok', provider: 'grok', baseUrl: 'https://example.invalid/v1', apiKey: 'test-key', model: 'grok-imagine-image' }
    const original = task({ apiProfileId: profile.id, apiProvider: 'grok', apiModel: profile.model,
      params: { ...DEFAULT_PARAMS, ...geometry, n: 3 }, outputImages: ['old-output'],
      outputErrors: [{ requestIndex: 1, error: 'busy' }, { requestIndex: 2, error: 'busy' }],
      actualParamsByImage: { 'old-output': { size: '1920x1080', output_format: 'png' } } })
    useStore.setState({ settings: normalizeSettings({ ...DEFAULT_SETTINGS, profiles: [profile], activeProfileId: profile.id }), tasks: [original], setConfirmDialog: vi.fn() })
    const { callImageApi: realCallImageApi } = await vi.importActual<typeof import('./lib/api')>('./lib/api')
    vi.mocked(callImageApi).mockImplementation(realCallImageApi)
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify(status === 200
      ? { data: [{ b64_json: 'iVBORw0KGgoAAAANSUhEUg==' }] } : { error: { message: 'busy' } }), { status }))
    try {
      await retryTask(original, 1)
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
      await vi.waitFor(() => expect(useStore.getState().tasks[0].status).toBe('done'))
      const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
      expect(body).toMatchObject({ n: 1, resolution: 'resolution' in geometry ? geometry.resolution : '1k' })
      if ('aspect_ratio' in geometry && geometry.aspect_ratio === 'auto') expect(body).not.toHaveProperty('aspect_ratio')
      else expect(body.aspect_ratio).toBe('aspect_ratio' in geometry ? geometry.aspect_ratio : '1:1')
      expect(useStore.getState().tasks[0].params).toEqual(original.params)
      if (status === 500) {
        expect(useStore.getState().tasks[0].outputImages).toEqual(['old-output'])
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ b64_json: 'iVBORw0KGgoAAAANSUhEUg==' }] })))
        await retryTask(useStore.getState().tasks[0], 1)
        // HTTP 500 的结果仍可能已计费；默认值兼容不能绕过未知结果确认。
        expect(fetchMock).toHaveBeenCalledOnce()
        expect(useStore.getState().setConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({ title: '确认重新生成未知结果？' }))
        await retryTask(useStore.getState().tasks[0], 1, true)
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
        await vi.waitFor(() => expect(useStore.getState().tasks[0].status).toBe('done'))
      }
      const result = useStore.getState().tasks[0]
      expect(result.params).toEqual(original.params)
      expect(result.imageParameterMode).toBeUndefined()
      expect(result.outputImages).toHaveLength(2)
      expect(result.outputImages[0]).toBe('old-output')
      expect(result.outputErrors).toEqual([{ requestIndex: 2, error: 'busy' }])
      expect(result.actualParamsByImage?.['old-output']).toEqual(original.actualParamsByImage?.['old-output'])
      expect((await getAllTasks()).find((item) => item.id === original.id)?.params).toEqual(original.params)
    } finally {
      fetchMock.mockRestore()
    }
  })

  it('does not exempt real Grok parameter changes alongside missing defaults', async () => {
    const profile = { id: 'legacy-grok', name: 'Grok', provider: 'grok', baseUrl: 'https://example.invalid/v1', apiKey: 'test-key', model: 'grok-imagine-image' }
    const original = task({ apiProfileId: profile.id, apiProvider: 'grok', apiModel: profile.model,
      params: { ...DEFAULT_PARAMS, n: 2, output_format: 'webp' }, outputImages: ['old-output'], outputErrors: [{ requestIndex: 1, error: 'busy' }] })
    useStore.setState({ settings: normalizeSettings({ ...DEFAULT_SETTINGS, profiles: [profile], activeProfileId: profile.id }), tasks: [original] })
    await retryTask(original, 1)
    expect(callImageApi).not.toHaveBeenCalled()
    expect(useStore.getState().tasks[0]).toEqual(original)
    expect(useStore.getState().showToast).toHaveBeenCalledWith(expect.stringContaining('恢复原配置'), 'error')
  })

  it('keeps successes after partial retry fails completely, then fills the same record', async () => {
    const original = boundTask({ params: { ...DEFAULT_PARAMS, n: 3 }, outputImages: ['old-output'], outputErrors: [{ requestIndex: 0, error: 'busy' }, { requestIndex: 2, error: 'busy' }] })
    useStore.setState({ tasks: [original] })
    vi.mocked(callImageApi).mockRejectedValueOnce(new Error('still busy')).mockResolvedValueOnce({ images: ['data:image/png;base64,first', 'data:image/png;base64,third'], actualParams: {} })
    await retryTask(original)
    await vi.waitFor(() => expect(useStore.getState().tasks[0].status).toBe('done'))
    expect(useStore.getState().tasks[0].outputImages).toEqual(['old-output'])
    expect(useStore.getState().tasks[0].outputErrors).toEqual([{ requestIndex: 0, error: 'still busy' }, { requestIndex: 2, error: 'still busy' }])
    await retryTask(original, 1)
    expect(callImageApi).toHaveBeenCalledOnce()
    await retryTask(original)
    await vi.waitFor(() => expect(useStore.getState().tasks[0].status).toBe('done'))
    expect(useStore.getState().tasks).toHaveLength(1)
    expect(useStore.getState().tasks[0].outputImages[1]).toBe('old-output')
    expect(useStore.getState().tasks[0].outputImages).toHaveLength(3)
    expect(useStore.getState().tasks[0].outputErrors).toBeUndefined()
  })

  it('deleting a waiting task aborts its queue signal and ignores subsequent callbacks', async () => {
    const original = boundTask({ status: 'error' })
    useStore.setState({ tasks: [original] })
    const request = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    vi.mocked(callImageApi).mockImplementationOnce(() => request.promise)
    await retryTask(original)
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledOnce())
    const opts = vi.mocked(callImageApi).mock.calls[0][0]
    opts.onRequestState?.({ state: 'queued', requestIndex: 0, position: 1 })
    expect(useStore.getState().tasks[0].generationProgress?.state).toBe('queued')
    await removeTask(useStore.getState().tasks[0])
    expect(opts.signal?.aborted).toBe(true)
    expect(opts.isCancelled?.()).toBe(true)
    opts.onRequestState?.({ state: 'running', requestIndex: 0, position: 0 })
    request.reject(new Error('cancelled'))
    await request.promise.catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(useStore.getState().tasks).toEqual([])
  })

  it.each([true, false])('clearing data cancels waiting gallery requests only when tasks are selected (%s)', async (clearTasks) => {
    const blocker = deferred<void>()
    const first = Promise.all(Array.from({ length: 10 }, () => enqueueImageRequest(() => blocker.promise)))
    const settled = deferred<void>()
    const worker = vi.fn(async () => ({ images: [], actualParams: {}, actualParamsList: [], revisedPrompts: [] }))
    vi.mocked(callImageApi).mockImplementationOnce((opts) => enqueueImageRequest(worker, {
      signal: opts.signal, isCancelled: opts.isCancelled,
    }).finally(() => settled.resolve()))
    const original = boundTask({ status: 'error' })
    useStore.setState({ tasks: [original] })
    let cancelled = false
    try {
      await retryTask(original)
      await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledOnce())
      await clearData({ clearTasks, clearConfig: !clearTasks })
      const opts = vi.mocked(callImageApi).mock.calls[0][0]
      cancelled = Boolean(opts.signal?.aborted && opts.isCancelled?.())
    } finally {
      blocker.resolve()
      await first
      await settled.promise
    }
    expect(cancelled).toBe(clearTasks)
    expect(worker).toHaveBeenCalledTimes(clearTasks ? 0 : 1)
    if (clearTasks) {
      expect(useStore.getState().tasks).toEqual([])
      expect(await getAllTasks()).toEqual([])
    } else {
      await vi.waitFor(() => expect(useStore.getState().tasks[0].status).toBe('done'))
    }
  })

  it('shows a normal completion toast after retrying a batch task in place', async () => {
    const showToast = vi.fn()
    const secondRequest = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    vi.mocked(callImageApi)
      .mockRejectedValueOnce(new Error('第一条失败'))
      .mockImplementationOnce(() => secondRequest.promise)
      .mockResolvedValueOnce({ images: ['data:image/png;base64,retried'], actualParams: {}, actualParamsList: [], revisedPrompts: [] })
    useStore.setState({
      settings: { ...useStore.getState().settings, showBatchPrompt: true, batchPromptEnabled: true, batchPromptMode: 'queue' },
      appMode: 'gallery',
      prompt: 'first\n\n\nsecond',
      inputImages: [],
      params: { ...DEFAULT_PARAMS },
      showToast,
    })
    void submitTask()
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledTimes(2))
    const failed = useStore.getState().tasks.find((item) => item.status === 'error')!
    expect(useStore.getState().batchProgress).not.toBeNull()

    await retryTask(failed)
    await vi.waitFor(() => expect(useStore.getState().tasks.find((item) => item.id === failed.id)?.status).toBe('done'))
    expect(showToast).toHaveBeenCalledWith('生成完成，共 1 张图片', 'success')

    secondRequest.resolve({ images: [], actualParams: {}, actualParamsList: [], revisedPrompts: [] })
    await vi.waitFor(() => expect(useStore.getState().batchProgress).toBeNull())
  })

  it('still creates a separate task when retrying a successful one in failed-only mode', async () => {
    const original = boundTask({})
    useStore.setState({ tasks: [original] })
    const request = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    vi.mocked(callImageApi).mockImplementationOnce(() => request.promise)

    await retryTask(original)
    expect(useStore.getState().tasks).toHaveLength(2)
    expect(useStore.getState().tasks[0].id).not.toBe(original.id)
    expect(useStore.getState().tasks[1]).toEqual(original)
    request.resolve({ images: [], actualParams: {}, actualParamsList: [], revisedPrompts: [] })
    await vi.waitFor(() => expect(useStore.getState().tasks[0].status).toBe('done'))
  })
})

describe('aspect ratio revised prompt handling', () => {
  const profile = createDefaultOpenAIProfile({ id: 'site-ratio', baseUrl: 'https://site.example/v1', apiKey: 'test-key', apiMode: 'responses', codexCli: false })
  let store: typeof import('./store')

  beforeEach(async () => {
    vi.resetModules()
    vi.stubEnv('VITE_SITE_MODE', 'true')
    store = await import('./store')
    const site = await import('./lib/siteProfiles')
    site.setSiteConnection(profile)
    await clearTasks()
    await clearImages()
    vi.mocked(callImageApi).mockReset()
    store.useStore.setState({
      settings: normalizeSettings({ profiles: [profile], activeProfileId: profile.id, allowPromptRewrite: false }),
      appMode: 'gallery', prompt: 'Draw a cat.', inputImages: [], tasks: [],
      params: { ...DEFAULT_PARAMS, size: '2016x864' }, maskDraft: null,
      dismissedCodexCliPrompts: [], showToast: vi.fn(), setConfirmDialog: vi.fn(),
    })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it.each([false, true])('preserves native response text including upstream composition additions=%s', async (rewritten) => {
    const revised = rewritten ? 'Draw a dog.' : 'Draw a cat.'
    const responsePrompt = rewritten ? `${revised}\n\nComposition: 21:9 aspect ratio, landscape canvas.` : revised
    vi.mocked(callImageApi).mockResolvedValueOnce({
      images: ['data:image/png;base64,1915x821'], actualParams: { quality: 'medium' }, actualParamsList: [{}],
      revisedPrompts: [responsePrompt],
    })
    await store.submitTask()
    await vi.waitFor(() => expect(store.useStore.getState().tasks[0]?.status).toBe('done'))
    const state = store.useStore.getState()
    const saved = state.tasks[0]
    expect(saved.imageParameterMode).toBe('native')
    expect(saved.revisedPromptByImage?.[saved.outputImages[0]]).toBe(responsePrompt)
    if (rewritten) expect(state.setConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({ title: '检测到 Codex CLI API' }))
    else expect(state.setConfirmDialog).not.toHaveBeenCalled()
    expect(saved.actualParams?.quality).toBe('medium')
  })

  it('保存独立目标比例并清理本地画布尾注，不触发提示词被改写的误报', async () => {
    store.useStore.setState({ params: { ...DEFAULT_PARAMS, size: '1280x544', imageAspectRatio: '21:9' } })
    vi.mocked(callImageApi).mockImplementationOnce(async (opts) => ({
      images: ['data:image/png;base64,1915x821'], actualParams: {}, actualParamsList: [{}],
      revisedPrompts: [`${opts.prompt}\n\nThe entire output image canvas must have exactly a 21:9 width-to-height aspect ratio, landscape orientation. Compose the image to fill that canvas edge to edge. Do not place a differently shaped picture inside a frame or add borders.`],
    }))
    await store.submitTask()
    await vi.waitFor(() => expect(store.useStore.getState().tasks[0]?.status).toBe('done'))
    const saved = store.useStore.getState().tasks[0]
    expect(saved.params.imageAspectRatio).toBe('21:9')
    expect(vi.mocked(callImageApi).mock.calls[0][0].params.imageAspectRatio).toBe('21:9')
    expect(saved.revisedPromptByImage?.[saved.outputImages[0]]).toBe('Draw a cat.')
    expect(store.useStore.getState().setConfirmDialog).not.toHaveBeenCalled()
  })

  it.each([false, true])('图片组历史比例归入 native 的任务保留其请求基准，已有结果=%s', async (hasOutput) => {
    const site = await import('./lib/siteProfiles')
    const baseUrl = 'https://northbytehub.52ym.xyz/v1'
    const official = { ...profile, baseUrl, siteImageKeyTag: site.getSiteImageKeyTag(baseUrl, profile.apiKey) }
    site.setSiteConnection(official)
    const source = task({ status: 'error', apiProfileId: official.id, apiProvider: 'openai', apiMode: official.apiMode,
      apiModel: official.model, apiImageModel: official.imageGenerationModel, imageParameterMode: 'native',
      params: { ...DEFAULT_PARAMS, n: 2, size: '2016x864', imageAspectRatio: '21:9' }, outputImages: hasOutput ? ['saved'] : [],
      outputErrors: [{ requestIndex: 1, error: '失败' }] })
    store.useStore.setState({ settings: normalizeSettings({ profiles: [official] }), tasks: [source] })
    await store.retryTask(source, 1)
    expect(callImageApi).not.toHaveBeenCalled()
    expect(store.useStore.getState().tasks).toEqual([source])
    expect(store.useStore.getState().showToast).toHaveBeenCalledWith(expect.stringContaining('比例'), 'error')
  })

  it.each(['images', 'responses'] as const)('图片组 %s 带参考图补图保留已记录的原生像素，仅请求缺失位置', async (apiMode) => {
    const site = await import('./lib/siteProfiles')
    const baseUrl = 'https://northbytehub.52ym.xyz/v1'
    const official = { ...profile, baseUrl, apiMode, model: apiMode === 'images' ? 'gpt-image-2.6-sunburst' : 'gpt-6.1-sol',
      imageGenerationModel: 'gpt-image-2.6-sunburst', codexCli: true, siteImageKeyTag: site.getSiteImageKeyTag(baseUrl, profile.apiKey) }
    site.setSiteConnection(official)
    await putImage({ ...imageA, createdAt: 1, source: 'upload' })
    const source = task({ apiProfileId: official.id, apiProvider: 'openai', apiMode, apiModel: official.model,
      apiImageModel: apiMode === 'responses' ? official.imageGenerationModel : undefined, imageParameterMode: 'native',
      params: { ...DEFAULT_PARAMS, n: 2, size: '3840x2160', sitePixelSize: true }, inputImageIds: [imageA.id],
      outputImages: ['saved'], outputErrors: [{ requestIndex: 1, error: '失败' }] })
    store.useStore.setState({ settings: normalizeSettings({ profiles: [official] }), tasks: [source] })
    vi.mocked(callImageApi).mockResolvedValueOnce({ images: ['data:image/png;base64,3840x2160'] })
    await store.retryTask(source, 1)
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledOnce())
    expect(vi.mocked(callImageApi).mock.calls[0][0]).toMatchObject({ inputImageDataUrls: [imageA.dataUrl], params: { size: '3840x2160', n: 1 } })
    await vi.waitFor(() => expect(store.useStore.getState().tasks[0]?.status).toBe('done'))
    expect(store.useStore.getState().tasks[0]).toMatchObject({ params: source.params, imageParameterMode: 'native', outputImages: ['saved', expect.any(String)] })
  })

  it.each(['submit', 'regenerate'] as const)('Agent %s 在写入轮次前提示当前图片配置不可用的质量', async (action) => {
    const imageProfile = { ...profile, id: 'image', apiMode: 'images' as const, model: 'gpt-image-2.5-sunburst' }
    const conversation = agentConversation({
      rounds: [{ id: 'round', index: 1, userMessageId: 'message', prompt: '画猫', inputImageIds: [], outputTaskIds: [], status: 'error', error: '保留错误', createdAt: 1, finishedAt: 2 }],
      messages: [{ id: 'message', role: 'user', content: '画猫', roundId: 'round', createdAt: 1 }],
    })
    store.useStore.setState({
      settings: normalizeSettings({ profiles: [profile], agentProfiles: [profile, imageProfile], agentTextProfileId: profile.id, agentImageProfileId: imageProfile.id, agentApiConfigMode: 'hybrid' }),
      appMode: 'agent', params: { ...DEFAULT_PARAMS, quality: 'high' }, agentConversations: [conversation],
      activeAgentConversationId: conversation.id,
    })
    vi.mocked(callAgentResponsesApi).mockClear()
    vi.mocked(callAgentConversationTitleApi).mockClear()
    if (action === 'submit') await store.submitAgentMessage()
    else await store.regenerateAgentAssistantMessage(conversation.id, 'round')
    const state = store.useStore.getState()
    expect(state.showToast).toHaveBeenCalledWith(expect.stringContaining('质量不可用'), 'error')
    expect(state.agentConversations).toEqual([conversation])
    expect(state.prompt).toBe('Draw a cat.')
    expect(callAgentResponsesApi).not.toHaveBeenCalled()
    expect(callAgentConversationTitleApi).not.toHaveBeenCalled()
  })

  it('removes the old Codex size prefix together with the new composition suffix', async () => {
    const codexProfile = { ...profile, codexCli: true }
    store.useStore.setState({ settings: normalizeSettings({ profiles: [codexProfile], activeProfileId: profile.id }) })
    vi.mocked(callImageApi).mockImplementationOnce(async (opts) => ({
      images: ['data:image/png;base64,1915x821'], actualParams: {}, actualParamsList: [{}],
      revisedPrompts: [`Generate at ${opts.params.size} resolution. Draw a cat.\n\nComposition: 21:9 aspect ratio, landscape canvas.`],
    }))
    await store.submitTask()
    await vi.waitFor(() => expect(store.useStore.getState().tasks[0]?.status).toBe('done'))
    const saved = store.useStore.getState().tasks[0]
    expect(saved.imageParameterMode).toBe('composition')
    expect(saved.revisedPromptByImage?.[saved.outputImages[0]]).toBe('Draw a cat.')
    expect(store.useStore.getState().setConfirmDialog).not.toHaveBeenCalled()
  })
})

describe('site Images batch task results', () => {
  const profile = createDefaultOpenAIProfile({ id: 'site-batch', baseUrl: 'https://site.example/v1', apiKey: 'test-key', apiMode: 'images', codexCli: false, streamImages: false, timeout: 1 })
  let store: typeof import('./store')

  beforeEach(async () => {
    vi.resetModules()
    vi.stubEnv('VITE_SITE_MODE', 'true')
    store = await import('./store')
    const site = await import('./lib/siteProfiles')
    site.setSiteConnection(profile)
    await clearTasks()
    await clearImages()
    vi.mocked(callImageApi).mockReset()
    store.useStore.setState({
      settings: normalizeSettings({ profiles: [profile], activeProfileId: profile.id }),
      appMode: 'gallery', prompt: 'Draw a cat.', inputImages: [], tasks: [],
      params: { ...DEFAULT_PARAMS, n: 3 }, maskDraft: null,
      showToast: vi.fn(), setConfirmDialog: vi.fn(),
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it.each(['原生', '混合'])('刷新时按落盘记录区分 Agent 批次的未发送、结果待确认、已拒收回队和明确失败（%s）', async (mode) => {
    const { markInterruptedOpenAIRunningTasks } = await import('./lib/taskState')
    const { getTaskOutputSlotLabel, getTaskOutputSlots } = await import('./lib/taskOutputRetry')
    const { ImageRequestOutcomeUnknownError } = await import('./lib/imageApiShared')
    const agentProfile = { ...profile, apiMode: 'responses' as const, model: DEFAULT_RESPONSES_MODEL }
    const image = { ...profile, id: 'batch-images' }
    store.useStore.setState({
      appMode: 'agent', settings: normalizeSettings({ profiles: [agentProfile], agentProfiles: [agentProfile, image],
        agentApiConfigMode: mode === '原生' ? 'native' : 'hybrid', agentTextProfileId: agentProfile.id,
        agentImageProfileId: mode === '原生' ? agentProfile.id : image.id }),
      agentConversations: [agentConversation({ id: 'batch-restore', rounds: [], messages: [] })], activeAgentConversationId: 'batch-restore',
    })
    const waiting = deferred<void>()
    const ids = ['queued', 'sent', 'requeued', 'failed', 'disconnected']
    vi.mocked(callAgentResponsesApi).mockResolvedValueOnce({ text: '', images: [], outputItems: [{
      type: 'function_call', name: 'generate_image_batch', call_id: 'restore', arguments: JSON.stringify({ images: ids.map((id) => ({ id, prompt: id })) }),
    }] })
    /** 两种协议模拟相同排队/发送边界，数据库快照由正常 store 回调产生。 */
    const runItem = async (id: string, beforeStart?: () => Promise<void>, onState?: (state: 'running' | 'queued', position: number) => void) => {
      if (id !== 'queued') {
        await beforeStart?.()
        onState?.('running', 0)
      }
      if (id === 'requeued') onState?.('queued', 1)
      if (id === 'disconnected') return { batchItemId: id, image: null, error: '连接中断', resultUnknown: true }
      if (id !== 'failed') await waiting.promise
      return { batchItemId: id, image: null, error: 'HTTP 429' }
    }
    vi.mocked(callBatchImageSingle).mockImplementation((opts) => runItem(opts.batchItemId, opts.beforeStart, opts.onRequestState))
    vi.mocked(callImageApi).mockImplementation(async (opts) => {
      const result = await runItem(opts.prompt, opts.beforeStart, (state, position) => opts.onRequestState?.({ requestIndex: 0, state, position }))
      throw result.resultUnknown ? new ImageRequestOutcomeUnknownError(result.error) : new Error(result.error)
    })
    try {
      await store.submitAgentMessage()
      await vi.waitFor(async () => {
        const stored = (await getAllTasks()).filter((item) => item.agentBatchCallId === 'restore')
        const restored = markInterruptedOpenAIRunningTasks(stored, Date.now()).tasks
        expect(Object.fromEntries(restored.map((item) => [item.agentBatchItemId, getTaskOutputSlotLabel(item, getTaskOutputSlots(item)[0])])))
          .toEqual({ queued: '未发送', sent: '结果待确认', requeued: '未发送', failed: '生成失败', disconnected: '结果待确认' })
        expect(stored.find((item) => item.agentBatchItemId === 'disconnected')).toMatchObject({
          status: 'error', error: expect.stringContaining('结果待确认'), imageRequests: [expect.objectContaining({ state: 'unknown' })],
        })
      })
    } finally {
      store.stopAgentResponse()
      waiting.resolve()
      vi.mocked(callBatchImageSingle).mockReset().mockImplementation(callBatchImageSingleImplementation)
    }
  })

  it.each([3, 2, 0])('keeps one task while pending and records %i successful outputs after completion', async (count) => {
    const request = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    vi.mocked(callImageApi).mockImplementationOnce(() => request.promise)
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')

    await store.submitTask()
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledOnce())

    const pending = store.useStore.getState().tasks
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({ status: 'running', outputImages: [], params: { n: 3 } })
    expect(setTimeoutSpy.mock.calls.some(([, delay]) => delay === 1000)).toBe(false)
    setTimeoutSpy.mockRestore()

    if (count === 0) request.reject(new Error('Generation failed'))
    else request.resolve({
      images: Array.from({ length: count }, (_, index) => `data:image/png;base64,image-${index}`),
      actualParams: { n: count },
      failedRequests: count === 2 ? [{ requestIndex: 1, error: 'Generation failed' }] : undefined,
    })
    await vi.waitFor(() => expect(store.useStore.getState().tasks[0]?.status).toBe(count ? 'done' : 'error'))

    const state = store.useStore.getState()
    expect(state.tasks).toHaveLength(1)
    expect(state.tasks[0].id).toBe(pending[0].id)
    expect(state.tasks[0].outputImages).toHaveLength(count)
    expect(state.tasks[0].params.n).toBe(3)
    if (count === 0) expect(state.tasks[0].error).toBe('Generation failed')
    else {
      expect(state.tasks[0].actualParams?.n).toBe(count)
      expect(state.tasks[0].outputErrors).toEqual(count === 2 ? [{ requestIndex: 1, error: 'Generation failed' }] : undefined)
      expect(state.showToast).toHaveBeenCalledWith(count === 2 ? '生成完成：成功 2 张，失败 1 张' : '生成完成，共 3 张图片', count === 2 ? 'error' : 'success')
    }
  })
})

describe('mask draft lifecycle in store actions', () => {
  beforeEach(() => {
    vi.mocked(callImageApi).mockReset().mockResolvedValue({ images: [], actualParams: {}, actualParamsList: [], revisedPrompts: [] })
    vi.mocked(removeKeyedBackgroundFromDataUrl).mockReset().mockImplementation(async (dataUrl) => `transparent:${dataUrl}`)
    useStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'test-key',
        codexCli: false,
        profiles: DEFAULT_SETTINGS.profiles.map((profile) => ({ ...profile, codexCli: false, transparentBackgroundMethod: 'local' })),
      },
      prompt: 'prompt',
      inputImages: [],
      maskDraft: null,
      maskEditorImageId: null,
      params: { ...DEFAULT_PARAMS },
      tasks: [],
      detailTaskId: null,
      lightboxImageId: null,
      lightboxImageList: [],
      showSettings: false,
      toast: null,
      confirmDialog: null,
      showToast: vi.fn(),
      setConfirmDialog: vi.fn(),
    })
  })

  it('preserves an existing mask when quick edit-output adds outputs as references', async () => {
    const maskDraft = {
      targetImageId: imageA.id,
      maskDataUrl: 'data:image/png;base64,mask',
      updatedAt: 1,
    }
    useStore.setState({
      inputImages: [imageA],
      maskDraft,
    })

    await editOutputs(task({ outputImages: [imageA.id] }))

    expect(useStore.getState().maskDraft).toEqual(maskDraft)
  })

  it('clears an invalid mask draft when submit cannot find the mask target image', async () => {
    useStore.setState({
      inputImages: [imageA],
      maskDraft: {
        targetImageId: 'missing-image',
        maskDataUrl: 'data:image/png;base64,mask',
        updatedAt: 1,
      },
    })

    await submitTask()

    expect(useStore.getState().maskDraft).toBeNull()
  })

  it('shows a submitted toast after creating a gallery task', async () => {
    await submitTask()
    await vi.waitFor(() => expect(useStore.getState().tasks[0]?.status).toBe('done'))

    const state = useStore.getState()
    expect(state.tasks).toHaveLength(1)
    expect(state.showToast).toHaveBeenCalledWith('任务已提交', 'success')
  })

  it('does not apply the outer watchdog to concurrent Codex CLI custom requests', async () => {
    const request = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    vi.mocked(callImageApi).mockImplementationOnce(() => request.promise)
    const profile = {
      ...createDefaultOpenAIProfile({ id: 'custom-sync-profile', apiKey: 'custom-key', timeout: 1, codexCli: true }),
      provider: 'custom-sync',
    }
    useStore.setState({
      settings: normalizeSettings({
        ...DEFAULT_SETTINGS,
        customProviders: [{
          id: 'custom-sync',
          name: 'Custom Sync',
          submit: { path: 'images/generations' },
        }],
        profiles: [profile],
        agentProfiles: undefined,
        activeProfileId: profile.id,
      }),
      params: { ...DEFAULT_PARAMS, n: 2 },
    })
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')

    await submitTask()
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledOnce())

    expect(setTimeoutSpy.mock.calls.some(([, delay]) => delay === 1000)).toBe(false)
    request.resolve({
      images: ['data:image/png;base64,success'],
      actualParams: { n: 1 },
      actualParamsList: [{ n: 1 }],
      revisedPrompts: [],
      failedRequests: [{ requestIndex: 1, error: 'The operation was aborted' }],
    })
    await vi.waitFor(() => expect(useStore.getState().tasks[0]?.status).toBe('done'))

    expect(useStore.getState().tasks[0]).toMatchObject({
      outputErrors: [{ requestIndex: 1, error: 'The operation was aborted' }],
    })
    expect(useStore.getState().tasks[0].outputImages).toHaveLength(1)
    setTimeoutSpy.mockRestore()
  })

  it('stores decoded image size as actual size when the API omits size', async () => {
    const { callImageApi } = await import('./lib/api')
    vi.mocked(callImageApi).mockClear()
    vi.mocked(callImageApi).mockResolvedValueOnce({
      images: ['data:image/png;base64,actual-1254x1254'],
      actualParams: { output_format: 'png' },
      actualParamsList: [{ output_format: 'png' }],
      revisedPrompts: [],
    })
    useStore.setState({
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS, size: '2048x2048' },
    })

    await submitTask()
    await vi.waitFor(() => expect(useStore.getState().tasks[0]?.status).toBe('done'))

    const [task] = useStore.getState().tasks
    expect(task.actualParams).toMatchObject({ size: '1254x1254', output_format: 'png', n: 1 })
    expect(task.actualParamsByImage?.[task.outputImages[0]]).toMatchObject({ size: '1254x1254', output_format: 'png' })
    await clearTasks()
    await clearImages()
  })

  it('uses decoded image size instead of unverified API size', async () => {
    const { callImageApi } = await import('./lib/api')
    vi.mocked(callImageApi).mockClear()
    vi.mocked(callImageApi).mockResolvedValueOnce({
      images: ['data:image/png;base64,actual-1254x1254'],
      actualParams: { output_format: 'png', size: '1024x1024' },
      actualParamsList: [{ output_format: 'png', size: '1024x1024' }],
      revisedPrompts: [],
    })
    useStore.setState({
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS, size: '2048x2048' },
    })

    await submitTask()
    await vi.waitFor(() => expect(useStore.getState().tasks[0]?.status).toBe('done'))

    const [task] = useStore.getState().tasks
    expect(task.actualParams?.size).toBe('1254x1254')
    expect(task.actualParamsByImage?.[task.outputImages[0]].size).toBe('1254x1254')
    await clearTasks()
    await clearImages()
  })

  it('存储未提供宽高时补测原图，无法测量时忽略接口声明的 4K', async () => {
    const response = { images: ['data:image/png;base64,example'], actualParams: { size: '3840x2160' }, actualParamsList: [{ size: '3840x2160' }] }
    const { callImageApi } = await import('./lib/api')
    try {
      for (const width of [1672, 0]) {
        vi.stubGlobal('Image', class {
          naturalWidth = width
          naturalHeight = width ? 941 : 0
          complete = true
          onerror?: () => void
          set src(_value: string) { if (!width) this.onerror?.() }
        })
        vi.mocked(callImageApi).mockResolvedValueOnce(response)
        useStore.setState({ prompt: 'test', params: { ...DEFAULT_PARAMS } })
        await submitTask()
        await vi.waitFor(() => expect(useStore.getState().tasks[0]?.status).toBe('done'))
        const [task] = useStore.getState().tasks
        expect(task.actualParams?.size).toBe(width ? '1672x941' : undefined)
        expect(task.actualParamsByImage?.[task.outputImages[0]]?.size).toBe(width ? '1672x941' : undefined)
      }
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('stores transparent background output after local post-processing', async () => {
    const { callImageApi } = await import('./lib/api')
    vi.mocked(callImageApi).mockClear()
    vi.mocked(removeKeyedBackgroundFromDataUrl).mockClear()
    vi.mocked(callImageApi).mockResolvedValueOnce({
      images: ['data:image/png;base64,generated'],
      actualParams: { output_format: 'png' },
      actualParamsList: [{ output_format: 'png' }],
      revisedPrompts: [],
    })
    useStore.setState({
      prompt: '单主体贴纸素材',
      params: {
        ...DEFAULT_PARAMS,
        output_format: 'png',
        output_compression: null,
        transparent_output: true,
      },
    })

    await submitTask()
    await vi.waitFor(() => expect(useStore.getState().tasks[0]?.status).toBe('done'))

    expect(callImageApi).toHaveBeenCalledWith(expect.objectContaining({
      prompt: 'transparent:单主体贴纸素材',
      params: expect.objectContaining({
        output_format: 'png',
        output_compression: null,
        transparent_output: true,
      }),
    }))
    expect(removeKeyedBackgroundFromDataUrl).toHaveBeenCalledWith('data:image/png;base64,generated')
    const [task] = useStore.getState().tasks
    expect(task).toMatchObject({
      prompt: '单主体贴纸素材',
      transparentOutput: true,
      transparentPrompt: 'transparent:单主体贴纸素材',
      status: 'done',
    })
    expect(task.transparentOriginalImages).toHaveLength(1)
    const outputImage = await getImage(task.outputImages[0])
    const originalImage = await getImage(task.transparentOriginalImages![0])
    expect(outputImage?.dataUrl).toBe('transparent:data:image/png;base64,generated')
    expect(originalImage?.dataUrl).toBe('data:image/png;base64,generated')
    await clearTasks()
    await clearImages()
  })

  it('stores locally post-processed transparent output as WebP', async () => {
    const { callImageApi } = await import('./lib/api')
    vi.mocked(callImageApi).mockResolvedValueOnce({
      images: ['data:image/webp;base64,generated'],
      actualParams: { output_format: 'webp' },
      actualParamsList: [{ output_format: 'webp' }],
      revisedPrompts: [],
    })
    useStore.setState({
      prompt: '单主体贴纸素材',
      params: {
        ...DEFAULT_PARAMS,
        output_format: 'webp',
        output_compression: 25,
        transparent_output: true,
      },
    })

    await submitTask()
    await vi.waitFor(() => expect(useStore.getState().tasks[0]?.status).toBe('done'))

    expect(callImageApi).toHaveBeenCalledWith(expect.objectContaining({
      params: expect.objectContaining({
        output_format: 'webp',
        output_compression: 25,
        transparent_output: true,
      }),
    }))
    expect(removeKeyedBackgroundFromDataUrl).toHaveBeenCalledWith(
      'data:image/webp;base64,generated',
      undefined,
      'webp',
      25,
    )
    await clearTasks()
    await clearImages()
  })

  it('keeps native transparent output unchanged and requests API transparency', async () => {
    const { callImageApi } = await import('./lib/api')
    vi.mocked(callImageApi).mockClear()
    vi.mocked(removeKeyedBackgroundFromDataUrl).mockClear()
    vi.mocked(callImageApi).mockResolvedValueOnce({
      images: ['data:image/png;base64,native-transparent'],
      actualParams: { output_format: 'png' },
      actualParamsList: [{ output_format: 'png' }],
      revisedPrompts: [],
    })
    useStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'test-key',
        codexCli: false,
        profiles: DEFAULT_SETTINGS.profiles.map((profile) => ({ ...profile, codexCli: false })),
      },
      prompt: '透明玻璃瓶',
      params: {
        ...DEFAULT_PARAMS,
        output_format: 'png',
        transparent_output: true,
      },
    })

    await submitTask()
    await vi.waitFor(() => expect(useStore.getState().tasks[0]?.status).toBe('done'))

    expect(callImageApi).toHaveBeenCalledWith(expect.objectContaining({
      prompt: '透明玻璃瓶',
      nativeTransparentBackground: true,
    }))
    expect(removeKeyedBackgroundFromDataUrl).not.toHaveBeenCalled()
    const [task] = useStore.getState().tasks
    expect(task.transparentOutput).toBeUndefined()
    expect(task.transparentPrompt).toBeUndefined()
    expect(task.transparentOriginalImages).toBeUndefined()
    expect((await getImage(task.outputImages[0]))?.dataUrl).toBe('data:image/png;base64,native-transparent')
    await clearTasks()
    await clearImages()
  })

  it('falls back to the original output when transparent post-processing fails', async () => {
    const { callImageApi } = await import('./lib/api')
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.mocked(callImageApi).mockClear()
    vi.mocked(removeKeyedBackgroundFromDataUrl).mockClear()
    vi.mocked(removeKeyedBackgroundFromDataUrl).mockRejectedValueOnce(new Error('post-process failed'))
    vi.mocked(callImageApi).mockResolvedValueOnce({
      images: ['data:image/png;base64,generated'],
      actualParams: { output_format: 'png' },
      actualParamsList: [{ output_format: 'png' }],
      revisedPrompts: [],
    })
    useStore.setState({
      prompt: '单主体贴纸素材',
      params: {
        ...DEFAULT_PARAMS,
        output_format: 'png',
        output_compression: null,
        transparent_output: true,
      },
    })

    await submitTask()
    await vi.waitFor(() => expect(useStore.getState().tasks[0]?.status).toBe('done'))

    const [task] = useStore.getState().tasks
    expect(task).toMatchObject({
      transparentOutput: true,
      status: 'done',
    })
    expect(task.transparentOriginalImages).toEqual([''])
    const outputImage = await getImage(task.outputImages[0])
    expect(outputImage?.dataUrl).toBe('data:image/png;base64,generated')
    warnSpy.mockRestore()
    await clearTasks()
    await clearImages()
  })

  it('supports transparent background post-processing for fal gallery tasks', async () => {
    const { callImageApi } = await import('./lib/api')
    const falProfile = createDefaultFalProfile({ id: 'fal-profile', apiKey: 'fal-key' })
    vi.mocked(callImageApi).mockClear()
    vi.mocked(removeKeyedBackgroundFromDataUrl).mockClear()
    vi.mocked(callImageApi).mockResolvedValueOnce({
      images: ['data:image/png;base64,fal-generated'],
      actualParams: { output_format: 'png' },
      actualParamsList: [{ output_format: 'png' }],
      revisedPrompts: [],
    })
    useStore.setState({
      settings: normalizeSettings({
        ...DEFAULT_SETTINGS,
        profiles: [{ ...falProfile, transparentBackgroundMethod: 'local' }],
        agentProfiles: undefined,
        activeProfileId: falProfile.id,
      }),
      prompt: '单主体图标素材',
      params: {
        ...DEFAULT_PARAMS,
        output_format: 'png',
        transparent_output: true,
      },
    })

    await submitTask()
    await vi.waitFor(() => expect(useStore.getState().tasks[0]?.status).toBe('done'))

    expect(callImageApi).toHaveBeenCalledWith(expect.objectContaining({
      params: expect.objectContaining({
        output_format: 'png',
        transparent_output: true,
      }),
    }))
    expect(removeKeyedBackgroundFromDataUrl).toHaveBeenCalledWith('data:image/png;base64,fal-generated')
    const [task] = useStore.getState().tasks
    expect(task.apiProvider).toBe('fal')
    expect(task.transparentOutput).toBe(true)
    expect(task.transparentOriginalImages).toHaveLength(1)
    await clearTasks()
    await clearImages()
  })

  it('preserves selected image mentions when replacing a mask target with an equivalent image id', () => {
    const replacement = { id: 'image-a-replacement', dataUrl: imageA.dataUrl }
    const prompt = `参考 ${getSelectedImageMentionLabel(0)} 生成`
    useStore.setState({
      prompt,
      inputImages: [imageA, imageB],
    })

    useStore.getState().setInputImages([replacement, imageB], {
      equivalentImageIds: { [imageA.id]: replacement.id },
    })

    const state = useStore.getState()
    expect(state.inputImages.map((img) => img.id)).toEqual([replacement.id, imageB.id])
    expect(state.prompt).toBe(prompt)
  })
})

describe('input persistence setting', () => {
  beforeEach(() => {
    useStore.setState({
      settings: { ...DEFAULT_SETTINGS },
      appMode: 'gallery',
      prompt: 'prompt',
      inputImages: [imageA],
      galleryInputDraft: null,
      agentConversations: [],
      activeAgentConversationId: null,
      agentInputDrafts: {},
      dismissedCodexCliPrompts: [],
    })
  })

  it('persists input when restart input restore is enabled', () => {
    const persisted = getPersistedState(useStore.getState())

    expect(persisted.prompt).toBe('prompt')
    expect(persisted.inputImages).toEqual([{ id: imageA.id, dataUrl: '' }])
  })

  it('omits input when restart input restore is disabled', () => {
    const conversation = agentConversation()
    useStore.setState({
      settings: { ...DEFAULT_SETTINGS, persistInputOnRestart: false },
      appMode: 'agent',
      prompt: '不应持久化的可见 Agent 输入',
      inputImages: [imageA],
      galleryInputDraft: {
        prompt: '不应持久化的画廊草稿',
        inputImages: [imageA],
        maskDraft: null,
        maskEditorImageId: null,
      },
      agentConversations: [conversation],
      activeAgentConversationId: conversation.id,
      agentInputDrafts: {
        [conversation.id]: {
          prompt: '不应持久化的 Agent 草稿',
          inputImages: [imageA],
          maskDraft: null,
          maskEditorImageId: null,
        },
      },
    })

    const persisted = getPersistedState(useStore.getState())

    expect(persisted).not.toHaveProperty('prompt')
    expect(persisted).not.toHaveProperty('inputImages')
    expect(persisted.galleryInputDraft).toBeNull()
    expect(persisted.agentInputDrafts).toEqual({})
  })

  it('writes empty input when persisted input is cleared', () => {
    useStore.setState({ prompt: '', inputImages: [] })

    const persisted = getPersistedState(useStore.getState())

    expect(persisted.prompt).toBe('')
    expect(persisted.inputImages).toEqual([])
  })

  it('persists and restores normalized dismissed preset provider IDs', () => {
    useStore.setState({
      dismissedPresetProfileIds: ['profile-a'],
      dismissedPresetProviderIds: ['provider-a'],
    })

    const persisted = getPersistedState(useStore.getState())
    const restored = normalizePersistedState({
      ...persisted,
      dismissedPresetProviderIds: ['provider-a', 1, null, 'provider-b'],
    }, useStore.getState())!

    expect(persisted.dismissedPresetProviderIds).toEqual(['provider-a'])
    expect(restored.state.dismissedPresetProviderIds).toEqual(['provider-a', 'provider-b'])
  })
})

describe('preset deletion state', () => {
  afterEach(() => {
    setPresetConfig(null)
    useStore.setState({ previousPresetConfig: null })
  })

  it('removes an untouched preset after deployment removes it', async () => {
    const providers = [
      { id: 'preset-provider-a', name: 'Provider A', submit: { path: 'a' } },
      { id: 'preset-provider-b', name: 'Provider B', submit: { path: 'b' } },
    ]
    const profiles = [
      createDefaultOpenAIProfile({ id: 'preset-profile-a', provider: providers[0].id, isDefault: true }),
      createDefaultOpenAIProfile({ id: 'preset-profile-b', provider: providers[1].id }),
    ]
    const previous = { customProviders: providers, profiles }
    const next = { customProviders: [providers[0]], profiles: [profiles[0]] }
    useStore.setState({
      settings: normalizeSettings(DEFAULT_SETTINGS),
      previousPresetConfig: null,
      tasks: [],
    })
    setPresetConfig(previous)
    await useStore.getState().setPresetImportedSettings(previous)

    setPresetConfig(next)
    await useStore.getState().setPresetImportedSettings(next)

    const state = useStore.getState()
    expect(state.settings.profiles.map((profile) => profile.id)).toEqual(['preset-profile-a'])
    expect(state.settings.customProviders.map((provider) => provider.id)).toEqual(['preset-provider-a'])
  })

  it('removes untouched presets when deployment removes the entire preset config', async () => {
    const provider = { id: 'preset-provider', name: 'Preset Provider', submit: { path: 'generate' } }
    const profile = createDefaultOpenAIProfile({ id: 'preset-profile', provider: provider.id, isDefault: true })
    const preset = { customProviders: [provider], profiles: [profile] }
    useStore.setState({
      settings: normalizeSettings(DEFAULT_SETTINGS),
      previousPresetConfig: null,
      tasks: [],
    })
    setPresetConfig(preset)
    await useStore.getState().setPresetImportedSettings(preset)

    setPresetConfig(null)
    await useStore.getState().setPresetImportedSettings({ customProviders: [], profiles: [] })

    const state = useStore.getState()
    expect(state.settings.profiles.map((item) => item.id)).toEqual([DEFAULT_SETTINGS.profiles[0].id])
    expect(state.settings.customProviders).toEqual([])
    expect(state.previousPresetConfig).toBeNull()
  })

  it('clearData clears both dismissal lists and reapplies the current preset', async () => {
    const provider = { id: 'preset-provider', name: 'Preset Provider', submit: { path: 'generate' } }
    const profile = createDefaultOpenAIProfile({
      id: 'preset-profile',
      isDefault: true,
      provider: provider.id,
      model: 'preset-model',
    })
    const preset = { customProviders: [provider], profiles: [profile] }
    setPresetConfig(preset)
    useStore.setState({
      settings: normalizeSettings({
        ...DEFAULT_SETTINGS,
        customProviders: [],
        profiles: [createDefaultFalProfile({ id: 'user-profile' })],
        agentProfiles: undefined,
        activeProfileId: 'user-profile',
      }),
      dismissedPresetProfileIds: [profile.id],
      dismissedPresetProviderIds: [provider.id],
      dismissedCodexCliPrompts: ['prompt-a'],
    })

    await clearData({ clearConfig: true, clearTasks: false })

    const state = useStore.getState()
    expect(state.dismissedPresetProfileIds).toEqual([])
    expect(state.dismissedPresetProviderIds).toEqual([])
    expect(state.dismissedCodexCliPrompts).toEqual([])
    expect(state.settings.customProviders).toEqual([expect.objectContaining({ id: provider.id })])
    expect(state.settings.profiles).toEqual([expect.objectContaining({ id: profile.id, provider: provider.id })])
  })

  it('restores an explicitly reimported preset provider', () => {
    const provider = { id: 'preset-provider', name: 'Preset Provider', submit: { path: 'generate' } }
    const profile = createDefaultOpenAIProfile({ id: 'preset-profile', provider: provider.id })
    setPresetConfig({ customProviders: [provider], profiles: [profile] })
    useStore.setState({
      settings: normalizeSettings({
        ...DEFAULT_SETTINGS,
        customProviders: [],
        profiles: [{ ...profile, provider: 'openai' }],
        agentProfiles: undefined,
      }),
      dismissedPresetProviderIds: [provider.id],
    })

    const state = useStore.getState()
    state.restorePresetProvider(provider.id)
    state.setSettings({ customProviders: [provider], profiles: [profile] })

    expect(useStore.getState().dismissedPresetProviderIds).toEqual([])
    expect(useStore.getState().settings.customProviders).toEqual([expect.objectContaining({ id: provider.id })])
    expect(useStore.getState().settings.profiles[0].provider).toBe(provider.id)
  })

  it('restores only preset IDs explicitly selected by a URL import', async () => {
    const providers = [
      { id: 'preset-provider-a', name: 'Preset Provider A', submit: { path: 'generate-a' } },
      { id: 'preset-provider-b', name: 'Preset Provider B', submit: { path: 'generate-b' } },
    ]
    const profiles = [
      createDefaultOpenAIProfile({ id: 'preset-profile-a', provider: providers[0].id, isDefault: true }),
      createDefaultOpenAIProfile({ id: 'preset-profile-b', provider: providers[1].id }),
    ]
    setPresetConfig({ customProviders: providers, profiles })
    useStore.setState({
      settings: normalizeSettings(DEFAULT_SETTINGS),
      dismissedPresetProviderIds: providers.map((provider) => provider.id),
      dismissedPresetProfileIds: profiles.map((profile) => profile.id),
    })

    const restored = await restoreExplicitPresetConfig({
      providerIds: [providers[0].id, 'not-a-preset'],
      profileIds: [profiles[0].id, 'not-a-preset'],
    })

    const state = useStore.getState()
    expect(restored).toBe(true)
    expect(state.dismissedPresetProviderIds).toEqual([providers[1].id])
    expect(state.dismissedPresetProfileIds).toEqual([profiles[1].id])
    expect(state.settings.customProviders).toEqual([expect.objectContaining({ id: providers[0].id })])
    expect(state.settings.profiles).toEqual(expect.arrayContaining([expect.objectContaining({ id: profiles[0].id })]))
  })
})

describe('agent conversation persistence', () => {
  beforeEach(async () => {
    await clearAgentConversations()
  })

  it.each(['其他页面新建会话', '其他页面追加轮次'])('旧页面导入纯画廊备份保留已落库的 Agent 历史：%s', async (mode) => {
    const prior = agentConversation({ id: 'shared-tab' })
    useStore.setState({ agentConversations: mode === '其他页面新建会话' ? [] : [prior] })
    await initStore()
    const round = { id: 'remote-round', index: 1, userMessageId: 'user', prompt: '另一页面的新回复', inputImageIds: [], outputTaskIds: [], status: 'done' as const, error: null, createdAt: 2, finishedAt: 3 }
    const remote = { ...prior, activeRoundId: round.id, updatedAt: 3, rounds: [round], messages: [{ id: 'user', role: 'user' as const, content: round.prompt, roundId: round.id, createdAt: 2 }] }
    await putAgentConversation(remote)
    expect(await importData(importFile({ version: 3, exportedAt: new Date().toISOString(), tasks: [task({ id: 'gallery-import' })] }), { importTasks: true, importConfig: false })).toBe(true)
    expect(await getAllAgentConversations()).toEqual([remote])
  })

  it('旧页面导出的 ZIP 包含另一页面已经写入数据库的会话', async () => {
    await clearTasks()
    await clearImages()
    useStore.setState({ tasks: [], agentConversations: [] })
    await initStore()
    const remote = agentConversation({ id: 'new-in-other-tab' })
    await putAgentConversation(remote)
    const saved = vi.spyOn(saveFileModule, 'saveFile').mockResolvedValue('export.zip')
    try {
      await exportData({ exportTasks: true, exportConfig: false })
      expect(saved).toHaveBeenCalledTimes(1)
      const blob = saved.mock.calls[0][0] as Blob
      const manifest = await readExportZipManifest(new Uint8Array(await blob.arrayBuffer()))
      expect(manifest.agentConversations).toEqual([remote])
    } finally {
      saved.mockRestore()
    }
  })

  it('旧页面修改会话标题时保留其他页面新增的会话和轮次', async () => {
    const local = agentConversation({ id: 'local-title' })
    useStore.setState({ agentConversations: [local] })
    await initStore()
    const round = { id: 'remote-round', index: 1, userMessageId: 'u', prompt: '远端轮次', inputImageIds: [], outputTaskIds: [], status: 'done' as const, error: null, createdAt: 3, finishedAt: 4 }
    await putAgentConversation({ ...local, rounds: [round] })
    await putAgentConversation(agentConversation({ id: 'remote-only' }))
    useStore.getState().renameAgentConversation(local.id, '改后的标题')
    await vi.waitFor(async () => {
      const rows = await getAllAgentConversations()
      expect(rows.find((row) => row.id === local.id)).toMatchObject({ title: '改后的标题', rounds: [round] })
      expect(rows.some((row) => row.id === 'remote-only')).toBe(true)
    })
  })

  it('网页刷新保留已写入但暂未关联任务的图片，明确删除任务和清空数据仍会删除文件', async () => {
    await clearTasks()
    await clearImages()
    const thumb = { id: 'pending-image', thumbnailDataUrl: imageB.dataUrl, width: 1, height: 1, thumbnailVersion: 2 }
    await putImage({ id: thumb.id, dataUrl: imageA.dataUrl, createdAt: 1 })
    await putImageThumbnail(thumb)
    await putImage({ id: 'orphan', dataUrl: imageB.dataUrl, createdAt: 1 })
    useStore.setState({ tasks: [], appMode: 'gallery', inputImages: [], maskDraft: null, galleryInputDraft: null, agentInputDrafts: {}, agentConversations: [] })
    await initStore()
    expect(await getImage(thumb.id)).toMatchObject({ dataUrl: imageA.dataUrl })
    expect(await getStoredImageThumbnail(thumb.id)).toEqual(thumb)
    const generated = task({ outputImages: [thumb.id] })
    await putDbTask(generated)
    await initStore()
    await removeTask(useStore.getState().tasks[0])
    expect(await getImage(thumb.id)).toBeUndefined()
    expect(await getStoredImageThumbnail(thumb.id)).toBeUndefined()
    expect(await getImage('orphan')).toBeDefined()
    await clearData({ clearTasks: true, clearConfig: false })
    expect(await getAllImageIds()).toEqual([])
  })

  it('桌面端启动清理保留非活动分支的消息参考图、遮罩、任务原图及各类草稿，只删除无引用图片', async ({ onTestFinished }) => {
    const desktop = vi.spyOn(platform, 'isTauri', 'get').mockReturnValue(true)
    onTestFinished(() => desktop.mockRestore())
    await clearTasks()
    await clearImages()
    const history = agentConversation({ activeRoundId: 'active', rounds: [
      { id: 'branch', index: 1, userMessageId: 'user', prompt: '分支改图', inputImageIds: ['branch-input'],
        maskTargetImageId: 'round-target', maskImageId: 'round-mask', outputTaskIds: [], status: 'error', error: '中断', createdAt: 1, finishedAt: 2 },
      { id: 'active', index: 2, userMessageId: 'current', prompt: '当前', inputImageIds: [], outputTaskIds: [], status: 'done', error: null, createdAt: 3, finishedAt: 4 },
    ], messages: [{ id: 'user', role: 'user', content: '历史素材', roundId: 'branch', inputImageIds: ['message-input'],
      maskTargetImageId: 'message-target', maskImageId: 'message-mask', createdAt: 1 }] })
    const ids = ['branch-input', 'round-target', 'round-mask', 'message-input', 'message-target', 'message-mask', 'upload', 'output',
      'original', 'task-mask', 'task-target', 'partial', 'gallery-draft', 'agent-draft', 'annotation', 'regeneration-target']
    for (const id of [...ids, 'orphan']) await putImage({ id, dataUrl: imageA.dataUrl, createdAt: 1 })
    await putDbTask(task({ inputImageIds: ['upload'], outputImages: ['output'], transparentOriginalImages: ['original'],
      maskImageId: 'task-mask', maskTargetImageId: 'task-target', streamPartialImageIds: ['partial'] }))
    const draft = { prompt: '', maskDraft: null, maskEditorImageId: null, updatedAt: Date.now() }
    useStore.setState({ appMode: 'gallery', tasks: [], inputImages: [], agentConversations: [], activeAgentConversationId: history.id,
      galleryInputDraft: { ...draft, inputImages: [{ id: 'gallery-draft', dataUrl: '' }] },
      agentInputDrafts: { [history.id]: { ...draft, inputImages: [{ id: 'agent-draft', dataUrl: '' }] } },
      imageRegeneration: { mode: 'edit', promptMode: 'original', prompt: '', count: 1, annotation: { image: { ...imageA, id: 'annotation' }, comments: [] },
        targets: [{ taskId: 'source', requestIndex: 0, imageId: 'regeneration-target' }] } })
    // 等上个测试启用的后台会话同步结束，再准备模拟重启的数据库记录。
    await new Promise((resolve) => setTimeout(resolve, 0))
    await putAgentConversation(history)
    await initStore()
    expect((await getAllImageIds()).sort()).toEqual(ids.sort())
    useStore.setState({ imageRegeneration: null })
  })

  it('启动清理排除读取任务期间其他页面新增的图片', async () => {
    await clearTasks()
    await clearImages()
    const readTasks = vi.mocked(getAllTasks).getMockImplementation()!
    vi.mocked(getAllTasks).mockImplementationOnce(async () => {
      const snapshot = await readTasks()
      await putImage({ id: 'other-tab', dataUrl: imageA.dataUrl, createdAt: Date.now() })
      await putDbTask(task({ outputImages: ['other-tab'] }))
      return snapshot
    })
    await initStore()
    expect((await getAllTasks())[0].outputImages).toEqual(['other-tab'])
    expect(await getImage('other-tab')).toMatchObject({ dataUrl: imageA.dataUrl })
  })

  it('启动清理无法枚举图片时仍恢复历史任务和草稿', async () => {
    await clearTasks()
    await clearImages()
    const source = task({ outputImages: ['saved-output'] })
    await putDbTask(source)
    await putImage({ id: 'saved-output', dataUrl: imageA.dataUrl })
    await putImage({ id: 'saved-draft', dataUrl: imageB.dataUrl })
    vi.mocked(getAllImageIds).mockRejectedValueOnce(new Error('索引读取失败'))
    useStore.setState({ appMode: 'gallery', tasks: [], inputImages: [{ id: 'saved-draft', dataUrl: '' }], galleryInputDraft: null })
    await initStore()
    expect(useStore.getState().tasks[0].outputImages).toEqual(['saved-output'])
    expect(useStore.getState().inputImages).toEqual([{ id: 'saved-draft', dataUrl: imageB.dataUrl }])
    expect(await getAllImageIds()).toEqual(['saved-output', 'saved-draft'])
  })

  it('桌面端启动清理期间刚被草稿引用的原图和缩略图均可恢复', async ({ onTestFinished }) => {
    const desktop = vi.spyOn(platform, 'isTauri', 'get').mockReturnValue(true)
    onTestFinished(() => desktop.mockRestore())
    await clearTasks()
    await clearImages()
    const thumb = { id: 'late-draft', thumbnailDataUrl: 'data:image/webp;base64,thumb', width: 1, height: 1, thumbnailVersion: 2 }
    await putImage({ id: thumb.id, dataUrl: imageA.dataUrl, createdAt: 1 })
    await putImageThumbnail(thumb)
    const removeImage = vi.mocked(deleteDbImage).getMockImplementation()!
    vi.mocked(deleteDbImage).mockImplementationOnce(async (id) => {
      await removeImage(id)
      useStore.getState().setInputImages([{ id, dataUrl: imageA.dataUrl }])
    })
    useStore.setState({ appMode: 'gallery', inputImages: [], galleryInputDraft: null, agentConversations: [], agentInputDrafts: {} })
    await initStore()
    expect(await getImage(thumb.id)).toMatchObject({ dataUrl: imageA.dataUrl })
    expect(await getStoredImageThumbnail(thumb.id)).toEqual(thumb)
    expect(useStore.getState().inputImages.map((image) => image.id)).toEqual([thumb.id])
  })

  it('omits agent conversations from localStorage state', () => {
    const conversation = agentConversation({
      rounds: [{
        id: 'round-a',
        index: 1,
        parentRoundId: null,
        userMessageId: 'user-a',
        assistantMessageId: 'assistant-a',
        prompt: '画一张图',
        inputImageIds: [],
        outputTaskIds: ['task-a'],
        responseOutput: [
          { type: 'message', content: [{ type: 'output_text', text: '已生成图片。' }] },
          { type: 'image_generation_call', id: 'image-call-a', result: 'large-base64-a' },
          { type: 'image_generation_call', id: 'image-call-b', result: { b64_json: 'large-base64-b', base64: 'large-base64-c', image: 'large-base64-d', data: 'large-base64-e' } },
        ],
        status: 'done',
        error: null,
        createdAt: 1,
        finishedAt: 2,
      }],
      messages: [
        { id: 'user-a', role: 'user', content: '画一张图', roundId: 'round-a', createdAt: 1 },
        { id: 'assistant-a', role: 'assistant', content: '已生成图片。', roundId: 'round-a', outputTaskIds: ['task-a'], createdAt: 2 },
      ],
    })
    useStore.setState({ agentConversations: [conversation] })

    const persisted = getPersistedState(useStore.getState())
    const serializedPersisted = JSON.stringify(persisted)

    expect('agentConversations' in persisted).toBe(false)
    expect(serializedPersisted).not.toContain('image_generation_call')
    expect(serializedPersisted).not.toContain('large-base64')
    expect(JSON.stringify(useStore.getState().agentConversations)).toContain('large-base64-a')
  })

  it('loads agent conversations from IndexedDB and migrates legacy localStorage conversations', async () => {
    const storedConversation = agentConversation({ id: 'stored-conversation', createdAt: 1, updatedAt: 1 })
    const legacyConversation = agentConversation({ id: 'legacy-conversation', createdAt: 2, updatedAt: 2 })
    useStore.setState({ agentConversations: [legacyConversation], activeAgentConversationId: legacyConversation.id })
    await new Promise((resolve) => setTimeout(resolve, 0))
    await putAgentConversation(storedConversation)

    await initStore()

    const state = useStore.getState()
    const stored = await getAllAgentConversations()
    expect(state.agentConversations.map((conversation) => conversation.id)).toEqual(['stored-conversation', 'legacy-conversation'])
    expect(state.activeAgentConversationId).toBe('legacy-conversation')
    expect(stored.map((conversation) => conversation.id)).toEqual(['stored-conversation', 'legacy-conversation'])
  })

  it('strips generated image payloads from legacy task raw payloads during startup migration', async () => {
    await putDbTask(task({
      id: 'legacy-task',
      outputImages: ['image-live'],
      rawResponsePayload: JSON.stringify({
        output: [{ type: 'image_generation_call', id: 'image-call-a', result: 'legacy-task-base64' }],
      }),
    }))

    await initStore()

    const storedTasks = await getAllTasks()
    const serializedStoredTasks = JSON.stringify(storedTasks)
    expect(serializedStoredTasks).toContain('image_generation_call')
    expect(serializedStoredTasks).not.toContain('legacy-task-base64')
  })

  it('keeps agent conversations created while initStore is loading', async () => {
    const legacyConversation = agentConversation({ id: 'legacy-conversation', createdAt: 1, updatedAt: 1 })
    const earlyConversation = agentConversation({ id: 'early-conversation', createdAt: 2, updatedAt: 2 })
    useStore.setState({ agentConversations: [legacyConversation], activeAgentConversationId: legacyConversation.id })

    const initPromise = initStore()
    useStore.setState({ agentConversations: [legacyConversation, earlyConversation], activeAgentConversationId: earlyConversation.id })
    await initPromise

    const state = useStore.getState()
    const stored = await getAllAgentConversations()
    expect(state.agentConversations.map((conversation) => conversation.id)).toEqual(['legacy-conversation', 'early-conversation'])
    expect(state.activeAgentConversationId).toBe('early-conversation')
    expect(stored.map((conversation) => conversation.id)).toEqual(['legacy-conversation', 'early-conversation'])
  })

  it('restores active conversation and draft when localStorage no longer stores conversations', async () => {
    const storedConversation = agentConversation({ id: 'stored-conversation', createdAt: 1, updatedAt: 1 })
    useStore.setState({
      appMode: 'agent',
      agentConversations: [],
      activeAgentConversationId: storedConversation.id,
      agentInputDrafts: {
        [storedConversation.id]: {
          prompt: '未发送草稿',
          inputImages: [],
          maskDraft: null,
          maskEditorImageId: null,
          updatedAt: Date.now(),
        },
      },
      prompt: '',
      inputImages: [],
      maskDraft: null,
      maskEditorImageId: null,
    })
    await putAgentConversation(storedConversation)

    await initStore()

    const state = useStore.getState()
    expect(state.agentConversations.map((conversation) => conversation.id)).toEqual(['stored-conversation'])
    expect(state.activeAgentConversationId).toBe('stored-conversation')
    expect(state.agentInputDrafts['stored-conversation']?.prompt).toBe('未发送草稿')
    expect(state.prompt).toBe('未发送草稿')
  })

  it('clears masks and renumbers mentions when startup cannot restore a draft image', async () => {
    await clearTasks()
    await clearImages()
    await clearAgentConversations()
    const conversation = agentConversation({ id: 'restore-conversation' })
    await putAgentConversation(conversation)
    await putImage(imageB)
    useStore.setState({
      settings: { ...DEFAULT_SETTINGS },
      appMode: 'agent',
      tasks: [],
      agentConversations: [conversation],
      activeAgentConversationId: conversation.id,
      agentInputDrafts: {
        [conversation.id]: {
          prompt: `保留 ${getSelectedImageMentionLabel(1)}，缺失 ${getSelectedImageMentionLabel(0)}`,
          inputImages: [
            { id: imageA.id, dataUrl: '' },
            { id: imageB.id, dataUrl: '' },
          ],
          maskDraft: {
            targetImageId: imageA.id,
            maskDataUrl: 'data:image/png;base64,mask',
            updatedAt: 1,
          },
          maskEditorImageId: imageA.id,
          updatedAt: 2,
        },
      },
      galleryInputDraft: null,
      prompt: '',
      inputImages: [],
      maskDraft: null,
      maskEditorImageId: null,
    })

    await initStore()

    const state = useStore.getState()
    const expectedPrompt = `保留 ${getSelectedImageMentionLabel(0)}，缺失 @已移除图片`
    expect(state.agentInputDrafts[conversation.id]).toMatchObject({
      prompt: expectedPrompt,
      inputImages: [imageB],
      maskDraft: null,
      maskEditorImageId: null,
      updatedAt: 2,
    })
    expect(state.prompt).toBe(expectedPrompt)
    expect(state.inputImages).toEqual([imageB])
    expect(state.maskDraft).toBeNull()
    expect(state.maskEditorImageId).toBeNull()
  })

  it('clears gallery masks and renumbers mentions when startup cannot restore a draft image', async () => {
    await clearTasks()
    await clearImages()
    await clearAgentConversations()
    await putImage(imageB)
    useStore.setState({
      settings: { ...DEFAULT_SETTINGS },
      appMode: 'gallery',
      tasks: [],
      agentConversations: [],
      activeAgentConversationId: null,
      agentInputDrafts: {},
      galleryInputDraft: {
        prompt: `保留 ${getSelectedImageMentionLabel(1)}，缺失 ${getSelectedImageMentionLabel(0)}`,
        inputImages: [
          { id: imageA.id, dataUrl: '' },
          { id: imageB.id, dataUrl: '' },
        ],
        maskDraft: {
          targetImageId: imageA.id,
          maskDataUrl: 'data:image/png;base64,mask',
          updatedAt: 1,
        },
        maskEditorImageId: imageA.id,
        updatedAt: 2,
      },
      prompt: '',
      inputImages: [],
      maskDraft: null,
      maskEditorImageId: null,
    })

    await initStore()

    const state = useStore.getState()
    const expectedPrompt = `保留 ${getSelectedImageMentionLabel(0)}，缺失 @已移除图片`
    expect(state.galleryInputDraft).toMatchObject({
      prompt: expectedPrompt,
      inputImages: [imageB],
      maskDraft: null,
      maskEditorImageId: null,
      updatedAt: 2,
    })
    expect(state.prompt).toBe(expectedPrompt)
    expect(state.inputImages).toEqual([imageB])
    expect(state.maskDraft).toBeNull()
    expect(state.maskEditorImageId).toBeNull()
  })

})

describe('fal task recovery', () => {
  beforeEach(async () => {
    await clearTasks()
    await clearImages()
    await clearAgentConversations()
    vi.mocked(getFalQueuedImageResult).mockReset().mockResolvedValue({ images: [], actualParams: {}, actualParamsList: [], revisedPrompts: [] })
    vi.mocked(callAgentResponsesApi).mockReset().mockResolvedValue({ text: '', images: [], outputItems: [], responseId: 'response-default' })
    vi.mocked(removeKeyedBackgroundFromDataUrl).mockReset().mockImplementation(async (dataUrl) => `transparent:${dataUrl}`)
    const falProfile = createDefaultFalProfile({ id: 'fal-profile', apiKey: 'fal-key' })
    useStore.setState({
      settings: normalizeSettings({
        ...DEFAULT_SETTINGS,
        profiles: [falProfile],
        agentProfiles: undefined,
        activeProfileId: falProfile.id,
      }),
      tasks: [],
      inputImages: [],
      galleryInputDraft: null,
      agentConversations: [],
      showToast: vi.fn(),
    })
  })

  it('异步恢复收到损坏最终图片时停止恢复并记录错误', async () => {
    const falTask = task({
      apiProvider: 'fal', apiProfileId: 'fal-profile', status: 'error', falRecoverable: true,
      falRequestId: 'broken-fal', falEndpoint: 'fal-endpoint', outputImages: [],
    })
    await putDbTask(falTask)
    vi.mocked(getFalQueuedImageResult).mockResolvedValueOnce({ images: [invalidImageDataUrl] })
    await initStore()
    await vi.waitFor(() => expect(useStore.getState().tasks[0]?.falRecoverable).toBe(false))
    expect(useStore.getState().tasks[0]).toMatchObject({ status: 'error', error: expect.stringContaining('解码'), outputImages: [] })
    expect(await getAllImageIds()).toEqual([])
  })

  it.each([true, false])('打开工作台按页面锁恢复正在生成的 Agent 轮次和图片，存活=%s', async (alive) => {
    const owner = 'gpt-image-playground:gallery-owner:other-tab'
    const storedTask = task({ id: 'owned-task', sourceMode: 'agent', status: 'running', galleryOwnerId: owner, agentConversationId: 'other', agentRoundId: 'r' })
    const history = agentConversation({ id: 'other', rounds: [{
      id: 'r', index: 1, userMessageId: 'u', prompt: '原提示', inputImageIds: [], outputTaskIds: [storedTask.id],
      status: 'running', error: null, createdAt: 1, finishedAt: null, generationOwnerId: owner,
    }], messages: [{ id: 'u', role: 'user', content: '原提示', roundId: 'r', createdAt: 1 }] })
    await putDbTask(storedTask)
    await putAgentConversation(history)
    vi.stubGlobal('window', { navigator: { locks: { query: async () => ({ held: alive ? [{ name: owner }] : [] }) } } })
    try {
      await initStore()
      const current = useStore.getState().agentConversations.find((item) => item.id === history.id)!
      expect(current.rounds[0].status).toBe(alive ? 'running' : 'error')
      expect(current.messages).toMatchObject(history.messages)
      expect(useStore.getState().tasks[0].status).toBe(alive ? 'running' : 'error')
      if (alive) {
        stopAgentResponse(history.id)
        expect(useStore.getState().agentConversations.find((item) => item.id === history.id)?.rounds[0].status).toBe('running')
        expect(await getAllAgentConversations()).toEqual([history])
        expect(await getAllTasks()).toEqual([storedTask])
        const unchanged = useStore.getState()
        await refreshObservedGenerations()
        expect(useStore.getState()).toBe(unchanged)
        const newImage = task({ id: 'new-image', outputImages: ['saved'], status: 'done' })
        const unrelated = task({ id: 'outside-observed', status: 'done' })
        await putAgentConversation({
          ...history, rounds: [{ ...history.rounds[0], status: 'done', outputTaskIds: [storedTask.id, newImage.id] }],
          messages: [...history.messages, { id: 'answer', role: 'assistant', content: '已保存的回复', roundId: 'r', createdAt: 3 }],
        })
        await putDbTask({ ...storedTask, status: 'done' })
        await putDbTask(newImage)
        await putDbTask(unrelated)
        useStore.setState({ prompt: '观察页正在编辑的草稿' })
        vi.mocked(putDbTask).mockClear()
        vi.mocked(applyAgentConversationChanges).mockClear()
        expect(hasObservedGenerations(useStore.getState())).toBe(true)
        await refreshObservedGenerations()
        const messages = useStore.getState().agentConversations[0].messages
        expect(messages[messages.length - 1].content).toBe('已保存的回复')
        expect(useStore.getState().tasks.map((item) => item.id)).toEqual([newImage.id, storedTask.id])
        expect(useStore.getState().prompt).toBe('观察页正在编辑的草稿')
        expect(hasObservedGenerations(useStore.getState())).toBe(false)
        expect(putDbTask).not.toHaveBeenCalled()
        expect(applyAgentConversationChanges).not.toHaveBeenCalled()
        vi.mocked(readObservedGenerations).mockClear()
        await refreshObservedGenerations()
        expect(readObservedGenerations).not.toHaveBeenCalled()
      }
      expect(callAgentResponsesApi).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('启动读取 running 后原页完成并释放锁时保留最新图片、消息及轮次状态', async () => {
    const owner = 'gpt-image-playground:gallery-owner:finishing'
    const running = task({ id: 'finishing', status: 'running', galleryOwnerId: owner, sourceMode: 'agent' })
    const history = agentConversation({ rounds: [{
      id: 'r', index: 1, userMessageId: 'u', prompt: '即将完成', inputImageIds: [], outputTaskIds: [running.id],
      status: 'running', generationOwnerId: owner, error: null, createdAt: 1, finishedAt: null,
    }], messages: [{ id: 'u', roundId: 'r', role: 'user', content: '问题', createdAt: 1 }] })
    await putDbTask(running)
    await putAgentConversation(history)
    vi.stubGlobal('window', { navigator: { locks: { query: async () => {
      await putDbTask({ ...running, status: 'done', outputImages: ['saved-id'] })
      await putAgentConversation({ ...history, rounds: [{ ...history.rounds[0], status: 'done' }],
        messages: [...history.messages, { id: 'a', roundId: 'r', role: 'assistant', content: '最终回复', createdAt: 2 }] })
      return { held: [] }
    } } } })
    try {
      await initStore()
      expect((await getAllTasks())[0]).toMatchObject({ status: 'done', outputImages: ['saved-id'] })
      expect(useStore.getState().tasks[0]).toMatchObject({ status: 'done', outputImages: ['saved-id'] })
      expect(useStore.getState().agentConversations[0].rounds[0].status).toBe('done')
      expect(useStore.getState().agentConversations[0].messages[1].content).toBe('最终回复')
    } finally { vi.unstubAllGlobals() }
  })

  it('applies transparent post-processing when a fal task recovers', async () => {
    const falTask = task({
      id: 'fal-transparent-task',
      apiProvider: 'fal',
      apiProfileId: 'fal-profile',
      apiProfileName: 'fal',
      apiModel: 'fal-model',
      params: {
        ...DEFAULT_PARAMS,
        output_format: 'png',
        transparent_output: true,
      },
      transparentOutput: true,
      transparentPrompt: 'transparent:prompt',
      status: 'error',
      error: '连接已断开，等待自动恢复',
      falRequestId: 'fal-request-id',
      falEndpoint: 'fal-endpoint',
      falRecoverable: true,
      finishedAt: null,
      elapsed: null,
    })
    await putDbTask(falTask)
    vi.mocked(getFalQueuedImageResult).mockResolvedValueOnce({
      images: ['data:image/png;base64,fal-recovered'],
      actualParams: { output_format: 'png' },
      actualParamsList: [{ output_format: 'png' }],
      revisedPrompts: [],
    })

    await initStore()
    await vi.waitFor(() => {
      expect(useStore.getState().tasks.find((item) => item.id === falTask.id)).toMatchObject({ status: 'done', falRecoverable: false })
    })

    expect(removeKeyedBackgroundFromDataUrl).toHaveBeenCalledWith('data:image/png;base64,fal-recovered')
    const recovered = useStore.getState().tasks.find((item) => item.id === falTask.id)
    expect(recovered).toMatchObject({
      status: 'done',
      falRecoverable: false,
      transparentOutput: true,
    })
    expect(recovered?.transparentOriginalImages).toHaveLength(1)
    const outputImage = await getImage(recovered!.outputImages[0])
    const originalImage = await getImage(recovered!.transparentOriginalImages![0])
    expect(outputImage?.dataUrl).toBe('transparent:data:image/png;base64,fal-recovered')
    expect(originalImage?.dataUrl).toBe('data:image/png;base64,fal-recovered')
  })

  it('deletes a normalized error round with an in-flight recoverable task without reviving it', async () => {
    const agentTask = task({
      id: 'agent-restart-task',
      apiProvider: 'fal',
      apiProfileId: 'fal-profile',
      apiProfileName: 'fal',
      apiModel: 'fal-model',
      status: 'error',
      error: '等待自动恢复',
      falRequestId: 'restart-request-id',
      falEndpoint: 'fal-endpoint',
      falRecoverable: true,
      sourceMode: 'agent',
      agentConversationId: 'conversation-a',
      agentRoundId: 'round-a',
      agentMessageId: 'assistant-a',
    })
    const conversation = agentConversation({
      id: 'conversation-a',
      activeRoundId: 'round-a',
      rounds: [{
        id: 'round-a',
        index: 1,
        parentRoundId: null,
        userMessageId: 'user-a',
        assistantMessageId: 'assistant-a',
        prompt: '重启恢复',
        inputImageIds: [],
        outputTaskIds: [agentTask.id],
        status: 'running',
        error: null,
        createdAt: 1,
        finishedAt: null,
      }],
      messages: [
        { id: 'user-a', role: 'user', content: '重启恢复', roundId: 'round-a', createdAt: 1 },
        { id: 'assistant-a', role: 'assistant', content: '', roundId: 'round-a', outputTaskIds: [agentTask.id], createdAt: 2 },
      ],
    })
    const recovery = deferred<Awaited<ReturnType<typeof getFalQueuedImageResult>>>()
    vi.mocked(getFalQueuedImageResult).mockImplementationOnce(() => recovery.promise)
    await putDbTask(agentTask)
    await putAgentConversation(conversation)

    await initStore()
    await vi.waitFor(() => expect(getFalQueuedImageResult).toHaveBeenCalledTimes(1))
    expect(useStore.getState().agentConversations[0].rounds[0]).toMatchObject({
      status: 'error',
      error: '上次请求已中断',
    })

    const result = await useStore.getState().deleteAgentRound('conversation-a', 'round-a')

    expect(result).toBe('deleted')
    expect(useStore.getState().tasks).toEqual([])
    expect(useStore.getState().agentConversations[0].rounds).toEqual([])
    expect(useStore.getState().agentConversations[0].messages).toEqual([])

    recovery.resolve({
      images: ['data:image/png;base64,late-recovery'],
      actualParams: {},
      actualParamsList: [{}],
      revisedPrompts: [],
    })
    await recovery.promise
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(useStore.getState().tasks).toEqual([])
    expect(useStore.getState().agentConversations[0].rounds).toEqual([])
    expect(useStore.getState().agentConversations[0].messages).toEqual([])
    expect(await getAllImageIds()).toEqual([])
  })

  it('continues an Agent round after all fal image tasks recover', async () => {
    const textProfile = createDefaultOpenAIProfile({ id: 'agent-text-profile', apiKey: 'text-key', apiMode: 'responses' })
    const imageProfile = createDefaultFalProfile({ id: 'fal-profile', apiKey: 'fal-key' })
    const agentTask = task({
      id: 'agent-fal-task',
      prompt: '画一只猫',
      apiProvider: 'fal',
      apiProfileId: imageProfile.id,
      apiProfileName: imageProfile.name,
      apiModel: imageProfile.model,
      status: 'error',
      error: '与 fal.ai 的连接已断开，之后会继续查询任务结果。',
      falRequestId: 'fal-request-id',
      falEndpoint: 'fal-endpoint',
      falRecoverable: true,
      sourceMode: 'agent',
      agentConversationId: 'conversation-a',
      agentRoundId: 'round-a',
      agentMessageId: 'assistant-a',
      agentToolCallId: 'tool-a',
      finishedAt: Date.now(),
      elapsed: 10,
    })
    const conversation = agentConversation({
      id: 'conversation-a',
      activeRoundId: 'round-a',
      rounds: [{
        id: 'round-a',
        index: 1,
        parentRoundId: null,
        userMessageId: 'user-a',
        assistantMessageId: 'assistant-a',
        prompt: '画一只猫',
        inputImageIds: [],
        outputTaskIds: [agentTask.id],
        responseOutput: [{ type: 'function_call', name: 'generate_image', call_id: 'tool-a', arguments: JSON.stringify({ id: 'cat', prompt: '画一只猫' }) }],
        status: 'running',
        error: null,
        createdAt: 1,
        finishedAt: null,
      }],
      messages: [
        { id: 'user-a', role: 'user', content: '画一只猫', roundId: 'round-a', createdAt: 1 },
        { id: 'assistant-a', role: 'assistant', content: '', roundId: 'round-a', outputTaskIds: [agentTask.id], createdAt: 2 },
      ],
    })
    vi.mocked(getFalQueuedImageResult).mockResolvedValue({
      images: ['data:image/png;base64,agent-recovered'],
      actualParams: {},
      actualParamsList: [{}],
      revisedPrompts: [],
    })
    const continuation = deferred<Awaited<ReturnType<typeof callAgentResponsesApi>>>()
    vi.mocked(callAgentResponsesApi).mockImplementationOnce(() => continuation.promise)
    useStore.setState({
      settings: normalizeSettings({
        ...DEFAULT_SETTINGS,
        profiles: [textProfile, imageProfile],
        agentProfiles: undefined,
        activeProfileId: textProfile.id,
        agentApiConfigMode: 'hybrid',
        agentTextProfileId: textProfile.id,
        agentImageProfileId: imageProfile.id,
      }),
      tasks: [],
      agentConversations: [],
      activeAgentConversationId: conversation.id,
      showToast: vi.fn(),
    })
    await putDbTask(agentTask)
    await putAgentConversation(conversation)

    await initStore()
    await vi.waitFor(() => expect(callAgentResponsesApi).toHaveBeenCalledTimes(1))
    expect(useStore.getState().agentConversations[0].rounds[0]).toMatchObject({ status: 'running', error: null })
    expect(await useStore.getState().deleteAgentRound(conversation.id, 'round-a')).toBe('running')
    continuation.resolve({
      text: '已完成。',
      images: [],
      outputItems: [{ type: 'message', content: [{ type: 'output_text', text: '已完成。' }] }],
      responseId: 'response-done',
    })
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0]?.rounds[0]?.status).toBe('done'))

    const recoveredTask = useStore.getState().tasks.find((item) => item.id === agentTask.id)
    expect(recoveredTask).toMatchObject({ status: 'done', falRecoverable: false })
    expect(callAgentResponsesApi).toHaveBeenCalledTimes(1)
    const agentInputJson = JSON.stringify(vi.mocked(callAgentResponsesApi).mock.calls[0][0].input)
    expect(agentInputJson).toContain('function_call_output')
    expect(agentInputJson).toContain('\\"status\\":\\"done\\"')
    const round = useStore.getState().agentConversations[0].rounds[0]
    expect(round).toMatchObject({ status: 'done', error: null, responseId: 'response-done' })
    expect(round.responseOutput).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'function_call_output', call_id: 'tool-a' }),
    ]))
  })

  it('records recovered Agent tool failures without continuing the Agent round', async () => {
    const textProfile = createDefaultOpenAIProfile({ id: 'agent-text-profile', apiKey: 'text-key', apiMode: 'responses' })
    const imageProfile = createDefaultFalProfile({ id: 'fal-profile', apiKey: 'fal-key' })
    const agentTask = task({
      id: 'agent-fal-task',
      prompt: '画一只猫',
      apiProvider: 'fal',
      apiProfileId: imageProfile.id,
      apiProfileName: imageProfile.name,
      apiModel: imageProfile.model,
      status: 'error',
      error: '与 fal.ai 的连接已断开，之后会继续查询任务结果。',
      falRequestId: 'fal-request-id',
      falEndpoint: 'fal-endpoint',
      falRecoverable: true,
      sourceMode: 'agent',
      agentConversationId: 'conversation-a',
      agentRoundId: 'round-a',
      agentMessageId: 'assistant-a',
      agentToolCallId: 'tool-a',
      finishedAt: Date.now(),
      elapsed: 10,
    })
    const conversation = agentConversation({
      id: 'conversation-a',
      activeRoundId: 'round-a',
      rounds: [{
        id: 'round-a',
        index: 1,
        parentRoundId: null,
        userMessageId: 'user-a',
        assistantMessageId: 'assistant-a',
        prompt: '画一只猫',
        inputImageIds: [],
        outputTaskIds: [agentTask.id],
        responseOutput: [{ type: 'function_call', name: 'generate_image', call_id: 'tool-a', arguments: JSON.stringify({ id: 'cat', prompt: '画一只猫' }) }],
        status: 'running',
        error: null,
        createdAt: 1,
        finishedAt: null,
      }],
      messages: [
        { id: 'user-a', role: 'user', content: '画一只猫', roundId: 'round-a', createdAt: 1 },
        { id: 'assistant-a', role: 'assistant', content: '', roundId: 'round-a', outputTaskIds: [agentTask.id], createdAt: 2 },
      ],
    })
    vi.mocked(getFalQueuedImageResult).mockRejectedValueOnce(new Error('quota exceeded'))
    useStore.setState({
      settings: normalizeSettings({
        ...DEFAULT_SETTINGS,
        profiles: [textProfile, imageProfile],
        agentProfiles: undefined,
        activeProfileId: textProfile.id,
        agentApiConfigMode: 'hybrid',
        agentTextProfileId: textProfile.id,
        agentImageProfileId: imageProfile.id,
      }),
      tasks: [],
      agentConversations: [],
      activeAgentConversationId: 'conversation-a',
      showToast: vi.fn(),
    })
    await putDbTask(agentTask)
    await putAgentConversation(conversation)

    await initStore()
    await vi.waitFor(() => {
      expect(useStore.getState().agentConversations[0]?.rounds[0]).toMatchObject({ status: 'error', error: 'quota exceeded' })
    })

    expect(callAgentResponsesApi).not.toHaveBeenCalled()
    const failedTask = useStore.getState().tasks.find((item) => item.id === agentTask.id)
    expect(failedTask).toMatchObject({ status: 'error', error: 'quota exceeded', falRecoverable: false })
    const round = useStore.getState().agentConversations[0].rounds[0]
    expect(round).toMatchObject({ status: 'error', error: 'quota exceeded' })
    const toolOutput = round.responseOutput?.find((item) => item.type === 'function_call_output')
    expect(toolOutput).toMatchObject({ call_id: 'tool-a' })
    expect(toolOutput?.output).toContain('"status":"error"')
    expect(toolOutput?.output).toContain('quota exceeded')
  })

  it('does not call Agent again when recovered tasks already reached the tool limit', async () => {
    const textProfile = createDefaultOpenAIProfile({ id: 'agent-text-profile', apiKey: 'text-key', apiMode: 'responses' })
    const imageProfile = createDefaultFalProfile({ id: 'fal-profile', apiKey: 'fal-key' })
    const agentTask = task({
      id: 'agent-fal-task',
      prompt: '画一只猫',
      apiProvider: 'fal',
      apiProfileId: imageProfile.id,
      apiProfileName: imageProfile.name,
      apiModel: imageProfile.model,
      status: 'error',
      error: '与 fal.ai 的连接已断开，之后会继续查询任务结果。',
      falRequestId: 'limit-request-id',
      falEndpoint: 'fal-endpoint',
      falRecoverable: true,
      sourceMode: 'agent',
      agentConversationId: 'conversation-a',
      agentRoundId: 'round-a',
      agentMessageId: 'assistant-a',
      agentToolCallId: 'tool-a',
      finishedAt: Date.now(),
      elapsed: 10,
    })
    const conversation = agentConversation({
      id: 'conversation-a',
      activeRoundId: 'round-a',
      rounds: [{
        id: 'round-a',
        index: 1,
        parentRoundId: null,
        userMessageId: 'user-a',
        assistantMessageId: 'assistant-a',
        prompt: '画一只猫',
        inputImageIds: [],
        outputTaskIds: [agentTask.id],
        responseOutput: [{ type: 'function_call', name: 'generate_image', call_id: 'tool-a', arguments: JSON.stringify({ id: 'cat', prompt: '画一只猫' }) }],
        status: 'running',
        error: null,
        createdAt: 1,
        finishedAt: null,
      }],
      messages: [
        { id: 'user-a', role: 'user', content: '画一只猫', roundId: 'round-a', createdAt: 1 },
        { id: 'assistant-a', role: 'assistant', content: '', roundId: 'round-a', outputTaskIds: [agentTask.id], createdAt: 2 },
      ],
    })
    vi.mocked(getFalQueuedImageResult).mockResolvedValueOnce({
      images: ['data:image/png;base64,agent-recovered-limit'],
      actualParams: {},
      actualParamsList: [{}],
      revisedPrompts: [],
    })
    useStore.setState({
      settings: normalizeSettings({
        ...DEFAULT_SETTINGS,
        profiles: [textProfile, imageProfile],
        agentProfiles: undefined,
        activeProfileId: textProfile.id,
        agentApiConfigMode: 'hybrid',
        agentTextProfileId: textProfile.id,
        agentImageProfileId: imageProfile.id,
        agentMaxToolRounds: 1,
      }),
      tasks: [],
      agentConversations: [],
      activeAgentConversationId: conversation.id,
      showToast: vi.fn(),
    })
    await putDbTask(agentTask)
    await putAgentConversation(conversation)

    await initStore()
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0]?.rounds[0]?.status).toBe('done'))

    expect(callAgentResponsesApi).not.toHaveBeenCalled()
    const round = useStore.getState().agentConversations[0].rounds[0]
    expect(round).toMatchObject({ status: 'done', error: null })
    expect(useStore.getState().agentConversations[0].messages.find((message) => message.id === 'assistant-a')?.content).toContain('已达到最大工具调用次数（1）')
  })

  it('does not continue a stopped Agent round when a recoverable fal task later completes', async () => {
    const textProfile = createDefaultOpenAIProfile({ id: 'agent-text-profile', apiKey: 'text-key', apiMode: 'responses' })
    const imageProfile = createDefaultFalProfile({ id: 'fal-profile', apiKey: 'fal-key' })
    const agentTask = task({
      id: 'agent-fal-task',
      prompt: '画一只猫',
      apiProvider: 'fal',
      apiProfileId: imageProfile.id,
      apiProfileName: imageProfile.name,
      apiModel: imageProfile.model,
      status: 'error',
      error: '与 fal.ai 的连接已断开，之后会继续查询任务结果。',
      falRequestId: 'fal-request-id',
      falEndpoint: 'fal-endpoint',
      falRecoverable: true,
      sourceMode: 'agent',
      agentConversationId: 'conversation-a',
      agentRoundId: 'round-a',
      agentMessageId: 'assistant-a',
      agentToolCallId: 'tool-a',
      finishedAt: Date.now(),
      elapsed: 10,
    })
    const conversation = agentConversation({
      id: 'conversation-a',
      activeRoundId: 'round-a',
      rounds: [{
        id: 'round-a',
        index: 1,
        parentRoundId: null,
        userMessageId: 'user-a',
        assistantMessageId: 'assistant-a',
        prompt: '画一只猫',
        inputImageIds: [],
        outputTaskIds: [agentTask.id],
        responseOutput: [{ type: 'function_call', name: 'generate_image', call_id: 'tool-a', arguments: JSON.stringify({ id: 'cat', prompt: '画一只猫' }) }],
        status: 'error',
        error: '已停止生成。',
        createdAt: 1,
        finishedAt: 2,
      }],
      messages: [
        { id: 'user-a', role: 'user', content: '画一只猫', roundId: 'round-a', createdAt: 1 },
        { id: 'assistant-a', role: 'assistant', content: '已停止生成。', roundId: 'round-a', outputTaskIds: [agentTask.id], createdAt: 2 },
      ],
    })
    vi.mocked(getFalQueuedImageResult).mockResolvedValueOnce({
      images: ['data:image/png;base64,agent-recovered-after-stop'],
      actualParams: {},
      actualParamsList: [{}],
      revisedPrompts: [],
    })
    useStore.setState({
      settings: normalizeSettings({
        ...DEFAULT_SETTINGS,
        profiles: [textProfile, imageProfile],
        agentProfiles: undefined,
        activeProfileId: textProfile.id,
        agentApiConfigMode: 'hybrid',
        agentTextProfileId: textProfile.id,
        agentImageProfileId: imageProfile.id,
      }),
      tasks: [],
      agentConversations: [],
      activeAgentConversationId: 'conversation-a',
      showToast: vi.fn(),
    })
    await putDbTask(agentTask)
    await putAgentConversation(conversation)

    await initStore()
    await vi.waitFor(() => {
      expect(useStore.getState().tasks.find((item) => item.id === agentTask.id)).toMatchObject({ status: 'done', falRecoverable: false })
    })

    expect(callAgentResponsesApi).not.toHaveBeenCalled()
    expect(useStore.getState().tasks.find((item) => item.id === agentTask.id)).toMatchObject({ status: 'done', falRecoverable: false })
    expect(useStore.getState().agentConversations[0].rounds[0]).toMatchObject({ status: 'error', error: '已停止生成。' })
  })

  it('does not overwrite a stopped Agent task when an in-flight fal recovery completes', async () => {
    const agentTask = task({
      id: 'agent-fal-task',
      prompt: '画一只猫',
      apiProvider: 'fal',
      apiProfileId: 'fal-profile',
      apiProfileName: 'fal',
      apiModel: 'fal-model',
      status: 'error',
      error: '与 fal.ai 的连接已断开，之后会继续查询任务结果。',
      falRequestId: 'fal-request-id',
      falEndpoint: 'fal-endpoint',
      falRecoverable: true,
      sourceMode: 'agent',
      agentConversationId: 'conversation-a',
      agentRoundId: 'round-a',
      agentMessageId: 'assistant-a',
      agentToolCallId: 'tool-a',
      finishedAt: Date.now(),
      elapsed: 10,
    })
    const recovery = deferred<Awaited<ReturnType<typeof getFalQueuedImageResult>>>()
    vi.mocked(getFalQueuedImageResult).mockImplementationOnce(() => recovery.promise)
    const conversation = agentConversation({
      id: 'conversation-a',
      activeRoundId: 'round-a',
      rounds: [{
        id: 'round-a',
        index: 1,
        parentRoundId: null,
        userMessageId: 'user-a',
        assistantMessageId: 'assistant-a',
        prompt: '画一只猫',
        inputImageIds: [],
        outputTaskIds: [agentTask.id],
        status: 'running',
        error: null,
        createdAt: 1,
        finishedAt: null,
      }],
      messages: [
        { id: 'user-a', role: 'user', content: '画一只猫', roundId: 'round-a', createdAt: 1 },
        { id: 'assistant-a', role: 'assistant', content: '', roundId: 'round-a', outputTaskIds: [agentTask.id], createdAt: 2 },
      ],
    })
    useStore.setState({
      tasks: [],
      agentConversations: [],
      activeAgentConversationId: 'conversation-a',
      showToast: vi.fn(),
    })
    await putDbTask(agentTask)
    await putAgentConversation(conversation)

    await initStore()
    await vi.waitFor(() => expect(getFalQueuedImageResult).toHaveBeenCalledTimes(1))
    useStore.setState((state) => ({
      agentConversations: state.agentConversations.map((item) => item.id === 'conversation-a'
        ? { ...item, rounds: item.rounds.map((round) => round.id === 'round-a' ? { ...round, status: 'running', error: null } : round) }
        : item),
    }))
    stopAgentResponse('conversation-a')
    recovery.resolve({
      images: ['data:image/png;base64,should-not-write'],
      actualParams: {},
      actualParamsList: [{}],
      revisedPrompts: [],
    })
    await recovery.promise
    await vi.waitFor(() => {
      expect(useStore.getState().tasks[0]).toMatchObject({ status: 'error', error: '已停止生成。', falRecoverable: false })
    })

    expect(useStore.getState().tasks[0]).toMatchObject({
      status: 'error',
      error: '已停止生成。',
      falRecoverable: false,
      outputImages: [],
    })
  })

  it('clears recoverable Agent image tasks when stopping the Agent round', () => {
    const agentTask = task({
      id: 'agent-fal-task',
      status: 'error',
      error: '与 fal.ai 的连接已断开，之后会继续查询任务结果。',
      falRequestId: 'fal-request-id',
      falEndpoint: 'fal-endpoint',
      falRecoverable: true,
      sourceMode: 'agent',
      agentConversationId: 'conversation-a',
      agentRoundId: 'round-a',
      agentMessageId: 'assistant-a',
      agentToolCallId: 'tool-a',
    })
    useStore.setState({
      tasks: [agentTask],
      activeAgentConversationId: 'conversation-a',
      agentConversations: [agentConversation({
        id: 'conversation-a',
        activeRoundId: 'round-a',
        rounds: [{
          id: 'round-a',
          index: 1,
          parentRoundId: null,
          userMessageId: 'user-a',
          assistantMessageId: 'assistant-a',
          prompt: '画一只猫',
          inputImageIds: [],
          outputTaskIds: [agentTask.id],
          status: 'running',
          error: null,
          createdAt: 1,
          finishedAt: null,
        }],
        messages: [
          { id: 'user-a', role: 'user', content: '画一只猫', roundId: 'round-a', createdAt: 1 },
          { id: 'assistant-a', role: 'assistant', content: '', roundId: 'round-a', outputTaskIds: [agentTask.id], createdAt: 2 },
        ],
      })],
      showToast: vi.fn(),
    })

    stopAgentResponse('conversation-a')

    expect(useStore.getState().tasks[0]).toMatchObject({
      status: 'error',
      error: '已停止生成。',
      falRecoverable: false,
    })
    expect(useStore.getState().agentConversations[0].rounds[0]).toMatchObject({
      status: 'error',
      error: '已停止生成。',
    })
  })
})

describe('agent conversation creation', () => {
  beforeEach(() => {
    useStore.setState({
      agentConversations: [],
      activeAgentConversationId: null,
      agentSidebarCollapsed: false,
      agentEditingRoundId: null,
    })
  })

  it('refreshes the latest empty conversation instead of creating another one', () => {
    const olderEmpty = agentConversation({ id: 'older-empty', createdAt: 1_000, updatedAt: 1_000 })
    const latestEmpty = agentConversation({ id: 'latest-empty', createdAt: 2_000, updatedAt: 2_000 })
    const now = vi.spyOn(Date, 'now').mockReturnValue(3_000)
    useStore.setState({
      agentConversations: [olderEmpty, latestEmpty],
      activeAgentConversationId: olderEmpty.id,
      agentSidebarCollapsed: false,
      agentEditingRoundId: 'editing-round',
    })

    const id = useStore.getState().createAgentConversation()

    const state = useStore.getState()
    expect(id).toBe(latestEmpty.id)
    expect(state.activeAgentConversationId).toBe(latestEmpty.id)
    expect(state.agentConversations).toHaveLength(2)
    expect(state.agentConversations.find((item) => item.id === latestEmpty.id)).toMatchObject({
      createdAt: 3_000,
      updatedAt: 3_000,
    })
    expect(state.agentConversations.find((item) => item.id === olderEmpty.id)).toEqual(olderEmpty)
    expect(state.agentSidebarCollapsed).toBe(true)
    expect(state.agentEditingRoundId).toBeNull()
    now.mockRestore()
  })

  it('creates a new conversation when the latest conversation has messages', () => {
    const olderEmpty = agentConversation({ id: 'older-empty', createdAt: 1_000, updatedAt: 1_000 })
    const latestUsed = agentConversation({
      id: 'latest-used',
      activeRoundId: 'round-a',
      createdAt: 2_000,
      updatedAt: 2_000,
      rounds: [{
        id: 'round-a',
        index: 1,
        parentRoundId: null,
        userMessageId: 'message-a',
        prompt: 'prompt',
        inputImageIds: [],
        outputTaskIds: [],
        status: 'done',
        error: null,
        createdAt: 2_000,
        finishedAt: 2_000,
      }],
      messages: [{ id: 'message-a', role: 'user', content: 'prompt', roundId: 'round-a', createdAt: 2_000 }],
    })
    const now = vi.spyOn(Date, 'now').mockReturnValue(3_000)
    useStore.setState({ agentConversations: [olderEmpty, latestUsed], activeAgentConversationId: latestUsed.id })

    const id = useStore.getState().createAgentConversation()

    const state = useStore.getState()
    expect(id).not.toBe(olderEmpty.id)
    expect(id).not.toBe(latestUsed.id)
    expect(state.agentConversations).toHaveLength(3)
    expect(state.agentConversations[state.agentConversations.length - 1]).toMatchObject({ id, createdAt: 3_000, updatedAt: 3_000, messages: [], rounds: [] })
    expect(state.activeAgentConversationId).toBe(id)
    now.mockRestore()
  })
})

describe('agent round deletion', () => {
  it('renumbers later rounds and remaps image mentions after deleting a middle round', () => {
    const conversation = agentConversation({
      activeRoundId: 'round-3',
      rounds: [
        {
          id: 'round-1',
          index: 1,
          parentRoundId: null,
          userMessageId: 'user-1',
          assistantMessageId: 'assistant-1',
          prompt: '第一轮',
          inputImageIds: [],
          outputTaskIds: ['task-1'],
          status: 'done',
          error: null,
          createdAt: 1,
          finishedAt: 2,
        },
        {
          id: 'round-2',
          index: 2,
          parentRoundId: 'round-1',
          userMessageId: 'user-2',
          assistantMessageId: 'assistant-2',
          prompt: '第二轮',
          inputImageIds: [],
          outputTaskIds: ['task-2'],
          status: 'done',
          error: null,
          createdAt: 3,
          finishedAt: 4,
        },
        {
          id: 'round-3',
          index: 3,
          parentRoundId: 'round-2',
          userMessageId: 'user-3',
          assistantMessageId: 'assistant-3',
          prompt: '第三轮',
          inputImageIds: [],
          outputTaskIds: ['task-3'],
          status: 'done',
          error: null,
          createdAt: 5,
          finishedAt: 6,
        },
      ],
      messages: [
        { id: 'user-1', role: 'user', content: '第一轮', roundId: 'round-1', createdAt: 1 },
        { id: 'assistant-1', role: 'assistant', content: '完成', roundId: 'round-1', createdAt: 2 },
        { id: 'user-2', role: 'user', content: '第二轮', roundId: 'round-2', createdAt: 3 },
        { id: 'assistant-2', role: 'assistant', content: '完成', roundId: 'round-2', createdAt: 4 },
        { id: 'user-3', role: 'user', content: '参考 @第1轮图1、@第2轮图1、@第3轮图1', roundId: 'round-3', createdAt: 5 },
        { id: 'assistant-3', role: 'assistant', content: '完成', roundId: 'round-3', createdAt: 6 },
      ],
    })

    const deleted = deleteAgentRoundFromConversation(conversation, 'round-2', 10)

    expect(deleted.rounds.map((round) => ({ id: round.id, index: round.index, parentRoundId: round.parentRoundId }))).toEqual([
      { id: 'round-1', index: 1, parentRoundId: null },
      { id: 'round-3', index: 2, parentRoundId: 'round-1' },
    ])
    expect(deleted.messages.map((message) => message.id)).toEqual(['user-1', 'assistant-1', 'user-3', 'assistant-3'])
    expect(deleted.messages.find((message) => message.id === 'user-3')?.content).toBe('参考 @第1轮图1、@已删除轮次图1、@第2轮图1')
    expect(deleted.activeRoundId).toBe('round-3')
    expect(deleted.updatedAt).toBe(10)
  })

  it('can remap draft mentions using the old and new active paths after deletion', () => {
    const conversation = agentConversation({
      activeRoundId: 'round-3',
      rounds: [
        {
          id: 'round-1',
          index: 1,
          parentRoundId: null,
          userMessageId: 'user-1',
          prompt: '第一轮',
          inputImageIds: [],
          outputTaskIds: ['task-1'],
          status: 'done',
          error: null,
          createdAt: 1,
          finishedAt: 2,
        },
        {
          id: 'round-2',
          index: 2,
          parentRoundId: 'round-1',
          userMessageId: 'user-2',
          prompt: '第二轮',
          inputImageIds: [],
          outputTaskIds: ['task-2'],
          status: 'done',
          error: null,
          createdAt: 3,
          finishedAt: 4,
        },
        {
          id: 'round-3',
          index: 3,
          parentRoundId: 'round-2',
          userMessageId: 'user-3',
          prompt: '第三轮',
          inputImageIds: [],
          outputTaskIds: ['task-3'],
          status: 'done',
          error: null,
          createdAt: 5,
          finishedAt: 6,
        },
      ],
      messages: [],
    })
    const oldPath = getActiveAgentRounds(conversation)
    const deleted = deleteAgentRoundFromConversation(conversation, 'round-2', 10)
    const newPath = getActiveAgentRounds(deleted)

    expect(remapAgentRoundMentionsForPathChange('继续参考 @第1轮图1、@第2轮图1、@第3轮图1', oldPath, newPath))
      .toBe('继续参考 @第1轮图1、@已删除轮次图1、@第2轮图1')
  })

  it('deletes a round and tasks added after the confirmation snapshot from the latest state', async () => {
    const deleteRound = useStore.getState().deleteAgentRound
    const latestConversation = agentConversation({
      activeRoundId: 'round-3',
      rounds: [
        {
          id: 'round-1',
          index: 1,
          parentRoundId: null,
          userMessageId: 'user-1',
          prompt: '第一轮',
          inputImageIds: [],
          outputTaskIds: [],
          status: 'done',
          error: null,
          createdAt: 1,
          finishedAt: 2,
        },
        {
          id: 'round-2',
          index: 2,
          parentRoundId: 'round-1',
          userMessageId: 'user-2',
          prompt: '第二轮',
          inputImageIds: [],
          outputTaskIds: ['task-before-confirm'],
          status: 'done',
          error: null,
          createdAt: 3,
          finishedAt: 4,
        },
        {
          id: 'round-3',
          index: 3,
          parentRoundId: 'round-2',
          userMessageId: 'user-3',
          prompt: '第三轮',
          inputImageIds: [],
          outputTaskIds: [],
          status: 'done',
          error: null,
          createdAt: 5,
          finishedAt: 6,
        },
      ],
      messages: [
        { id: 'user-1', role: 'user', content: '第一轮', roundId: 'round-1', createdAt: 1 },
        { id: 'user-2', role: 'user', content: '第二轮', roundId: 'round-2', createdAt: 3 },
        { id: 'user-3', role: 'user', content: '保留 @第3轮图1', roundId: 'round-3', createdAt: 5 },
      ],
    })
    const unrelatedConversation = agentConversation({ id: 'conversation-b', title: '并发新增对话' })
    useStore.setState({
      appMode: 'agent',
      agentConversations: [latestConversation, unrelatedConversation],
      activeAgentConversationId: latestConversation.id,
      prompt: '继续参考 @第1轮图1、@第2轮图1、@第3轮图1',
      agentInputDrafts: {
        [latestConversation.id]: {
          prompt: '草稿参考 @第2轮图1 和 @第3轮图1',
          inputImages: [imageA],
          maskDraft: null,
          maskEditorImageId: null,
          updatedAt: 99,
        },
      },
      agentEditingRoundId: 'round-2',
      tasks: [
        task({ id: 'task-before-confirm', sourceMode: 'agent', agentConversationId: latestConversation.id, agentRoundId: 'round-2' }),
        task({ id: 'task-unrelated' }),
      ],
    })
    useStore.setState((state) => ({
      tasks: [
        task({ id: 'task-after-confirm', sourceMode: 'agent', agentConversationId: latestConversation.id, agentRoundId: 'round-2' }),
        ...state.tasks,
      ],
    }))

    const result = await deleteRound(latestConversation.id, 'round-2')

    const state = useStore.getState()
    const updated = state.agentConversations.find((item) => item.id === latestConversation.id)!
    expect(updated.rounds.map((round) => ({ id: round.id, index: round.index, parentRoundId: round.parentRoundId }))).toEqual([
      { id: 'round-1', index: 1, parentRoundId: null },
      { id: 'round-3', index: 2, parentRoundId: 'round-1' },
    ])
    expect(updated.activeRoundId).toBe('round-3')
    expect(updated.messages.map((message) => message.id)).toEqual(['user-1', 'user-3'])
    expect(updated.messages.find((message) => message.id === 'user-3')?.content).toBe('保留 @第2轮图1')
    expect(state.prompt).toBe('继续参考 @第1轮图1、@已删除轮次图1、@第2轮图1')
    expect(state.agentInputDrafts[latestConversation.id]).toMatchObject({
      prompt: '草稿参考 @已删除轮次图1 和 @第2轮图1',
      inputImages: [imageA],
      updatedAt: 99,
    })
    expect(state.agentConversations.find((item) => item.id === unrelatedConversation.id)).toBe(unrelatedConversation)
    expect(state.activeAgentConversationId).toBe(latestConversation.id)
    expect(state.agentEditingRoundId).toBeNull()
    expect(state.tasks.map((item) => item.id)).toEqual(['task-unrelated'])
    expect(result).toBe('deleted')
  })

  it('deletes an assistant message using latest associations and cleans mismatched references', async () => {
    const deleteAssistantMessage = useStore.getState().deleteAgentAssistantMessage
    const now = vi.spyOn(Date, 'now').mockReturnValue(20)
    const latestConversation = agentConversation({
      activeRoundId: 'round-2',
      rounds: [
        {
          id: 'round-1',
          index: 1,
          parentRoundId: null,
          userMessageId: 'user-1',
          assistantMessageId: 'assistant-a',
          prompt: '第一轮',
          inputImageIds: [],
          outputTaskIds: ['task-message', 'task-keep'],
          status: 'done',
          error: null,
          createdAt: 1,
          finishedAt: 2,
        },
        {
          id: 'round-2',
          index: 2,
          parentRoundId: 'round-1',
          userMessageId: 'user-2',
          assistantMessageId: 'assistant-a',
          prompt: '第二轮',
          inputImageIds: [],
          outputTaskIds: ['task-round', 'task-missing'],
          status: 'done',
          error: null,
          createdAt: 3,
          finishedAt: 4,
        },
      ],
      messages: [
        { id: 'user-1', role: 'user', content: '第一轮', roundId: 'round-1', createdAt: 1 },
        { id: 'user-2', role: 'user', content: '第二轮', roundId: 'round-2', createdAt: 3 },
        { id: 'assistant-a', role: 'assistant', content: '待删除', roundId: 'round-2', outputTaskIds: ['task-message', 'task-missing'], createdAt: 4 },
        { id: 'assistant-keep', role: 'assistant', content: '保留', roundId: 'round-1', outputTaskIds: ['task-round', 'task-keep'], createdAt: 5 },
      ],
    })
    useStore.setState({
      agentConversations: [latestConversation],
      agentEditingRoundId: 'round-2',
      tasks: [
        task({ id: 'task-round', sourceMode: 'agent', agentConversationId: latestConversation.id, agentRoundId: 'round-2' }),
        task({ id: 'task-message', sourceMode: 'agent', agentConversationId: latestConversation.id, agentMessageId: 'assistant-a' }),
        task({ id: 'task-keep' }),
      ],
    })
    vi.mocked(commitTaskDeletion).mockClear()

    const result = await deleteAssistantMessage(latestConversation.id, 'assistant-a')

    const state = useStore.getState()
    const updated = state.agentConversations[0]
    expect(updated.updatedAt).toBe(20)
    expect(updated.rounds.every((item) => item.assistantMessageId === undefined)).toBe(true)
    expect(updated.rounds[0].outputTaskIds).toEqual(['task-keep'])
    expect(updated.rounds[1].outputTaskIds).toEqual([])
    expect(updated.messages.map((message) => message.id)).toEqual(['user-1', 'user-2', 'assistant-keep'])
    expect(updated.messages.find((message) => message.id === 'assistant-keep')?.outputTaskIds).toEqual(['task-keep'])
    expect(state.tasks.map((item) => item.id)).toEqual(['task-keep'])
    expect(state.agentEditingRoundId).toBe('round-2')
    expect(result).toBe('deleted')
    const commitCalls = vi.mocked(commitTaskDeletion).mock.calls
    const storedConversation = commitCalls[commitCalls.length - 1]?.[2][0]?.next
    expect(storedConversation).toEqual(updated)
    now.mockRestore()
  })

  it('rejects deletion while the round is running without changing tasks or persistence', async () => {
    const conversation = agentConversation({
      activeRoundId: 'round-running',
      rounds: [{
        id: 'round-running',
        index: 1,
        parentRoundId: null,
        userMessageId: 'user-running',
        prompt: '生成中',
        inputImageIds: [],
        outputTaskIds: ['task-running'],
        status: 'running',
        error: null,
        createdAt: 1,
        finishedAt: null,
      }],
      messages: [{ id: 'user-running', role: 'user', content: '生成中', roundId: 'round-running', createdAt: 1 }],
    })
    const runningTask = task({
      id: 'task-running',
      sourceMode: 'agent',
      agentConversationId: conversation.id,
      agentRoundId: 'round-running',
      status: 'running',
      finishedAt: null,
    })
    useStore.setState({ agentConversations: [conversation], tasks: [runningTask] })
    vi.mocked(commitTaskDeletion).mockClear()

    const result = await useStore.getState().deleteAgentRound(conversation.id, 'round-running')

    expect(result).toBe('running')
    expect(useStore.getState().agentConversations[0]).toBe(conversation)
    expect(useStore.getState().tasks).toEqual([runningTask])
    expect(commitTaskDeletion).not.toHaveBeenCalled()
  })

  it('does nothing when the assistant message disappeared after confirmation', async () => {
    const conversation = agentConversation({
      activeRoundId: 'round-a',
      rounds: [{
        id: 'round-a',
        index: 1,
        parentRoundId: null,
        userMessageId: 'user-a',
        prompt: '保留',
        inputImageIds: [],
        outputTaskIds: ['task-a'],
        status: 'done',
        error: null,
        createdAt: 1,
        finishedAt: 2,
      }],
      messages: [{ id: 'user-a', role: 'user', content: '保留', roundId: 'round-a', createdAt: 1 }],
    })
    const remainingTask = task({ id: 'task-a', sourceMode: 'agent', agentConversationId: conversation.id, agentRoundId: 'round-a' })
    useStore.setState({ agentConversations: [conversation], tasks: [remainingTask] })
    vi.mocked(commitTaskDeletion).mockClear()

    const result = await useStore.getState().deleteAgentAssistantMessage(conversation.id, 'assistant-gone')

    expect(result).toBe('not-found')
    expect(useStore.getState().tasks).toEqual([remainingTask])
    expect(commitTaskDeletion).not.toHaveBeenCalled()
  })

  it('does not overwrite state added while the deletion transaction is pending', async () => {
    const conversation = agentConversation({
      activeRoundId: 'round-a',
      rounds: [{
        id: 'round-a',
        index: 1,
        parentRoundId: null,
        userMessageId: 'user-a',
        prompt: '删除',
        inputImageIds: [],
        outputTaskIds: ['task-a'],
        status: 'done',
        error: null,
        createdAt: 1,
        finishedAt: 2,
      }],
      messages: [{ id: 'user-a', role: 'user', content: '删除', roundId: 'round-a', createdAt: 1 }],
    })
    useStore.setState({
      agentConversations: [conversation],
      tasks: [task({ id: 'task-a', sourceMode: 'agent', agentConversationId: conversation.id, agentRoundId: 'round-a' })],
    })
    let releaseCommit: (() => void) | undefined
    vi.mocked(commitTaskDeletion).mockImplementationOnce((...args) => new Promise((resolve) => {
      releaseCommit = () => {
        void commitTaskDeletionImplementation(...args).then(resolve)
      }
    }))

    const deletion = useStore.getState().deleteAgentRound(conversation.id, 'round-a')
    useStore.setState((state) => ({
      agentConversations: state.agentConversations.map((item) => item.id === conversation.id
        ? {
            ...item,
            activeRoundId: 'round-concurrent',
            rounds: [...item.rounds, {
              id: 'round-concurrent',
              index: 1,
              parentRoundId: null,
              userMessageId: 'message-concurrent',
              prompt: '并发写入',
              inputImageIds: [],
              outputTaskIds: [],
              status: 'done' as const,
              error: null,
              createdAt: 10,
              finishedAt: 11,
            }],
            messages: [...item.messages, { id: 'message-concurrent', role: 'user' as const, content: '并发写入', roundId: 'round-concurrent', createdAt: 10 }],
          }
        : item),
      tasks: [task({ id: 'task-concurrent' }), ...state.tasks],
    }))
    releaseCommit?.()

    expect(await deletion).toBe('deleted')
    expect(useStore.getState().tasks.map((item) => item.id)).toEqual(['task-concurrent'])
    expect(useStore.getState().agentConversations[0].rounds.map((round) => round.id)).toEqual(['round-concurrent'])
    expect(useStore.getState().agentConversations[0].messages.map((message) => message.id)).toEqual(['message-concurrent'])
  })

  it('reports a warning when both atomic persistence and its fallback fail after deletion', async () => {
    const conversation = agentConversation({
      activeRoundId: 'round-a',
      rounds: [{
        id: 'round-a',
        index: 1,
        parentRoundId: null,
        userMessageId: 'user-a',
        prompt: '删除',
        inputImageIds: [],
        outputTaskIds: ['task-a'],
        status: 'done',
        error: null,
        createdAt: 1,
        finishedAt: 2,
      }],
      messages: [{ id: 'user-a', role: 'user', content: '删除', roundId: 'round-a', createdAt: 1 }],
    })
    useStore.setState({
      agentConversations: [conversation],
      tasks: [task({ id: 'task-a', sourceMode: 'agent', agentConversationId: conversation.id, agentRoundId: 'round-a' })],
    })
    vi.mocked(commitTaskDeletion).mockRejectedValueOnce(new Error('atomic failed'))
    vi.mocked(deleteDbTask).mockRejectedValueOnce(new Error('fallback failed'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await useStore.getState().deleteAgentRound(conversation.id, 'round-a')

    expect(result).toBe('deleted-with-warning')
    expect(useStore.getState().tasks).toEqual([])
    expect(useStore.getState().agentConversations[0].rounds).toEqual([])
    expect(warn).toHaveBeenCalledWith('Agent 轮次已删除，但持久化或图片清理失败', expect.any(Error))
    warn.mockRestore()
    vi.mocked(commitTaskDeletion).mockImplementation(commitTaskDeletionImplementation)
    vi.mocked(deleteDbTask).mockImplementation(deleteDbTaskImplementation)
  })

  it('reports a warning when image cleanup fails after persistence succeeds', async () => {
    const conversation = agentConversation({
      activeRoundId: 'round-a',
      rounds: [{
        id: 'round-a',
        index: 1,
        parentRoundId: null,
        userMessageId: 'user-a',
        prompt: '删除',
        inputImageIds: [],
        outputTaskIds: ['task-a'],
        status: 'done',
        error: null,
        createdAt: 1,
        finishedAt: 2,
      }],
      messages: [{ id: 'user-a', role: 'user', content: '删除', roundId: 'round-a', createdAt: 1 }],
    })
    const imageId = 'image-cleanup-failure'
    await putImage({ id: imageId, dataUrl: 'data:image/png;base64,cleanup', source: 'generated' })
    useStore.setState({
      agentConversations: [conversation],
      tasks: [task({
        id: 'task-a',
        sourceMode: 'agent',
        agentConversationId: conversation.id,
        agentRoundId: 'round-a',
        outputImages: [imageId],
      })],
    })
    vi.mocked(commitTaskDeletion).mockImplementation(commitTaskDeletionImplementation)
    vi.mocked(deleteDbImage).mockRejectedValueOnce(new Error('image cleanup failed'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await useStore.getState().deleteAgentRound(conversation.id, 'round-a')

    expect(result).toBe('deleted-with-warning')
    expect(useStore.getState().tasks).toEqual([])
    expect(useStore.getState().agentConversations[0].rounds).toEqual([])
    expect(await getImage(imageId)).toBeDefined()
    expect(warn).toHaveBeenCalledWith('Agent 轮次已删除，但持久化或图片清理失败', expect.any(Error))
    warn.mockRestore()
    vi.mocked(deleteDbImage).mockImplementation(deleteDbImageImplementation)
    await clearImages()
  })

  it('collects agent round and conversation tasks even when some failed tasks are not in outputTaskIds', () => {
    const conversation = agentConversation({
      id: 'conversation-a',
      rounds: [{
        id: 'round-a',
        index: 1,
        parentRoundId: null,
        userMessageId: 'user-a',
        assistantMessageId: 'assistant-a',
        prompt: '第一轮',
        inputImageIds: [],
        outputTaskIds: ['task-success', 'task-missing'],
        status: 'done',
        error: null,
        createdAt: 1,
        finishedAt: 2,
      }],
      messages: [],
    })
    const tasks = [
      task({ id: 'task-success', agentConversationId: 'conversation-a', agentRoundId: 'round-a', status: 'done', outputImages: ['image-a'] }),
      task({ id: 'task-failed', agentConversationId: 'conversation-a', agentRoundId: 'round-a', status: 'error', error: '失败' }),
      task({ id: 'task-unrelated', agentConversationId: 'other', agentRoundId: 'other-round', status: 'error', error: '失败' }),
    ]

    expect(getAgentRoundTaskIds(conversation.rounds[0], tasks)).toEqual(['task-success', 'task-failed'])
    expect(getAgentConversationTaskIds(conversation, tasks)).toEqual(['task-success', 'task-failed'])
  })
})

describe('data import', () => {
  beforeEach(async () => {
    useStore.setState({
      tasks: [],
      agentConversations: [],
      activeAgentConversationId: null,
      showToast: vi.fn(),
    })
    await clearAgentConversations()
  })

  it('restores favorite collections and default collection when importing task data', async () => {
    await clearTasks()
    const importedCollections = [
      { id: 'imported-collection-a', name: '导入收藏夹 A', createdAt: 1, updatedAt: 1 },
      { id: 'imported-collection-b', name: '导入收藏夹 B', createdAt: 2, updatedAt: 2 },
    ]
    const importedTask = task({
      id: 'imported-favorite-task',
      isFavorite: true,
      favoriteCollectionIds: [importedCollections[1].id],
    })

    const imported = await importData(importFile({
      version: 3,
      exportedAt: new Date(0).toISOString(),
      tasks: [importedTask],
      favoriteCollections: importedCollections,
      defaultFavoriteCollectionId: importedCollections[1].id,
      imageFiles: {},
    }), { importConfig: false, importTasks: true })

    const state = useStore.getState()
    expect(imported).toBe(true)
    expect(state.favoriteCollections).toEqual(expect.arrayContaining(importedCollections))
    expect(state.defaultFavoriteCollectionId).toBe(importedCollections[1].id)
    expect(state.tasks.find((item) => item.id === importedTask.id)).toMatchObject({
      favoriteCollectionIds: [importedCollections[1].id],
      isFavorite: true,
    })
    expect((await getAllTasks()).find((item) => item.id === importedTask.id)).toMatchObject({
      favoriteCollectionIds: [importedCollections[1].id],
      isFavorite: true,
    })
  })

  it('cancels import during parsing without writing any data', async () => {
    await clearTasks()
    const importing = importData(importFile({
      version: 3,
      exportedAt: new Date(0).toISOString(),
      tasks: [task({ id: 'imported-canceled-task' })],
      imageFiles: {},
    }), { importConfig: false, importTasks: true })
    cancelDataProgress()

    expect(await importing).toBe(false)
    expect(await getAllTasks()).toEqual([])
    expect(useStore.getState().showToast).toHaveBeenCalledWith('已取消导入', 'info')
    expect(useDataProgress.getState().progress).toBeNull()
  })

  it('drops invalid retry start times when importing tasks', async () => {
    const valid = task({ id: 'imported-valid-start', createdAt: 1, startedAt: 5 })
    const invalid = { ...task({ id: 'imported-invalid-start' }), startedAt: 'bad' } as unknown as TaskRecord

    const imported = await importData(importFile({
      version: 3,
      exportedAt: new Date(0).toISOString(),
      tasks: [valid, invalid],
      imageFiles: {},
    }), { importConfig: false, importTasks: true })

    expect(imported).toBe(true)
    const stored = await getAllTasks()
    expect(stored.find((item) => item.id === valid.id)?.startedAt).toBe(5)
    expect(stored.find((item) => item.id === invalid.id)?.startedAt).toBeUndefined()
  })

  it('skips empty agent conversations when importing task data', async () => {
    const usedConversation = agentConversation({
      id: 'used-conversation',
      activeRoundId: 'round-a',
      rounds: [{
        id: 'round-a',
        index: 1,
        parentRoundId: null,
        userMessageId: 'message-a',
        prompt: 'prompt',
        inputImageIds: [],
        outputTaskIds: [],
        status: 'done',
        error: null,
        createdAt: 1,
        finishedAt: 2,
      }],
      messages: [{ id: 'message-a', role: 'user', content: 'prompt', roundId: 'round-a', createdAt: 1 }],
    })

    const imported = await importData(importFile({
      version: 3,
      exportedAt: new Date(0).toISOString(),
      tasks: [],
      agentConversations: [
        agentConversation({ id: 'empty-conversation' }),
        usedConversation,
      ],
      imageFiles: {},
    }), { importConfig: false, importTasks: true })

    const state = useStore.getState()
    expect(imported).toBe(true)
    expect(state.agentConversations.map((conversation) => conversation.id)).toEqual(['used-conversation'])
    expect(state.activeAgentConversationId).toBe('used-conversation')
  })

  it('merges imported agent conversations without replacing local conversations', async () => {
    const localConversation = agentConversation({
      id: 'local-conversation',
      title: '本地对话',
      createdAt: 1,
      updatedAt: 1,
    })
    const importedConversation = agentConversation({
      id: 'imported-conversation',
      activeRoundId: 'round-a',
      rounds: [{
        id: 'round-a',
        index: 1,
        parentRoundId: null,
        userMessageId: 'message-a',
        prompt: 'imported prompt',
        inputImageIds: [],
        outputTaskIds: [],
        status: 'done',
        error: null,
        createdAt: 2,
        finishedAt: 3,
      }],
      messages: [{ id: 'message-a', role: 'user', content: 'imported prompt', roundId: 'round-a', createdAt: 2 }],
    })
    useStore.setState({
      agentConversations: [localConversation],
      activeAgentConversationId: localConversation.id,
    })

    const imported = await importData(importFile({
      version: 3,
      exportedAt: new Date(0).toISOString(),
      tasks: [],
      agentConversations: [importedConversation],
      imageFiles: {},
    }), { importConfig: false, importTasks: true })

    const state = useStore.getState()
    expect(imported).toBe(true)
    expect(state.agentConversations.map((conversation) => conversation.id)).toEqual(['local-conversation', 'imported-conversation'])
    expect(state.activeAgentConversationId).toBe('local-conversation')
  })

  it('恢复同一会话的多个备份保留本地消息、活动分支和各备份独有的轮次', async () => {
    const first = { id: 'first', index: 1, parentRoundId: null, userMessageId: 'user-first', prompt: '开始', inputImageIds: [], outputTaskIds: [], status: 'done' as const, error: null, createdAt: 1, finishedAt: 2 }
    const conversation = agentConversation({
      title: '本地标题', activeRoundId: 'local', updatedAt: 10,
      rounds: [first, { ...first, id: 'local', index: 2, parentRoundId: first.id, userMessageId: 'user-local', prompt: '本地分支', createdAt: 3 }],
      messages: [
        { id: 'user-first', role: 'user', content: '开始', roundId: 'first', createdAt: 1 },
        { id: 'user-local', role: 'user', content: '本地分支', roundId: 'local', createdAt: 3 },
      ],
    })
    await putAgentConversation(conversation)
    useStore.setState({ agentConversations: [conversation], activeAgentConversationId: conversation.id })
    const backups = ['branch-a', 'branch-b'].map((id) => importFile({
      version: 3, exportedAt: new Date(8).toISOString(), tasks: [],
      agentConversations: [{ ...conversation, title: '备份标题', activeRoundId: id, updatedAt: 8,
        rounds: [first, { ...first, id, index: 2, parentRoundId: first.id, userMessageId: id, createdAt: 6 }],
        messages: [{ ...conversation.messages[0], content: '旧内容' }, { id, role: 'user', content: id, roundId: id, createdAt: 6 }],
      }],
    }))
    const options = { importConfig: false, importTasks: true }
    expect(await importData(backups, options)).toBe(true)
    const [merged] = await getAllAgentConversations()
    expect(merged).toMatchObject({ title: '本地标题', activeRoundId: 'local', updatedAt: 10 })
    expect(merged.rounds.map((round) => round.id).sort()).toEqual(['branch-a', 'branch-b', 'first', 'local'])
    expect(merged.messages.map((message) => message.id).sort()).toEqual(['branch-a', 'branch-b', 'user-first', 'user-local'])
    expect(merged.messages.find((message) => message.id === 'user-first')?.content).toBe('开始')
    expect(getActiveAgentRounds(merged).map((round) => round.id)).toEqual(['first', 'local'])
    expect(await importData(backups, options)).toBe(true)
    expect(await getAllAgentConversations()).toEqual([merged])
  })

  it('恢复 v0.1.1 备份时同时迁移单配置及原有图片、任务', async () => {
    await clearTasks()
    await clearImages()
    useStore.setState({ settings: DEFAULT_SETTINGS })
    const settings = { baseUrl: 'https://legacy.example/v1', apiKey: '', model: 'legacy-image', timeout: 300 }
    const file = importFile({
      version: 2, exportedAt: new Date(1).toISOString(), settings,
      tasks: [task({ id: 'legacy-task', outputImages: ['legacy-image'] })],
      imageFiles: { 'legacy-image': { path: 'images/legacy.png', source: 'generated' } },
    }, { 'images/legacy.png': new Uint8Array([1, 2]) })
    expect(await importData(file)).toBe(true)
    expect(useStore.getState().settings.profiles).toContainEqual(expect.objectContaining(settings))
    expect((await getAllTasks()).map((item) => item.id)).toEqual(['legacy-task'])
    expect(await getImage('legacy-image')).toMatchObject({ dataUrl: 'data:image/png;base64,AQI=' })
  })

  it('导入中途失败并重开后，已插入的任务在重试后仍属于备份自建收藏夹', async () => {
    await clearTasks()
    useStore.setState({ favoriteCollections: [], defaultFavoriteCollectionId: null })
    const collection = { id: 'archive-collection', name: '旧作品集', createdAt: 1, updatedAt: 1 }
    const file = importFile({
      version: 3, exportedAt: new Date(1).toISOString(), favoriteCollections: [collection],
      tasks: [task({ id: 'first', isFavorite: true, favoriteCollectionIds: [collection.id] }), task({ id: 'second' })],
    })
    const add = vi.mocked((await import('./lib/db')).addTaskIfMissing)
    add.mockImplementationOnce(add.getMockImplementation()!).mockRejectedValueOnce(new Error('模拟磁盘空间不足'))
    const options = { importTasks: true, importConfig: false }
    expect(await importData(file, options)).toBe(false)
    expect((await getAllTasks()).map((record) => record.id)).toEqual(['first'])
    await initStore()
    expect(await importData(file, options)).toBe(true)
    expect((await getAllTasks()).find((record) => record.id === 'first')?.favoriteCollectionIds).toEqual([collection.id])
    expect(useStore.getState().favoriteCollections).toContainEqual(collection)
  })

  it('本地同 ID 原图内容不同时用本地原图补预览，不采纳另一张图的缩略图', async () => {
    await clearTasks()
    await clearImages()
    const imageId = 'colliding-image'
    await putImage({ id: imageId, dataUrl: 'data:image/png;base64,AQ==', source: 'generated' })
    await putDbTask(task({ id: 'local-photo', outputImages: [imageId] }))
    const file = importFile({
      version: 3, exportedAt: new Date(1).toISOString(), tasks: [],
      imageFiles: { [imageId]: { path: 'other.png' } },
      thumbnailFiles: { [imageId]: { path: 'other.webp', thumbnailVersion: 2 } },
    }, { 'other.png': new Uint8Array([9]), 'other.webp': new Uint8Array([8]) })
    const scheduled = vi.spyOn(imageCacheModule, 'scheduleMissingThumbnailBackfill').mockResolvedValue()
    try {
      expect(await importData(file, { importTasks: true, importConfig: false })).toBe(true)
      expect(await getStoredImageThumbnail(imageId)).toBeUndefined()
      expect(scheduled).toHaveBeenCalledWith([imageId])
      await initStore()
      expect((await getImage(imageId))?.dataUrl).toBe('data:image/png;base64,AQ==')
      expect(await getStoredImageThumbnail(imageId)).toBeUndefined()
    } finally {
      scheduled.mockRestore()
    }
  })

  it('旧 ZIP 只补缺失任务和文件，重复导入再初始化仍保留本地补图、取消收藏和原图元数据', async () => {
    await clearImages()
    await clearTasks()
    const current = task({ id: 'local', prompt: '较新提示', outputImages: ['common', 'extra', 'missing'], inputImageIds: ['reference'], isFavorite: false, favoriteCollectionIds: [], finishedAt: 20 })
    await putDbTask(current)
    useStore.setState({ tasks: [current], inputImages: [], galleryInputDraft: null, agentInputDrafts: {} })
    const original = { id: 'common', dataUrl: 'data:image/png;base64,AQ==', source: 'generated' as const, width: 1600, height: 900, createdAt: 10 }
    const thumbnail = { id: 'common', thumbnailDataUrl: 'data:image/webp;base64,Ag==', width: 1600, height: 900, thumbnailVersion: 2 }
    for (const id of ['common', 'extra', 'reference']) await putImage({ ...original, id })
    await putImageThumbnail(thumbnail)
    const file = importFile({
      version: 3, exportedAt: new Date(1).toISOString(),
      tasks: [{ ...current, prompt: '旧提示', outputImages: ['common'], inputImageIds: [], outputErrors: [{ requestIndex: 1, error: '旧失败' }], isFavorite: true, favoriteCollectionIds: ['old'] }, task({ id: 'absent', outputImages: ['missing'] })],
      imageFiles: { common: { path: 'c.png' }, extra: { path: 'e.png' }, missing: { path: 'm.png' } },
      thumbnailFiles: { common: { path: 'c.webp' }, extra: { path: 'e.webp', thumbnailVersion: 2 } },
    }, { 'c.png': new Uint8Array([9]), 'e.png': new Uint8Array([1]), 'm.png': new Uint8Array([8]), 'c.webp': new Uint8Array([7]), 'e.webp': new Uint8Array([6]) })
    for (let attempt = 0; attempt < 2; attempt++) expect(await importData(file, { importTasks: true, importConfig: false })).toBe(true)
    await initStore()
    expect((await getAllTasks()).find((item) => item.id === current.id)).toEqual(current)
    expect((await getAllTasks()).find((item) => item.id === 'absent')?.outputImages).toEqual(['missing'])
    expect(await getImage('common')).toEqual(original)
    expect(await getStoredImageThumbnail('common')).toEqual(thumbnail)
    expect(await getStoredImageThumbnail('extra')).toMatchObject({ thumbnailDataUrl: 'data:image/webp;base64,Bg==' })
    expect(await getImage('missing')).toMatchObject({ dataUrl: 'data:image/png;base64,CA==' })
    expect(await getAllImageIds()).toEqual(expect.arrayContaining(['reference', 'extra']))
  })

  it('本地为空时多份 ZIP 的同 ID 任务和文件仅写入一次', async () => {
    await clearTasks()
    await clearImages()
    const files = ['第一份', '第二份'].map((prompt, index) => importFile({
      version: 3, exportedAt: new Date(10).toISOString(), tasks: [task({ id: 'shared-import', prompt, outputImages: ['common'] })],
      imageFiles: { common: { path: 'c.png', width: index + 1 } },
      thumbnailFiles: { common: { path: 'c.webp', thumbnailVersion: 2, width: index + 1 } },
    }, { 'c.png': new Uint8Array([index]), 'c.webp': new Uint8Array([index]) }))
    expect(await importData(files, { importTasks: true, importConfig: false })).toBe(true)
    expect((await getAllTasks())[0].prompt).toBe('第一份')
    expect(await getImage('common')).toMatchObject({ dataUrl: 'data:image/png;base64,AA==', width: 1 })
    expect(await getStoredImageThumbnail('common')).toMatchObject({ thumbnailDataUrl: 'data:image/webp;base64,AA==', width: 1 })
  })

  it('恢复格式错误的配置时在写入任务和图片前失败', async () => {
    await clearTasks()
    await clearImages()
    const settings = { profiles: 'invalid' } as unknown as ExportData['settings']
    const file = importFile({
      version: 3, exportedAt: new Date(1).toISOString(), settings, tasks: [task()],
      imageFiles: { sample: { path: 'images/sample.png' } },
    }, { 'images/sample.png': new Uint8Array([1, 2]) })
    expect(await importData(file)).toBe(false)
    expect(await getAllTasks()).toEqual([])
    expect(await getImage('sample')).toBeUndefined()
  })

  it('stores imported legacy agent conversations in IndexedDB without localStorage or image payloads', async () => {
    const importedConversation = agentConversation({
      id: 'legacy-imported-conversation',
      activeRoundId: 'round-a',
      rounds: [{
        id: 'round-a',
        index: 1,
        parentRoundId: null,
        userMessageId: 'message-a',
        prompt: 'imported prompt',
        inputImageIds: [],
        outputTaskIds: ['task-a'],
        responseOutput: [
          { type: 'message', content: [{ type: 'output_text', text: '已生成图片。' }] },
          { type: 'image_generation_call', id: 'image-call-a', result: { base64: 'imported-legacy-base64' } },
        ],
        status: 'done',
        error: null,
        createdAt: 2,
        finishedAt: 3,
      }],
      messages: [{ id: 'message-a', role: 'user', content: 'imported prompt', roundId: 'round-a', createdAt: 2 }],
    })

    const imported = await importData(importFile({
      version: 2,
      exportedAt: new Date(0).toISOString(),
      tasks: [],
      agentConversations: [importedConversation],
      imageFiles: {},
    }), { importConfig: false, importTasks: true })

    const indexedConversations = await getAllAgentConversations()
    const persisted = getPersistedState(useStore.getState())
    const serializedIndexedConversations = JSON.stringify(indexedConversations)
    const serializedPersisted = JSON.stringify(persisted)

    expect(imported).toBe(true)
    expect(indexedConversations.map((conversation) => conversation.id)).toEqual(['legacy-imported-conversation'])
    expect(serializedIndexedConversations).toContain('image_generation_call')
    expect(serializedIndexedConversations).not.toContain('imported-legacy-base64')
    expect('agentConversations' in persisted).toBe(false)
    expect(serializedPersisted).not.toContain('image_generation_call')
    expect(serializedPersisted).not.toContain('imported-legacy-base64')
  })

  it('imports a complete multipart backup selected in any order', async () => {
    await clearTasks()
    await clearImages()
    const importedTask = task({ id: 'multipart-task', outputImages: ['multipart-image-a', 'multipart-image-b'] })
    const part1 = importFile({
      version: 3,
      exportedAt: new Date(0).toISOString(),
      backupPart: { id: 'backup-a', index: 1, total: 2 },
      tasks: [importedTask],
      favoriteCollections: [],
      agentConversations: [],
      imageFiles: { 'multipart-image-a': { path: 'images/image-a.png' } },
    }, { 'images/image-a.png': new Uint8Array([1, 2]) })
    const part2 = importFile({
      version: 3,
      exportedAt: new Date(0).toISOString(),
      backupPart: { id: 'backup-a', index: 2, total: 2 },
      tasks: [task({ id: 'multipart-task-2' })],
      imageFiles: { 'multipart-image-b': { path: 'images/image-b.png' } },
    }, { 'images/image-b.png': new Uint8Array([3, 4]) })

    const imported = await importData([part2, part1], { importConfig: false, importTasks: true })

    expect(imported).toBe(true)
    expect((await getAllTasks()).some((item) => item.id === importedTask.id)).toBe(true)
    expect((await getAllTasks()).some((item) => item.id === 'multipart-task-2')).toBe(true)
    expect(await getImage('multipart-image-a')).toMatchObject({ dataUrl: 'data:image/png;base64,AQI=' })
    expect(await getImage('multipart-image-b')).toMatchObject({ dataUrl: 'data:image/png;base64,AwQ=' })
  })

  it('imports multiple regular backups together', async () => {
    await clearTasks()
    await clearImages()
    const sharedCollection = { id: 'regular-collection-shared', name: '共享收藏夹', createdAt: 1, updatedAt: 1 }
    const collectionA = { id: 'regular-collection-a', name: '普通备份 A', createdAt: 1, updatedAt: 1 }
    const collectionB = { id: 'regular-collection-b', name: '普通备份 B', createdAt: 2, updatedAt: 2 }
    const sharedTask = task({ id: 'regular-task-shared', outputImages: ['regular-image-shared'] })
    const backupA = importFile({
      version: 3,
      exportedAt: new Date(0).toISOString(),
      tasks: [sharedTask, task({ id: 'regular-task-a', outputImages: ['regular-image-a'], favoriteCollectionIds: [collectionA.id], isFavorite: true })],
      favoriteCollections: [sharedCollection, collectionA],
      defaultFavoriteCollectionId: collectionA.id,
      imageFiles: {
        'regular-image-shared': { path: 'images/shared.png' },
        'regular-image-a': { path: 'images/image-a.png' },
      },
    }, {
      'images/shared.png': new Uint8Array([5, 6]),
      'images/image-a.png': new Uint8Array([1, 2]),
    })
    const backupB = importFile({
      version: 3,
      exportedAt: new Date(1).toISOString(),
      tasks: [sharedTask, task({ id: 'regular-task-b', outputImages: ['regular-image-b'], favoriteCollectionIds: [collectionB.id], isFavorite: true })],
      favoriteCollections: [sharedCollection, collectionB],
      defaultFavoriteCollectionId: collectionB.id,
      imageFiles: {
        'regular-image-shared': { path: 'images/shared.png' },
        'regular-image-b': { path: 'images/image-b.png' },
      },
    }, {
      'images/shared.png': new Uint8Array([5, 6]),
      'images/image-b.png': new Uint8Array([3, 4]),
    })

    const imported = await importData([backupA, backupB], { importConfig: false, importTasks: true })

    const state = useStore.getState()
    const taskIds = (await getAllTasks()).map((item) => item.id)
    const collectionIds = state.favoriteCollections.map((collection) => collection.id)
    expect(imported).toBe(true)
    expect(taskIds).toEqual(expect.arrayContaining(['regular-task-shared', 'regular-task-a', 'regular-task-b']))
    expect(taskIds.filter((id) => id === sharedTask.id)).toHaveLength(1)
    expect(await getImage('regular-image-shared')).toMatchObject({ dataUrl: 'data:image/png;base64,BQY=' })
    expect(await getImage('regular-image-a')).toMatchObject({ dataUrl: 'data:image/png;base64,AQI=' })
    expect(await getImage('regular-image-b')).toMatchObject({ dataUrl: 'data:image/png;base64,AwQ=' })
    expect(collectionIds).toEqual(expect.arrayContaining([sharedCollection.id, collectionA.id, collectionB.id]))
    expect(collectionIds.filter((id) => id === sharedCollection.id)).toHaveLength(1)
  })

  it('deduplicates shared config when merging multiple regular backups', async () => {
    const sharedProfile = createDefaultOpenAIProfile({ id: 'regular-profile-shared', name: '共享配置', apiKey: 'shared-key' })
    const profileA = createDefaultOpenAIProfile({ id: 'regular-profile-a', name: '普通配置 A', apiKey: 'key-a' })
    const profileB = createDefaultOpenAIProfile({ id: 'regular-profile-b', name: '普通配置 B', apiKey: 'key-b' })
    const backupA = importFile({
      version: 3,
      exportedAt: new Date(0).toISOString(),
      settings: normalizeSettings({ ...DEFAULT_SETTINGS, profiles: [sharedProfile, profileA], activeProfileId: profileA.id }),
    })
    const backupB = importFile({
      version: 3,
      exportedAt: new Date(1).toISOString(),
      settings: normalizeSettings({ ...DEFAULT_SETTINGS, profiles: [sharedProfile, profileB], activeProfileId: profileB.id }),
    })

    const imported = await importData([backupA, backupB], { importConfig: true, importTasks: false })

    const apiKeys = useStore.getState().settings.profiles.map((profile) => profile.apiKey)
    expect(imported).toBe(true)
    expect(apiKeys).toEqual(expect.arrayContaining(['shared-key', 'key-a', 'key-b']))
    expect(apiKeys.filter((apiKey) => apiKey === 'shared-key')).toHaveLength(1)
  })

  it('preserves internal IDs when restoring config', async () => {
    const provider = {
      id: 'backup-provider-id',
      name: 'Backup Provider',
      submit: { path: 'v1/generate' },
    }
    const profile = createDefaultOpenAIProfile({
      id: 'backup-profile-id',
      isDefault: true,
      provider: provider.id,
      model: 'model-v1',
    })
    useStore.setState({ settings: DEFAULT_SETTINGS })

    const imported = await importData(importFile({
      version: 3,
      exportedAt: new Date(0).toISOString(),
      settings: normalizeSettings({ ...DEFAULT_SETTINGS, customProviders: [provider], profiles: [profile], activeProfileId: profile.id }),
    }), { importConfig: true, importTasks: false })
    await useStore.getState().setPresetImportedSettings({
      customProviders: [{ id: provider.id, name: 'Backup Provider', submit: { path: 'v2/generate' } }],
      profiles: [{ ...profile, provider: provider.id, model: 'model-v2' }],
      agentProfiles: undefined,
    })

    const settings = useStore.getState().settings
    expect(imported).toBe(true)
    expect(settings.customProviders[0]).toMatchObject({ id: provider.id })
    expect(settings.profiles[0]).toMatchObject({ id: profile.id })
  })

  it('restores dismissed preset provider and profile IDs explicitly included in a backup', async () => {
    const provider = { id: 'preset-provider', name: 'Preset Provider', submit: { path: 'generate' } }
    const profile = createDefaultOpenAIProfile({ id: 'preset-profile', provider: provider.id })
    const otherProfile = createDefaultOpenAIProfile({ id: 'other-preset-profile' })
    setPresetConfig({ customProviders: [provider], profiles: [profile, otherProfile] })
    useStore.setState({
      settings: normalizeSettings({
        ...DEFAULT_SETTINGS,
        customProviders: [],
        profiles: [{ ...profile, provider: 'openai' }],
        agentProfiles: undefined,
      }),
      dismissedPresetProviderIds: [provider.id],
      dismissedPresetProfileIds: [profile.id, 'other-preset-profile'],
    })

    try {
      const imported = await importData(importFile({
        version: 3,
        exportedAt: new Date(0).toISOString(),
        settings: normalizeSettings({
          ...DEFAULT_SETTINGS,
          customProviders: [provider],
          profiles: [profile],
          agentProfiles: undefined,
          activeProfileId: profile.id,
        }),
      }), { importConfig: true, importTasks: false })

      expect(imported).toBe(true)
      expect(useStore.getState().dismissedPresetProviderIds).toEqual([])
      expect(useStore.getState().dismissedPresetProfileIds).toEqual(['other-preset-profile'])
      expect(useStore.getState().settings.customProviders).toEqual([expect.objectContaining({ id: provider.id })])
      expect(useStore.getState().settings.profiles[0].provider).toBe(provider.id)
    } finally {
      setPresetConfig(null)
    }
  })

  it('preserves imported task references when restoring config into a non-empty workspace', async () => {
    await clearTasks()
    const localProfile = createDefaultFalProfile({ id: 'local-profile', apiKey: 'local-key' })
    const provider = { id: 'backup-provider', name: 'Backup Provider', submit: { path: 'generate' } }
    const profile = createDefaultOpenAIProfile({ id: 'backup-profile', provider: provider.id, apiKey: 'backup-key' })
    const importedTask = task({ id: 'backup-task', apiProfileId: profile.id, apiProvider: provider.id })
    useStore.setState({
      settings: normalizeSettings({ ...DEFAULT_SETTINGS, profiles: [localProfile], activeProfileId: localProfile.id }),
      tasks: [],
    })

    const imported = await importData(importFile({
      version: 3,
      exportedAt: new Date(0).toISOString(),
      settings: normalizeSettings({ ...DEFAULT_SETTINGS, customProviders: [provider], profiles: [profile], activeProfileId: profile.id }),
      tasks: [importedTask],
      imageFiles: {},
    }), { importConfig: true, importTasks: true })

    const state = useStore.getState()
    expect(imported).toBe(true)
    expect(state.settings.profiles.map((item) => item.id)).toEqual(expect.arrayContaining([localProfile.id, profile.id]))
    expect(getTaskApiProfile(state.settings, state.tasks.find((item) => item.id === importedTask.id)!)).toMatchObject({ id: profile.id, provider: provider.id })
  })

  it('rejects an incomplete multipart backup before importing data', async () => {
    await clearTasks()
    const part1 = importFile({
      version: 3,
      exportedAt: new Date(0).toISOString(),
      backupPart: { id: 'backup-a', index: 1, total: 2 },
      tasks: [task({ id: 'incomplete-task' })],
      imageFiles: {},
    })

    const imported = await importData([part1], { importConfig: false, importTasks: true })

    expect(imported).toBe(false)
    expect((await getAllTasks()).some((item) => item.id === 'incomplete-task')).toBe(false)
  })

  it('validates image entries in every part before writing earlier parts', async () => {
    await clearImages()
    const part1 = importFile({
      version: 3,
      exportedAt: new Date(0).toISOString(),
      backupPart: { id: 'backup-a', index: 1, total: 2 },
      tasks: [],
      imageFiles: { 'preflight-image-a': { path: 'images/image-a.png' } },
    }, { 'images/image-a.png': new Uint8Array([1, 2]) })
    const part2 = importFile({
      version: 3,
      exportedAt: new Date(0).toISOString(),
      backupPart: { id: 'backup-a', index: 2, total: 2 },
      imageFiles: { 'preflight-image-b': { path: 'images/missing.png' } },
    })

    const imported = await importData([part1, part2], { importConfig: false, importTasks: true })

    expect(imported).toBe(false)
    expect(await getImage('preflight-image-a')).toBeUndefined()
  })

  it('imports config with running tasks without requiring image parts', async () => {
    useStore.setState({ tasks: [task({ status: 'running' })] })
    const part1 = importFile({
      version: 3,
      exportedAt: new Date(0).toISOString(),
      backupPart: { id: 'config-backup', index: 1, total: 3 },
      settings: DEFAULT_SETTINGS,
      tasks: [],
      imageFiles: { 'unused-image': { path: 'images/missing.png' } },
    })

    const imported = await importData([part1], { importConfig: true, importTasks: false })

    expect(imported).toBe(true)
  })

})

describe('agent draft lifecycle', () => {
  const responsesProfile = createDefaultOpenAIProfile({ id: 'openai-responses', apiKey: 'openai-key', apiMode: 'responses' })
  const draftState = {
    prompt: `参考 ${getSelectedImageMentionLabel(0)} 生成`,
    inputImages: [imageA],
    maskDraft: {
      targetImageId: imageA.id,
      maskDataUrl: 'data:image/png;base64,mask',
      updatedAt: 1,
    },
    maskEditorImageId: imageA.id,
    agentEditingRoundId: 'round-a',
  }

  beforeEach(() => {
    useStore.setState({
      settings: normalizeSettings({
        ...DEFAULT_SETTINGS,
        profiles: [responsesProfile],
        agentProfiles: undefined,
        activeProfileId: responsesProfile.id,
      }),
      appMode: 'agent',
      agentConversations: [
        agentConversation({ id: 'conversation-a' }),
        agentConversation({ id: 'conversation-b' }),
      ],
      activeAgentConversationId: 'conversation-a',
      galleryInputDraft: null,
      agentInputDrafts: {},
      agentSidebarCollapsed: false,
      agentAssetPanelCollapsed: false,
      ...draftState,
    })
  })

  it('clears visible input but keeps the agent draft when returning to gallery mode', () => {
    useStore.getState().setAppMode('gallery')

    const state = useStore.getState()
    expect(state.appMode).toBe('gallery')
    expect(state.prompt).toBe('')
    expect(state.inputImages).toEqual([])
    expect(state.maskDraft).toBeNull()
    expect(state.maskEditorImageId).toBeNull()
    expect(state.agentEditingRoundId).toBeNull()
    expect(state.agentInputDrafts['conversation-a']).toMatchObject({
      prompt: draftState.prompt,
      inputImages: draftState.inputImages,
      maskDraft: draftState.maskDraft,
      maskEditorImageId: imageA.id,
    })
  })

  it('restores the agent draft when switching back from gallery mode', () => {
    useStore.getState().setAppMode('gallery')
    useStore.getState().setAppMode('agent')

    const state = useStore.getState()
    expect(state.appMode).toBe('agent')
    expect(state.prompt).toBe(draftState.prompt)
    expect(state.inputImages).toEqual(draftState.inputImages)
    expect(state.maskDraft).toEqual(draftState.maskDraft)
    expect(state.maskEditorImageId).toBe(imageA.id)
    expect(state.agentEditingRoundId).toBeNull()
  })

  it('keeps the gallery draft when switching into agent mode and back', () => {
    const galleryPrompt = `画廊 ${getSelectedImageMentionLabel(0)} 草稿`
    useStore.setState({
      appMode: 'gallery',
      prompt: galleryPrompt,
      inputImages: [imageB],
      maskDraft: null,
      maskEditorImageId: null,
      galleryInputDraft: null,
      agentInputDrafts: {
        'conversation-a': {
          prompt: draftState.prompt,
          inputImages: draftState.inputImages,
          maskDraft: draftState.maskDraft,
          maskEditorImageId: imageA.id,
        },
      },
    })

    useStore.getState().setAppMode('agent')

    let state = useStore.getState()
    expect(state.appMode).toBe('agent')
    expect(state.galleryInputDraft).toMatchObject({ prompt: galleryPrompt, inputImages: [imageB] })
    expect(state.prompt).toBe(draftState.prompt)

    useStore.getState().setAppMode('gallery')

    state = useStore.getState()
    expect(state.appMode).toBe('gallery')
    expect(state.prompt).toBe(galleryPrompt)
    expect(state.inputImages).toEqual([imageB])
  })

  it('persists the gallery draft while agent mode is active', () => {
    const galleryPrompt = 'gallery draft'
    useStore.setState({
      appMode: 'agent',
      galleryInputDraft: {
        prompt: galleryPrompt,
        inputImages: [imageB],
        maskDraft: null,
        maskEditorImageId: null,
      },
    })

    const persisted = getPersistedState(useStore.getState())

    expect(persisted.prompt).toBe(galleryPrompt)
    expect(persisted.inputImages).toEqual([{ id: imageB.id, dataUrl: '' }])
  })

  it('clears stale mentions in the visible input when switching conversations', () => {
    useStore.getState().setActiveAgentConversationId('conversation-b')

    const state = useStore.getState()
    expect(state.activeAgentConversationId).toBe('conversation-b')
    expect(state.prompt).toBe('')
    expect(state.inputImages).toEqual([])
    expect(state.maskDraft).toBeNull()
    expect(state.maskEditorImageId).toBeNull()
    expect(state.agentEditingRoundId).toBeNull()
    expect(state.agentInputDrafts['conversation-a']?.prompt).toBe(draftState.prompt)
  })

  it('restores the previous conversation draft when switching back', () => {
    useStore.getState().setActiveAgentConversationId('conversation-b')
    useStore.getState().setActiveAgentConversationId('conversation-a')

    const state = useStore.getState()
    expect(state.activeAgentConversationId).toBe('conversation-a')
    expect(state.prompt).toBe(draftState.prompt)
    expect(state.inputImages).toEqual(draftState.inputImages)
    expect(state.maskDraft).toEqual(draftState.maskDraft)
    expect(state.maskEditorImageId).toBe(imageA.id)
    expect(state.agentEditingRoundId).toBeNull()
  })

  it('keeps the current draft when selecting the already active conversation', () => {
    useStore.getState().setActiveAgentConversationId('conversation-a')

    const state = useStore.getState()
    expect(state.prompt).toBe(draftState.prompt)
    expect(state.inputImages).toEqual(draftState.inputImages)
    expect(state.maskDraft).toEqual(draftState.maskDraft)
    expect(state.maskEditorImageId).toBe(imageA.id)
  })

  it('persists agent drafts separately from the gallery input draft', () => {
    const persisted = getPersistedState(useStore.getState())

    expect(persisted).not.toHaveProperty('prompt')
    expect(persisted.agentInputDrafts['conversation-a']).toMatchObject({
      prompt: draftState.prompt,
      inputImages: [{ id: imageA.id, dataUrl: '' }],
      maskDraft: draftState.maskDraft,
      maskEditorImageId: imageA.id,
    })
    expect(persisted.agentInputDrafts['conversation-a']?.updatedAt).toEqual(expect.any(Number))
  })

  it('removes stale agent drafts except the last active conversation', () => {
    const now = 10 * 24 * 60 * 60 * 1000
    const staleUpdatedAt = now - 3 * 24 * 60 * 60 * 1000 - 1
    const recentUpdatedAt = now - 3 * 24 * 60 * 60 * 1000
    const activeDraft = { prompt: 'active', inputImages: [], maskDraft: null, maskEditorImageId: null, updatedAt: staleUpdatedAt }
    const staleDraft = { prompt: 'stale', inputImages: [], maskDraft: null, maskEditorImageId: null, updatedAt: staleUpdatedAt }
    const recentDraft = { prompt: 'recent', inputImages: [], maskDraft: null, maskEditorImageId: null, updatedAt: recentUpdatedAt }

    const cleaned = cleanStaleAgentInputDrafts({
      'conversation-a': activeDraft,
      'conversation-b': staleDraft,
      'conversation-c': recentDraft,
    }, 'conversation-a', now)

    expect(cleaned).toEqual({
      'conversation-a': activeDraft,
      'conversation-c': recentDraft,
    })
  })

})

describe('agent context for removed outputs', () => {
  beforeEach(() => {
    const profile = createDefaultOpenAIProfile({
      id: 'responses-profile',
      apiKey: 'test-key',
      apiMode: 'responses',
      model: DEFAULT_RESPONSES_MODEL,
    })
    useStore.setState({
      settings: normalizeSettings({
        ...DEFAULT_SETTINGS,
        apiKey: 'test-key',
        apiMode: 'responses',
        model: DEFAULT_RESPONSES_MODEL,
        profiles: [profile],
        agentProfiles: undefined,
        activeProfileId: profile.id,
      }),
      prompt: '继续',
      inputImages: [],
      maskDraft: null,
      params: { ...DEFAULT_PARAMS },
      appMode: 'agent',
      tasks: [task({
        id: 'task-live',
        outputImages: ['image-live'],
        sourceMode: 'agent',
        agentRoundId: 'round-a',
        agentToolCallId: 'live-call',
      })],
      agentConversations: [agentConversation({
        id: 'conversation-a',
        activeRoundId: 'round-a',
        rounds: [{
          id: 'round-a',
          index: 1,
          parentRoundId: null,
          userMessageId: 'user-a',
          assistantMessageId: 'assistant-a',
          prompt: '画两张图',
          inputImageIds: [],
          outputTaskIds: ['task-deleted', 'task-live'],
          responseOutput: [
            { type: 'message', content: [{ type: 'output_text', text: '已生成两张图。' }] },
            { type: 'image_generation_call', id: 'deleted-call', result: 'deleted-base64' },
            { type: 'image_generation_call', id: 'live-call', result: 'live-base64' },
          ],
          status: 'done',
          error: null,
          createdAt: 1,
          finishedAt: 2,
        }],
        messages: [
          { id: 'user-a', role: 'user', content: '画两张图', roundId: 'round-a', createdAt: 1 },
          { id: 'assistant-a', role: 'assistant', content: '已生成两张图。', roundId: 'round-a', outputTaskIds: ['task-deleted', 'task-live'], createdAt: 2 },
        ],
      })],
      activeAgentConversationId: 'conversation-a',
      agentEditingRoundId: null,
      showToast: vi.fn(),
    })
    vi.mocked(callAgentResponsesApi).mockReset().mockResolvedValue({
      text: 'ok',
      images: [],
      outputItems: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
      responseId: 'response-b',
    })
  })

  it('does not send removed image_generation results back to the model', async () => {
    await putImage({ id: 'image-live', dataUrl: 'data:image/png;base64,live-base64' })
    await submitAgentMessage()
    await vi.waitFor(() => expect(callAgentResponsesApi).toHaveBeenCalledTimes(1))

    const input = vi.mocked(callAgentResponsesApi).mock.calls[0][0].input
    const serializedInput = JSON.stringify(input)
    expect(serializedInput).not.toContain('deleted-base64')
    expect(serializedInput).toContain('live-base64')
    expect(serializedInput).not.toContain('deleted-call')
    expect(serializedInput).not.toContain('live-call')
    expect(serializedInput).not.toContain('image_generation_call')
    expect(serializedInput).toContain('removed_ref')
    expect(serializedInput).toContain('round-1-image-1')
    expect(serializedInput).toContain('round-1-image-2')
    expect(serializedInput).toContain('input_image')
  })

  it('restores stripped image_generation results from task payloads when building context', async () => {
    await putImage({ id: 'image-live', dataUrl: 'data:image/png;base64,live-base64' })
    const rawResponsePayload = JSON.stringify({
      output: [
        { type: 'message', content: [{ type: 'output_text', text: '已生成两张图。' }] },
        { type: 'image_generation_call', id: 'deleted-call', result: 'deleted-base64' },
        { type: 'image_generation_call', id: 'live-call', result: 'live-base64' },
      ],
    }, null, 2)
    useStore.setState((state) => ({
      tasks: [task({
        id: 'task-live',
        outputImages: ['image-live'],
        rawResponsePayload,
        sourceMode: 'agent',
        agentRoundId: 'round-a',
        agentToolCallId: 'live-call',
      })],
      agentConversations: state.agentConversations.map((conversation) => ({
        ...conversation,
        rounds: conversation.rounds.map((round) => round.id === 'round-a'
          ? {
              ...round,
              responseOutput: [
                { type: 'message', content: [{ type: 'output_text', text: '已生成两张图。' }] },
                { type: 'image_generation_call', id: 'deleted-call' },
                { type: 'image_generation_call', id: 'live-call' },
              ],
            }
          : round,
        ),
      })),
    }))

    await submitAgentMessage()
    await vi.waitFor(() => expect(callAgentResponsesApi).toHaveBeenCalledTimes(1))

    const input = vi.mocked(callAgentResponsesApi).mock.calls[0][0].input
    const serializedInput = JSON.stringify(input)
    expect(serializedInput).toContain('live-base64')
    expect(serializedInput).toContain('input_image')
    expect(serializedInput).not.toContain('deleted-base64')
    expect(serializedInput).not.toContain('live-call')
    expect(serializedInput).not.toContain('image_generation_call')
  })

  it('hydrates stripped task payload image results from stored images when building context', async () => {
    await putImage({ id: 'image-hydrate', dataUrl: 'data:image/png;base64,hydrated-live-base64' })
    const rawResponsePayload = JSON.stringify({
      output: [{ type: 'image_generation_call' }],
    }, null, 2)
    useStore.setState((state) => ({
      tasks: [task({
        id: 'task-live',
        outputImages: ['image-hydrate'],
        rawResponsePayload,
        sourceMode: 'agent',
        agentRoundId: 'round-a',
      })],
      agentConversations: state.agentConversations.map((conversation) => ({
        ...conversation,
        rounds: conversation.rounds.map((round) => round.id === 'round-a'
          ? {
              ...round,
              outputTaskIds: ['task-live'],
              responseOutput: [{ type: 'image_generation_call' }],
            }
          : round,
        ),
      })),
    }))

    await submitAgentMessage()
    await vi.waitFor(() => expect(callAgentResponsesApi).toHaveBeenCalledTimes(1))

    const input = vi.mocked(callAgentResponsesApi).mock.calls[0][0].input
    const serializedInput = JSON.stringify(input)
    expect(serializedInput).toContain('hydrated-live-base64')
  })

  it('restores stripped image results even when legacy tasks lack tool call ids', async () => {
    await putImage({ id: 'image-legacy', dataUrl: 'data:image/png;base64,legacy-live-base64' })
    const rawResponsePayload = JSON.stringify({
      output: [
        { type: 'message', content: [{ type: 'output_text', text: '已生成图片。' }] },
        { type: 'image_generation_call', result: { base64: 'legacy-live-base64' } },
      ],
    }, null, 2)
    useStore.setState((state) => ({
      tasks: [task({
        id: 'legacy-task-live',
        outputImages: ['image-legacy'],
        rawResponsePayload,
        sourceMode: 'agent',
        agentRoundId: 'round-a',
        agentToolCallId: undefined,
      })],
      agentConversations: state.agentConversations.map((conversation) => ({
        ...conversation,
        rounds: conversation.rounds.map((round) => round.id === 'round-a'
          ? {
              ...round,
              outputTaskIds: ['legacy-task-live'],
              responseOutput: [
                { type: 'message', content: [{ type: 'output_text', text: '已生成图片。' }] },
                { type: 'image_generation_call' },
              ],
            }
          : round,
        ),
      })),
    }))

    await submitAgentMessage()
    await vi.waitFor(() => expect(callAgentResponsesApi).toHaveBeenCalledTimes(1))

    const input = vi.mocked(callAgentResponsesApi).mock.calls[0][0].input
    const serializedInput = JSON.stringify(input)
    expect(serializedInput).toContain('legacy-live-base64')
    expect(serializedInput).toContain('input_image')
    expect(serializedInput).not.toContain('image_generation_call')
    expect(serializedInput.match(/已生成图片。/g)).toHaveLength(1)
  })

  it('restores all stripped batch image results after restart', async () => {
    await putImage({ id: 'image-batch-1', dataUrl: 'data:image/png;base64,batch-base64-1' })
    await putImage({ id: 'image-batch-2', dataUrl: 'data:image/png;base64,batch-base64-2' })
    const batchOnePayload = JSON.stringify({
      output: [{ type: 'image_generation_call', id: 'batch-call-1', result: 'batch-base64-1' }],
    }, null, 2)
    const batchTwoPayload = JSON.stringify({
      output: [{ type: 'image_generation_call', id: 'batch-call-2', result: 'batch-base64-2' }],
    }, null, 2)
    useStore.setState((state) => ({
      tasks: [
        task({
          id: 'task-batch-1',
          outputImages: ['image-batch-1'],
          rawResponsePayload: batchOnePayload,
          sourceMode: 'agent',
          agentRoundId: 'round-a',
          agentToolCallId: 'batch-call-1',
          agentBatchCallId: 'batch-fc-1',
        }),
        task({
          id: 'task-batch-2',
          outputImages: ['image-batch-2'],
          rawResponsePayload: batchTwoPayload,
          sourceMode: 'agent',
          agentRoundId: 'round-a',
          agentToolCallId: 'batch-call-2',
          agentBatchCallId: 'batch-fc-1',
        }),
      ],
      agentConversations: state.agentConversations.map((conversation) => ({
        ...conversation,
        rounds: conversation.rounds.map((round) => round.id === 'round-a'
          ? {
              ...round,
              outputTaskIds: ['task-batch-1', 'task-batch-2'],
              responseOutput: [
                { type: 'function_call', name: 'generate_image_batch', call_id: 'batch-fc-1', arguments: '{}' },
                { type: 'function_call_output', call_id: 'batch-fc-1', output: '{"images":[{"id":"1","status":"done"},{"id":"2","status":"done"}]}' },
                { type: 'image_generation_call' },
                { type: 'image_generation_call' },
              ],
            }
          : round,
        ),
      })),
    }))

    await submitAgentMessage()
    await vi.waitFor(() => expect(callAgentResponsesApi).toHaveBeenCalledTimes(1))

    const input = vi.mocked(callAgentResponsesApi).mock.calls[0][0].input
    const serializedInput = JSON.stringify(input)
    expect(serializedInput).toContain('batch-base64-1')
    expect(serializedInput).toContain('batch-base64-2')
    expect(serializedInput).toContain('input_image')
    expect(serializedInput).not.toContain('batch-call-1')
    expect(serializedInput).not.toContain('batch-call-2')
    expect(serializedInput).not.toContain('image_generation_call')
  })

  it('scrubs stored agent response payloads when deleting an output task', async () => {
    const rawResponsePayload = JSON.stringify({
      output: [
        { type: 'message', content: [{ type: 'output_text', text: '已生成两张图。' }] },
        { type: 'image_generation_call', id: 'deleted-call', result: 'deleted-base64' },
        { type: 'image_generation_call', id: 'live-call', result: 'live-base64' },
      ],
    }, null, 2)
    const deletedTask = task({
      id: 'task-deleted',
      outputImages: ['image-deleted'],
      rawResponsePayload,
      sourceMode: 'agent',
      agentConversationId: 'conversation-a',
      agentRoundId: 'round-a',
      agentToolCallId: 'deleted-call',
    })
    const liveTask = task({
      id: 'task-live',
      outputImages: ['image-live'],
      rawResponsePayload,
      sourceMode: 'agent',
      agentConversationId: 'conversation-a',
      agentRoundId: 'round-a',
      agentToolCallId: 'live-call',
    })
    useStore.setState((state) => ({
      tasks: [deletedTask, liveTask],
      agentConversations: state.agentConversations.map((conversation) => ({
        ...conversation,
        rounds: conversation.rounds.map((round) => round.id === 'round-a'
          ? { ...round, outputTaskIds: ['task-deleted', 'task-live'], responseOutput: JSON.parse(rawResponsePayload).output }
          : round,
        ),
      })),
    }))

    await removeTask(deletedTask)

    const state = useStore.getState()
    const serializedConversations = JSON.stringify(state.agentConversations)
    const remainingTaskPayload = state.tasks.find((item) => item.id === 'task-live')?.rawResponsePayload ?? ''
    expect(serializedConversations).not.toContain('deleted-base64')
    expect(remainingTaskPayload).not.toContain('deleted-base64')
    expect(serializedConversations).toContain('live-base64')
    expect(remainingTaskPayload).toContain('live-base64')
  })

  it('does not corrupt batch task payloads when deleting one of the batch tasks', async () => {
    const batchDeletedPayload = JSON.stringify({
      output: [{ type: 'image_generation_call', id: 'batch-deleted-call', result: 'batch-deleted-base64' }],
    }, null, 2)
    const batchLivePayload = JSON.stringify({
      output: [{ type: 'image_generation_call', id: 'batch-live-call', result: 'batch-live-base64' }],
    }, null, 2)
    const batchDeletedTask = task({
      id: 'batch-task-deleted',
      outputImages: ['batch-img-deleted'],
      rawResponsePayload: batchDeletedPayload,
      sourceMode: 'agent',
      agentConversationId: 'conversation-a',
      agentRoundId: 'round-a',
      agentToolCallId: 'batch-deleted-call',
      agentBatchCallId: 'batch-fc-1',
    })
    const batchLiveTask = task({
      id: 'batch-task-live',
      outputImages: ['batch-img-live'],
      rawResponsePayload: batchLivePayload,
      sourceMode: 'agent',
      agentConversationId: 'conversation-a',
      agentRoundId: 'round-a',
      agentToolCallId: 'batch-live-call',
      agentBatchCallId: 'batch-fc-1',
    })
    useStore.setState((state) => ({
      tasks: [batchDeletedTask, batchLiveTask],
      agentConversations: state.agentConversations.map((conversation) => ({
        ...conversation,
        rounds: conversation.rounds.map((round) => round.id === 'round-a'
          ? {
              ...round,
              outputTaskIds: ['batch-task-deleted', 'batch-task-live'],
              responseOutput: [
                { type: 'function_call', name: 'generate_image_batch', call_id: 'batch-fc-1', arguments: '{}' },
                { type: 'function_call_output', call_id: 'batch-fc-1', output: '{"images":[{"id":"1","status":"done"},{"id":"2","status":"done"}]}' },
              ],
            }
          : round,
        ),
      })),
    }))

    await removeTask(batchDeletedTask)

    const state = useStore.getState()
    const liveTaskPayload = state.tasks.find((item) => item.id === 'batch-task-live')?.rawResponsePayload ?? ''
    expect(liveTaskPayload).toContain('batch-live-base64')
    expect(liveTaskPayload).not.toContain('batch-deleted-base64')
    const serializedConversations = JSON.stringify(state.agentConversations)
    expect(serializedConversations).toContain('function_call_output')
    expect(serializedConversations).not.toContain('batch-deleted-base64')
  })

  it('clears only failed gallery tasks', async () => {
    const failedA = task({ id: 'failed-a', status: 'error', error: '生成失败', outputImages: ['failed-image-a'] })
    const failedB = task({ id: 'failed-b', status: 'error', error: '生成失败', outputImages: ['failed-image-b'] })
    const done = task({ id: 'done-task', status: 'done', outputImages: ['done-image'] })
    const running = task({ id: 'running-task', status: 'running', finishedAt: null, elapsed: null })
    useStore.setState({
      tasks: [failedA, done, failedB, running],
      selectedTaskIds: ['failed-a', 'done-task', 'failed-b'],
      showToast: vi.fn(),
    })

    await clearFailedTasks()

    const state = useStore.getState()
    expect(state.tasks.map((item) => item.id)).toEqual(['done-task', 'running-task'])
    expect(state.selectedTaskIds).toEqual(['done-task'])
    expect(state.showToast).toHaveBeenCalledWith('已删除 2 个任务', 'success')
  })

  it('matches partial failures in failed filters and searches error text', () => {
    const partial = task({
      id: 'partial-task',
      status: 'done',
      outputImages: ['done-image-a', 'done-image-b'],
      outputErrors: [{ requestIndex: 2, error: 'Failed to fetch' }],
    })

    expect(taskMatchesFilterStatus(partial, 'error')).toBe(true)
    expect(taskMatchesFilterStatus(partial, 'done')).toBe(true)
    expect(taskMatchesSearchQuery(partial, 'failed to fetch')).toBe(true)
  })

  it('clears partial failure markers without deleting successful outputs', async () => {
    const partial = task({
      id: 'partial-task',
      status: 'done',
      outputImages: ['done-image-a'],
      outputErrors: [{ requestIndex: 1, error: 'Failed to fetch' }],
    })
    useStore.setState({ tasks: [partial], selectedTaskIds: ['partial-task'], showToast: vi.fn() })

    await clearFailedTasks(['partial-task'])

    const state = useStore.getState()
    expect(state.tasks).toHaveLength(1)
    expect(state.tasks[0]).toMatchObject({ id: 'partial-task', outputImages: ['done-image-a'], outputErrors: undefined })
    expect(state.selectedTaskIds).toEqual([])
    expect(state.showToast).toHaveBeenCalledWith('已清除 1 条部分失败记录', 'success')
  })

  it('keeps failed tasks created after the cleanup snapshot', async () => {
    const failedAtConfirmOpen = task({ id: 'failed-at-confirm-open', status: 'error', error: '生成失败' })
    const failedAfterConfirmOpen = task({ id: 'failed-after-confirm-open', status: 'error', error: '生成失败' })
    useStore.setState({ tasks: [failedAtConfirmOpen] })
    const failedTaskIds = useStore.getState().tasks
      .filter((item) => item.status === 'error')
      .map((item) => item.id)
    useStore.setState({ tasks: [failedAtConfirmOpen, failedAfterConfirmOpen] })

    await clearFailedTasks(failedTaskIds)

    expect(useStore.getState().tasks.map((item) => item.id)).toEqual(['failed-after-confirm-open'])
  })

  afterEach(async () => {
    await vi.waitFor(() => {
      expect(useStore.getState().agentConversations.flatMap((conversation) => conversation.rounds).every((round) => round.status !== 'running')).toBe(true)
    })
  })
})

describe('task deletion', () => {
  beforeEach(async () => {
    await clearTasks()
    await clearImages()
    await clearAgentConversations()
    vi.mocked(callImageApi).mockReset().mockResolvedValue({ images: [], actualParams: {}, actualParamsList: [], revisedPrompts: [] })
    vi.mocked(commitTaskDeletion).mockReset().mockImplementation(commitTaskDeletionImplementation)
    vi.mocked(deleteDbImage).mockReset().mockImplementation(deleteDbImageImplementation)
    vi.mocked(getFalQueuedImageResult).mockReset().mockResolvedValue({ images: [], actualParams: {}, actualParamsList: [], revisedPrompts: [] })
    vi.mocked(removeKeyedBackgroundFromDataUrl).mockReset().mockImplementation(async (dataUrl) => `transparent:${dataUrl}`)
    useStore.setState({
      tasks: [],
      selectedTaskIds: [],
      inputImages: [],
      maskDraft: null,
      maskEditorImageId: null,
      galleryInputDraft: null,
      agentInputDrafts: {},
      agentConversations: [],
      streamPreviews: {},
      streamPreviewSlots: {},
      detailTaskId: null,
      reusedTaskApiProfileId: null,
      reusedTaskApiProfileName: null,
      reusedTaskApiProfileMissing: false,
      showToast: vi.fn(),
      setConfirmDialog: vi.fn(),
    })
  })

  it('removes a deleted task from the current selection', async () => {
    const deleted = task({ id: 'task-deleted' })
    const remaining = task({ id: 'task-remaining' })
    await putDbTask(deleted)
    await putDbTask(remaining)
    useStore.setState({ tasks: [deleted, remaining], selectedTaskIds: [deleted.id, remaining.id] })

    await removeTask(deleted)

    const state = useStore.getState()
    expect(state.tasks.map((item) => item.id)).toEqual([remaining.id])
    expect(state.selectedTaskIds).toEqual([remaining.id])
    expect((await getAllTasks()).map((item) => item.id)).toEqual([remaining.id])
    expect(state.showToast).toHaveBeenCalledWith('任务已删除', 'success')
  })

  it('still deletes the target DB record when sibling payload persistence fails', async () => {
    const rawResponsePayload = JSON.stringify({
      output: [
        { type: 'image_generation_call', id: 'deleted-call', result: 'deleted' },
        { type: 'image_generation_call', id: 'live-call', result: 'live' },
      ],
    })
    const deleted = task({
      id: 'task-deleted',
      sourceMode: 'agent',
      agentConversationId: 'conversation-a',
      agentRoundId: 'round-a',
      agentToolCallId: 'deleted-call',
    })
    const remaining = task({
      id: 'task-live',
      rawResponsePayload,
      sourceMode: 'agent',
      agentConversationId: 'conversation-a',
      agentRoundId: 'round-a',
      agentToolCallId: 'live-call',
    })
    const conversation = agentConversation({
      rounds: [{
        id: 'round-a',
        index: 1,
        userMessageId: 'message-a',
        prompt: 'prompt',
        inputImageIds: [],
        outputTaskIds: [deleted.id, remaining.id],
        responseOutput: JSON.parse(rawResponsePayload).output,
        status: 'done',
        error: null,
        createdAt: 1,
        finishedAt: 2,
      }],
    })
    await putDbTask(deleted)
    await putDbTask(remaining)
    await putAgentConversation(conversation)
    useStore.setState({ tasks: [deleted, remaining], agentConversations: [conversation] })
    vi.mocked(commitTaskDeletion).mockRejectedValueOnce(new Error('payload write failed'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await removeTask(deleted)

    expect((await getAllTasks()).map((item) => item.id)).toEqual([remaining.id])
    expect(useStore.getState().tasks[0].rawResponsePayload).not.toContain('deleted-call')
    expect((await getAllTasks())[0].rawResponsePayload).not.toContain('deleted-call')
    expect(JSON.stringify(await getAllAgentConversations())).not.toContain('deleted-call')
    expect(warn).toHaveBeenCalledWith('原子清理任务关联数据失败，改用逐项持久化', expect.any(Error))
    warn.mockRestore()
  })

  it('keeps Agent conversation references unchanged for unrelated gallery deletion', async () => {
    const conversations = [agentConversation({
      rounds: [{
        id: 'round-a',
        index: 1,
        userMessageId: 'message-a',
        prompt: 'prompt',
        inputImageIds: [],
        outputTaskIds: ['agent-task'],
        responseOutput: [{ type: 'image_generation_call', id: 'agent-call', result: 'agent-result' }],
        status: 'done',
        error: null,
        createdAt: 1,
        finishedAt: 2,
      }],
    })]
    const galleryTask = task({ id: 'gallery-task' })
    useStore.setState({ tasks: [galleryTask], agentConversations: conversations })

    await removeTask(galleryTask)

    expect(useStore.getState().agentConversations).toBe(conversations)
  })

  it('matches anonymous image items after identified items when scrubbing', async () => {
    const live = task({
      id: 'task-live',
      sourceMode: 'agent',
      agentConversationId: 'conversation-a',
      agentRoundId: 'round-a',
      agentToolCallId: 'live-call',
    })
    const deleted = task({
      id: 'task-deleted',
      sourceMode: 'agent',
      agentConversationId: 'conversation-a',
      agentRoundId: 'round-a',
    })
    useStore.setState({
      tasks: [live, deleted],
      agentConversations: [agentConversation({
        rounds: [{
          id: 'round-a',
          index: 1,
          userMessageId: 'message-a',
          prompt: 'prompt',
          inputImageIds: [],
          outputTaskIds: [live.id, deleted.id],
          responseOutput: [
            { type: 'image_generation_call', id: 'live-call', result: 'live-result' },
            { type: 'image_generation_call', result: 'anonymous-deleted-result' },
          ],
          status: 'done',
          error: null,
          createdAt: 1,
          finishedAt: 2,
        }],
      })],
    })

    await removeTask(deleted)

    const output = JSON.stringify(useStore.getState().agentConversations[0].rounds[0].responseOutput)
    expect(output).toContain('live-result')
    expect(output).not.toContain('anonymous-deleted-result')
  })

  it.each([
    { label: 'first', deletedIndex: 0, liveId: 'duplicate_2', livePrompt: 'second prompt' },
    { label: 'second', deletedIndex: 1, liveId: 'duplicate', livePrompt: 'first prompt' },
  ])('migrates legacy duplicate batch ids when deleting the $label occurrence', async ({ deletedIndex, liveId, livePrompt }) => {
    const functionCall = {
      type: 'function_call',
      name: 'generate_image_batch',
      call_id: 'legacy-batch-call',
      arguments: JSON.stringify({ images: [
        { id: ' duplicate ', prompt: ' first prompt ' },
        { id: 'duplicate', prompt: 'second prompt' },
        { prompt: 'missing prompt' },
        { id: 'skipped', prompt: '   ' },
      ] }),
    }
    const functionOutput = {
      type: 'function_call_output',
      call_id: 'legacy-batch-call',
      output: JSON.stringify({ images: [
        { id: 'duplicate', status: 'done' },
        { id: 'duplicate', status: 'done' },
        { id: 'image_3', status: 'done' },
      ] }),
    }
    const rawResponsePayload = JSON.stringify({ output: [functionCall, functionOutput] })
    const batchTasks = [
      task({
        id: 'legacy-task-first',
        prompt: 'first prompt',
        rawResponsePayload,
        sourceMode: 'agent',
        agentConversationId: 'conversation-a',
        agentRoundId: 'round-a',
        agentToolCallId: 'legacy-tool-first',
        agentBatchCallId: 'legacy-batch-call',
      }),
      task({
        id: 'legacy-task-second',
        prompt: 'second prompt',
        rawResponsePayload,
        sourceMode: 'agent',
        agentConversationId: 'conversation-a',
        agentRoundId: 'round-a',
        agentToolCallId: 'legacy-tool-second',
        agentBatchCallId: 'legacy-batch-call',
      }),
      task({
        id: 'legacy-task-missing',
        prompt: 'missing prompt',
        rawResponsePayload,
        sourceMode: 'agent',
        agentConversationId: 'conversation-a',
        agentRoundId: 'round-a',
        agentToolCallId: 'legacy-tool-missing',
        agentBatchCallId: 'legacy-batch-call',
      }),
    ]
    const trigger = task({
      id: 'legacy-cleanup-trigger',
      sourceMode: 'agent',
      agentConversationId: 'conversation-a',
      agentRoundId: 'round-a',
      agentBatchCallId: 'legacy-batch-call',
    })
    useStore.setState({
      tasks: [...batchTasks, trigger],
      agentConversations: [agentConversation({
        rounds: [{
          id: 'round-a',
          index: 1,
          userMessageId: 'message-a',
          prompt: 'prompt',
          inputImageIds: [],
          outputTaskIds: batchTasks.map((item) => item.id),
          responseOutput: [functionCall, functionOutput],
          status: 'done',
          error: null,
          createdAt: 1,
          finishedAt: 2,
        }],
      })],
    })
    for (const item of batchTasks) await putDbTask(item)

    await removeTask(batchTasks[deletedIndex])

    const roundOutput = useStore.getState().agentConversations[0].rounds[0].responseOutput ?? []
    const cleanedCall = roundOutput.find((item) => item.type === 'function_call')
    const cleanedOutput = roundOutput.find((item) => item.type === 'function_call_output')
    expect(JSON.parse(cleanedCall?.arguments ?? '{}').images).toEqual([
      { id: liveId, prompt: livePrompt },
      { id: 'image_3', prompt: 'missing prompt' },
    ])
    expect(JSON.parse(typeof cleanedOutput?.output === 'string' ? cleanedOutput.output : '{}').images).toEqual([
      { id: liveId, status: 'done' },
      { id: 'image_3', status: 'done' },
    ])
    expect(useStore.getState().tasks.find((item) => item.id.startsWith('legacy-task'))?.agentBatchItemId).toBeUndefined()
    const firstCleanup = JSON.stringify(roundOutput)

    await removeTask(trigger)

    expect(JSON.stringify(useStore.getState().agentConversations[0].rounds[0].responseOutput)).toBe(firstCleanup)
    const persistedPayload = (await getAllTasks()).find((item) => item.id.startsWith('legacy-task'))?.rawResponsePayload ?? ''
    expect(JSON.parse(persistedPayload).output.find((item: { type: string }) => item.type === 'function_call_output')).toMatchObject({
      output: JSON.stringify({ images: [
        { id: liveId, status: 'done' },
        { id: 'image_3', status: 'done' },
      ] }),
    })
  })

  it('restores an orphan image and thumbnail referenced during the check-delete window', async () => {
    const deleteImage = vi.mocked(deleteDbImage).getMockImplementation()!
    vi.mocked(deleteDbImage).mockImplementationOnce(async (id) => {
      await deleteImage(id)
      useStore.setState({ tasks: [task({ id: 'new-task', inputImageIds: [id] })] })
    })
    await putImage({ id: 'referenced-late', dataUrl: 'data:image/png;base64,second', createdAt: 1 })
    await putImageThumbnail({
      id: 'referenced-late',
      thumbnailDataUrl: 'data:image/webp;base64,thumb',
      width: 10,
      height: 10,
      thumbnailVersion: 2,
    })
    const deleted = task({ id: 'task-deleted', outputImages: ['referenced-late'] })
    useStore.setState({ tasks: [deleted] })

    await removeTask(deleted)

    await expect(getImage('referenced-late')).resolves.toMatchObject({ dataUrl: 'data:image/png;base64,second' })
    await expect(getStoredImageThumbnail('referenced-late')).resolves.toMatchObject({ thumbnailDataUrl: 'data:image/webp;base64,thumb', thumbnailVersion: 2 })
    expect(deleteDbImage).toHaveBeenCalledTimes(1)
  })

  it('does not open deleted gallery task details after a late rejection', async () => {
    const request = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    vi.mocked(callImageApi).mockImplementationOnce(() => request.promise)
    useStore.setState({
      settings: { ...DEFAULT_SETTINGS, apiKey: 'test-key' },
      appMode: 'gallery',
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
    })

    await submitTask()
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledTimes(1))
    await removeTask(useStore.getState().tasks[0])
    request.reject(new Error('late gallery rejection'))
    await request.promise.catch(() => {})

    expect(useStore.getState().tasks).toEqual([])
    expect(useStore.getState().detailTaskId).toBeNull()
  })

  it('does not schedule fal recovery after a deleted task rejects late', async () => {
    const request = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    const falProfile = createDefaultFalProfile({ id: 'fal-profile', apiKey: 'fal-key' })
    vi.mocked(callImageApi).mockImplementationOnce((opts) => {
      opts.onFalRequestEnqueued?.({ requestId: 'fal-request', endpoint: 'fal-endpoint' })
      return request.promise
    })
    useStore.setState({
      settings: normalizeSettings({ ...DEFAULT_SETTINGS, profiles: [falProfile], activeProfileId: falProfile.id }),
      appMode: 'gallery',
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
    })

    await submitTask()
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledTimes(1))
    await removeTask(useStore.getState().tasks[0])
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    request.reject(new Error('Failed to fetch'))
    await request.promise.catch(() => {})

    expect(useStore.getState().tasks).toEqual([])
    expect(setTimeoutSpy).not.toHaveBeenCalled()
    setTimeoutSpy.mockRestore()
  })

  it('does not schedule custom recovery after a deleted task rejects late', async () => {
    const request = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    const customProfile = {
      ...createDefaultOpenAIProfile({ id: 'custom-profile', apiKey: 'custom-key', apiMode: 'images' }),
      provider: 'custom-async',
    }
    vi.mocked(callImageApi).mockImplementationOnce((opts) => {
      opts.onCustomTaskEnqueued?.({ taskId: 'custom-task' })
      return request.promise
    })
    useStore.setState({
      settings: normalizeSettings({
        ...DEFAULT_SETTINGS,
        profiles: [customProfile],
        agentProfiles: undefined,
        activeProfileId: customProfile.id,
        customProviders: [{
          id: 'custom-async',
          name: 'Custom Async',
          submit: { path: 'submit', taskIdPath: 'data.id' },
          poll: {
            path: 'tasks/{task_id}',
            statusPath: 'data.status',
            successValues: ['done'],
            failureValues: ['failed'],
            result: { imageUrlPaths: ['data.images.*.url'] },
          },
        }],
      }),
      appMode: 'gallery',
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
    })

    await submitTask()
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledTimes(1))
    await removeTask(useStore.getState().tasks[0])
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    request.reject(new Error('Failed to fetch'))
    await request.promise.catch(() => {})

    expect(useStore.getState().tasks).toEqual([])
    expect(setTimeoutSpy).not.toHaveBeenCalled()
    expect(useStore.getState().detailTaskId).toBeNull()
    setTimeoutSpy.mockRestore()
  })

  it('preserves concurrent task deletion, creation, and updates', async () => {
    const rawResponsePayload = JSON.stringify({
      output: [
        { type: 'image_generation_call', id: 'call-a', result: 'base64-a' },
        { type: 'image_generation_call', id: 'call-b', result: 'base64-b' },
      ],
    })
    const deletedA = task({ id: 'task-a', sourceMode: 'agent', agentConversationId: 'conversation-a', agentRoundId: 'round-a', agentToolCallId: 'call-a' })
    const deletedB = task({ id: 'task-b', sourceMode: 'agent', agentConversationId: 'conversation-a', agentRoundId: 'round-a', agentToolCallId: 'call-b' })
    const existing = task({ id: 'task-existing', rawResponsePayload, sourceMode: 'agent', agentConversationId: 'conversation-a', agentRoundId: 'round-a' })
    const created = task({ id: 'task-created' })
    await putDbTask(deletedA)
    await putDbTask(deletedB)
    await putDbTask(existing)
    useStore.setState({
      tasks: [deletedA, deletedB, existing],
      selectedTaskIds: [deletedA.id, deletedB.id],
      agentConversations: [agentConversation({
        rounds: [{
          id: 'round-a',
          index: 1,
          userMessageId: 'message-a',
          prompt: 'prompt',
          inputImageIds: [],
          outputTaskIds: [deletedA.id, deletedB.id],
          responseOutput: JSON.parse(rawResponsePayload).output,
          status: 'done',
          error: null,
          createdAt: 1,
          finishedAt: 2,
        }],
      })],
    })
    const firstCommitStarted = deferred<void>()
    const releaseFirstCommit = deferred<void>()
    let transactionQueue = Promise.resolve()
    let commitCount = 0
    vi.mocked(commitTaskDeletion).mockImplementation((...args) => {
      const commitIndex = ++commitCount
      const transaction = transactionQueue.then(async () => {
        if (commitIndex === 1) {
          firstCommitStarted.resolve()
          await releaseFirstCommit.promise
        }
        await commitTaskDeletionImplementation(...args)
        return undefined
      })
      transactionQueue = transaction.catch(() => {})
      return transaction
    })

    const deletionA = removeTask(deletedA)
    await firstCommitStarted.promise
    useStore.setState((state) => ({
      tasks: [created, ...state.tasks.map((item) => item.id === existing.id ? { ...item, prompt: 'updated' } : item)],
    }))
    const createTask = putDbTask(created)
    const updateTask = putDbTask({ ...existing, prompt: 'updated' })
    const deletionB = removeTask(deletedB)
    releaseFirstCommit.resolve()
    await Promise.all([deletionA, deletionB, createTask, updateTask])
    await transactionQueue

    const state = useStore.getState()
    expect(state.tasks.map((item) => item.id)).toEqual([created.id, existing.id])
    expect(state.tasks.find((item) => item.id === existing.id)?.prompt).toBe('updated')
    expect(state.tasks.find((item) => item.id === existing.id)?.rawResponsePayload).not.toContain('call-a')
    expect(state.tasks.find((item) => item.id === existing.id)?.rawResponsePayload).not.toContain('call-b')
    expect(JSON.stringify(state.agentConversations)).not.toContain('call-a')
    expect(JSON.stringify(state.agentConversations)).not.toContain('call-b')
    expect(state.selectedTaskIds).toEqual([])
    expect(commitTaskDeletion).toHaveBeenCalledTimes(2)
    const firstStoredUpdate = vi.mocked(commitTaskDeletion).mock.calls[0][1].find((item) => item.id === existing.id)
    const secondStoredUpdate = vi.mocked(commitTaskDeletion).mock.calls[1][1].find((item) => item.id === existing.id)
    expect(firstStoredUpdate?.rawResponsePayload).not.toContain('call-a')
    expect(firstStoredUpdate?.rawResponsePayload).toContain('call-b')
    expect(secondStoredUpdate?.prompt).toBe('updated')
    expect(secondStoredUpdate?.rawResponsePayload).not.toContain('call-a')
    expect(secondStoredUpdate?.rawResponsePayload).not.toContain('call-b')
    const storedTasks = await getAllTasks()
    expect(storedTasks.map((item) => item.id).sort()).toEqual([created.id, existing.id].sort())
    expect(storedTasks.find((item) => item.id === existing.id)?.prompt).toBe('updated')
    expect(storedTasks.find((item) => item.id === existing.id)?.rawResponsePayload).not.toContain('call-a')
    expect(storedTasks.find((item) => item.id === existing.id)?.rawResponsePayload).not.toContain('call-b')
    const storedConversations = await getAllAgentConversations()
    expect(JSON.stringify(storedConversations)).not.toContain('call-a')
    expect(JSON.stringify(storedConversations)).not.toContain('call-b')
  })

  it('counts duplicate and missing ids only when they match an existing task', async () => {
    const deleted = task({ id: 'task-deleted' })
    const remaining = task({ id: 'task-remaining' })
    await putDbTask(deleted)
    await putDbTask(remaining)
    useStore.setState({ tasks: [deleted, remaining], selectedTaskIds: [deleted.id, 'task-missing'] })

    await removeMultipleTasks([deleted.id, deleted.id, 'task-missing'])

    const state = useStore.getState()
    expect(state.tasks.map((item) => item.id)).toEqual([remaining.id])
    expect(state.selectedTaskIds).toEqual([])
    expect((await getAllTasks()).map((item) => item.id)).toEqual([remaining.id])
    expect(state.showToast).toHaveBeenCalledWith('已删除 1 个任务', 'success')
  })

  it('does not show a success toast when no task id exists', async () => {
    const showToast = vi.fn()
    useStore.setState({ selectedTaskIds: ['task-missing'], showToast })

    await removeMultipleTasks(['task-missing', 'task-missing'])
    await removeTask(task({ id: 'another-missing-task' }))

    expect(useStore.getState().selectedTaskIds).toEqual([])
    expect(showToast).not.toHaveBeenCalled()
  })

  it('removes gallery output images stored while the task is being deleted', async () => {
    const { callImageApi } = await import('./lib/api')
    const postProcess = deferred<string>()
    vi.mocked(callImageApi).mockResolvedValueOnce({
      images: ['data:image/png;base64,late-gallery-output'],
      actualParams: {},
      actualParamsList: [],
      revisedPrompts: [],
    })
    vi.mocked(removeKeyedBackgroundFromDataUrl).mockImplementationOnce(() => postProcess.promise)
    useStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        apiKey: 'test-key',
        profiles: DEFAULT_SETTINGS.profiles.map((profile) => ({ ...profile, transparentBackgroundMethod: 'local' })),
      },
      appMode: 'gallery',
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS, output_format: 'png', transparent_output: true },
    })

    await submitTask()
    await vi.waitFor(() => expect(removeKeyedBackgroundFromDataUrl).toHaveBeenCalledTimes(1))
    const runningTask = useStore.getState().tasks[0]
    expect(runningTask?.status).toBe('running')
    expect(await getAllImageIds()).toHaveLength(1)

    await removeTask(runningTask)
    postProcess.resolve('data:image/png;base64,late-transparent-output')
    await postProcess.promise
    await vi.waitFor(async () => expect(await getAllImageIds()).toEqual([]))

    expect(useStore.getState().tasks).toEqual([])
    expect(await getAllImageIds()).toEqual([])
  })

  it('clears stream previews and ignores partial images arriving after deletion', async () => {
    const { callImageApi } = await import('./lib/api')
    let emitPartialImage: () => void = () => {}
    const request = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    vi.mocked(callImageApi).mockImplementationOnce((opts) => {
      emitPartialImage = () => opts.onPartialImage?.({ image: 'data:image/png;base64,partial', requestIndex: 1 })
      return request.promise
    })
    useStore.setState({
      settings: { ...DEFAULT_SETTINGS, apiKey: 'test-key' },
      appMode: 'gallery',
      prompt: 'prompt',
      params: { ...DEFAULT_PARAMS },
    })

    await submitTask()
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledTimes(1))
    const runningTask = useStore.getState().tasks[0]
    emitPartialImage()
    expect(useStore.getState().streamPreviews[runningTask.id]).toContain('partial')
    expect(useStore.getState().streamPreviewSlots[runningTask.id]?.['1']).toContain('partial')

    await removeTask(runningTask)
    expect(useStore.getState().streamPreviews[runningTask.id]).toBeUndefined()
    expect(useStore.getState().streamPreviewSlots[runningTask.id]).toBeUndefined()
    emitPartialImage()
    expect(useStore.getState().streamPreviews[runningTask.id]).toBeUndefined()
    expect(useStore.getState().streamPreviewSlots[runningTask.id]).toBeUndefined()

    request.resolve({ images: [], actualParams: {}, actualParamsList: [], revisedPrompts: [] })
    await request.promise
    await vi.waitFor(() => {
      expect(useStore.getState().tasks).toEqual([])
      expect(useStore.getState().streamPreviews[runningTask.id]).toBeUndefined()
      expect(useStore.getState().streamPreviewSlots[runningTask.id]).toBeUndefined()
    })
  })

  afterEach(async () => {
    await vi.waitFor(() => {
      expect(useStore.getState().agentConversations.flatMap((conversation) => conversation.rounds).every((round) => round.status !== 'running')).toBe(true)
    })
  })

  it('keeps deleted-task images that remain referenced by tasks, Agent state, or drafts', async () => {
    const imageIds = ['shared-task', 'shared-agent', 'shared-agent-draft', 'shared-gallery-draft', 'orphan']
    for (const id of imageIds) await putImage({ id, dataUrl: `data:image/png;base64,${id}` })

    const deleted = task({ id: 'task-deleted', outputImages: imageIds })
    const remaining = task({ id: 'task-remaining', inputImageIds: ['shared-task'] })
    useStore.setState({
      tasks: [deleted, remaining],
      agentConversations: [agentConversation({
        rounds: [{
          id: 'round-a',
          index: 1,
          userMessageId: 'message-a',
          prompt: 'prompt',
          inputImageIds: ['shared-agent'],
          outputTaskIds: [],
          status: 'done',
          error: null,
          createdAt: 1,
          finishedAt: 2,
        }],
      })],
      agentInputDrafts: {
        'conversation-draft': {
          prompt: '',
          inputImages: [{ id: 'shared-agent-draft', dataUrl: '' }],
          maskDraft: null,
          maskEditorImageId: null,
          updatedAt: 1,
        },
      },
      galleryInputDraft: {
        prompt: '',
        inputImages: [{ id: 'shared-gallery-draft', dataUrl: '' }],
        maskDraft: null,
        maskEditorImageId: null,
        updatedAt: 1,
      },
    })

    await removeTask(deleted)

    await expect(getImage('shared-task')).resolves.toBeDefined()
    await expect(getImage('shared-agent')).resolves.toBeDefined()
    await expect(getImage('shared-agent-draft')).resolves.toBeDefined()
    await expect(getImage('shared-gallery-draft')).resolves.toBeDefined()
    await expect(getImage('orphan')).resolves.toBeUndefined()
  })

  it('scrubs Agent raw payloads through the batch deletion path', async () => {
    const rawResponsePayload = JSON.stringify({
      output: [
        { type: 'image_generation_call', id: 'deleted-call', result: 'deleted-base64' },
        { type: 'image_generation_call', id: 'live-call', result: 'live-base64' },
      ],
    }, null, 2)
    const deleted = task({
      id: 'task-deleted',
      rawResponsePayload,
      sourceMode: 'agent',
      agentConversationId: 'conversation-a',
      agentRoundId: 'round-a',
      agentToolCallId: 'deleted-call',
    })
    const remaining = task({
      id: 'task-remaining',
      rawResponsePayload,
      sourceMode: 'agent',
      agentConversationId: 'conversation-a',
      agentRoundId: 'round-a',
      agentToolCallId: 'live-call',
    })
    await putDbTask(deleted)
    await putDbTask(remaining)
    useStore.setState({
      tasks: [deleted, remaining],
      agentConversations: [agentConversation({
        rounds: [{
          id: 'round-a',
          index: 1,
          userMessageId: 'message-a',
          prompt: 'prompt',
          inputImageIds: [],
          outputTaskIds: [deleted.id, remaining.id],
          responseOutput: JSON.parse(rawResponsePayload).output,
          status: 'done',
          error: null,
          createdAt: 1,
          finishedAt: 2,
        }],
      })],
    })

    await removeMultipleTasks([deleted.id])

    const state = useStore.getState()
    const remainingPayload = state.tasks[0].rawResponsePayload ?? ''
    expect(remainingPayload).not.toContain('deleted-base64')
    expect(remainingPayload).toContain('live-base64')
    expect(JSON.stringify(state.agentConversations)).not.toContain('deleted-base64')
    const persistedPayload = (await getAllTasks())[0].rawResponsePayload ?? ''
    expect(persistedPayload).not.toContain('deleted-call')
    expect(persistedPayload).toContain('live-call')
  })
})

describe('agent built-in image tool failure', () => {
  const responsesProfile = createDefaultOpenAIProfile({
    id: 'responses-profile',
    apiKey: 'test-key',
    apiMode: 'responses',
    model: DEFAULT_RESPONSES_MODEL,
    streamImages: true,
  })

  beforeEach(async () => {
    await clearTasks()
    await clearImages()
    await clearAgentConversations()
    vi.mocked(callAgentResponsesApi).mockReset()
    vi.mocked(callImageApi).mockReset()
    vi.mocked(callBatchImageSingle).mockReset().mockImplementation(callBatchImageSingleImplementation)
    useStore.setState({
      settings: normalizeSettings({
        ...DEFAULT_SETTINGS,
        apiKey: 'test-key',
        apiMode: 'responses',
        model: DEFAULT_RESPONSES_MODEL,
        streamImages: true,
        profiles: [responsesProfile],
        agentProfiles: undefined,
        activeProfileId: responsesProfile.id,
      }),
      prompt: '画一张图',
      inputImages: [],
      maskDraft: null,
      params: { ...DEFAULT_PARAMS },
      appMode: 'agent',
      tasks: [],
      streamPreviews: {},
      streamPreviewSlots: {},
      agentConversations: [agentConversation({
        id: 'conversation-a',
        activeRoundId: null,
        rounds: [],
        messages: [],
      })],
      activeAgentConversationId: 'conversation-a',
      agentEditingRoundId: null,
      showToast: vi.fn(),
    })
    // 每项用例都重建数据库；显式保存初始会话，模拟该会话已由正常入口创建。
    await putAgentConversation(useStore.getState().agentConversations[0])
  })

  it.each(['hybrid-single', 'hybrid-batch', 'native-batch'])('deleting a waiting Agent card skips its request and preserves other work (%s)', async (mode) => {
    const imageProfile = createDefaultOpenAIProfile({ id: 'image-profile', apiKey: 'image-key', apiMode: 'images' })
    const hybrid = mode !== 'native-batch'
    const single = mode === 'hybrid-single'
    useStore.setState({
      settings: normalizeSettings({
        ...useStore.getState().settings,
        profiles: [responsesProfile, imageProfile], agentProfiles: undefined,
        activeProfileId: responsesProfile.id, agentApiConfigMode: hybrid ? 'hybrid' : 'native',
        agentTextProfileId: responsesProfile.id, agentImageProfileId: imageProfile.id,
      }),
    })
    vi.mocked(callAgentResponsesApi)
      .mockResolvedValueOnce({ text: '', images: [], outputItems: [{
        type: 'function_call', name: single ? 'generate_image' : 'generate_image_batch', call_id: 'waiting-call',
        arguments: JSON.stringify(single ? { id: 'deleted', prompt: 'deleted prompt' } : { images: [
          { id: 'deleted', prompt: 'deleted prompt' }, { id: 'live', prompt: 'live prompt' },
        ] }),
      }] })
      .mockResolvedValue({ text: 'complete', images: [], outputItems: [] })
    const sent = vi.fn()
    vi.mocked(callImageApi).mockImplementation((opts) => enqueueImageRequest(async () => {
      sent(opts.prompt)
      return { images: ['data:image/png;base64,live'], actualParams: {}, actualParamsList: [{}], revisedPrompts: [] }
    }, { signal: opts.signal, isCancelled: opts.isCancelled }))
    vi.mocked(callBatchImageSingle).mockImplementation((opts) => enqueueImageRequest(async () => {
      sent(opts.prompt)
      const image = { dataUrl: 'data:image/png;base64,live' }
      await opts.onImageToolCompleted?.(image)
      return { batchItemId: opts.batchItemId, image, error: null }
    }, { signal: opts.signal, isCancelled: opts.isCancelled }))
    const blocker = deferred<void>()
    const first = Promise.all(Array.from({ length: 10 }, () => enqueueImageRequest(() => blocker.promise)))
    try {
      await submitAgentMessage()
      await vi.waitFor(() => expect(hybrid ? callImageApi : callBatchImageSingle).toHaveBeenCalledTimes(single ? 1 : 2))
      const deleted = useStore.getState().tasks.find((item) => item.prompt === 'deleted prompt')!
      await removeTask(deleted)
    } finally {
      blocker.resolve()
      await first
    }
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0]?.status).toBe('done'))
    expect(sent.mock.calls.map(([prompt]) => prompt)).toEqual(single ? [] : ['live prompt'])
    expect(useStore.getState().tasks).toHaveLength(single ? 0 : 1)
    if (!single) expect(useStore.getState().tasks[0]).toMatchObject({ prompt: 'live prompt', status: 'done' })
    vi.mocked(callBatchImageSingle).mockImplementation(callBatchImageSingleImplementation)
  })

  it.each(['clear', 'stop'])('cancels all waiting Agent requests when the round is cleared or stopped (%s)', async (action) => {
    useStore.setState({ settings: { ...useStore.getState().settings, agentApiConfigMode: 'native' } })
    vi.mocked(callAgentResponsesApi).mockResolvedValueOnce({ text: '', images: [], outputItems: [{
      type: 'function_call', name: 'generate_image_batch', call_id: 'clear-waiting',
      arguments: JSON.stringify({ images: [{ id: 'one', prompt: 'one' }, { id: 'two', prompt: 'two' }] }),
    }] }).mockResolvedValue({ text: 'complete', images: [], outputItems: [] })
    const sent = vi.fn()
    const finished = vi.fn()
    vi.mocked(callBatchImageSingle).mockImplementation((opts) => enqueueImageRequest(async () => {
      sent()
      return { batchItemId: opts.batchItemId, image: null, error: 'unexpected request' }
    }, { signal: opts.signal, isCancelled: opts.isCancelled }).finally(finished))
    const blocker = deferred<void>()
    const first = Promise.all(Array.from({ length: 10 }, () => enqueueImageRequest(() => blocker.promise)))
    try {
      await submitAgentMessage()
      await vi.waitFor(() => expect(callBatchImageSingle).toHaveBeenCalledTimes(2))
      if (action === 'clear') await clearData({ clearTasks: true, clearConfig: false })
      else stopAgentResponse()
    } finally {
      blocker.resolve()
      await first
    }
    await vi.waitFor(() => expect(finished).toHaveBeenCalledTimes(2))
    expect(sent).not.toHaveBeenCalled()
    if (action === 'clear') {
      expect(useStore.getState().tasks).toEqual([])
      expect(useStore.getState().agentConversations).toEqual([])
      expect(await getAllTasks()).toEqual([])
      expect(await getAllAgentConversations()).toEqual([])
    } else {
      await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0]?.status).toBe('error'))
    }
    vi.mocked(callBatchImageSingle).mockImplementation(callBatchImageSingleImplementation)
  })

  it('does not recreate Agent cards when clearing tasks during batch card creation', async () => {
    useStore.setState({ settings: { ...useStore.getState().settings, agentApiConfigMode: 'native' } })
    vi.mocked(callAgentResponsesApi).mockResolvedValueOnce({ text: '', images: [], outputItems: [{
      type: 'function_call', name: 'generate_image_batch', call_id: 'creating-batch',
      arguments: JSON.stringify({ images: [{ id: 'one', prompt: 'one' }, { id: 'two', prompt: 'two' }] }),
    }] })
    const db = await import('./lib/db')
    const putTask = vi.mocked(db.putTask).getMockImplementation()!
    const pending = deferred<void>()
    const putTaskSpy = vi.spyOn(db, 'putTask').mockImplementation(async (task) => {
      const result = await putTask(task)
      if (task.prompt === 'one' && task.status === 'running') await pending.promise
      return result
    })
    try {
      await submitAgentMessage()
      await vi.waitFor(() => expect(useStore.getState().tasks).toHaveLength(1))
      await clearData({ clearTasks: true, clearConfig: false })
      pending.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(useStore.getState().tasks).toEqual([])
      expect(await getAllTasks()).toEqual([])
      expect(callBatchImageSingle).not.toHaveBeenCalled()
    } finally {
      pending.resolve()
      putTaskSpy.mockRestore()
    }
  })

  it('normalizes Agent image params with the Hybrid image profile', async () => {
    const imageProfile = createDefaultOpenAIProfile({
      id: 'codex-image-profile',
      apiKey: 'image-key',
      apiMode: 'images',
      codexCli: true,
    })
    useStore.setState({
      settings: normalizeSettings({
        ...useStore.getState().settings,
        profiles: [responsesProfile, imageProfile],
        agentProfiles: undefined,
        activeProfileId: responsesProfile.id,
        agentApiConfigMode: 'hybrid',
        agentTextProfileId: responsesProfile.id,
        agentImageProfileId: imageProfile.id,
      }),
      params: { ...DEFAULT_PARAMS, size: '2048x2048' },
    })
    vi.mocked(callAgentResponsesApi).mockResolvedValueOnce({
      text: '',
      images: [],
      outputItems: [],
      responseId: 'response-normalized-params',
    })

    await submitAgentMessage()
    await vi.waitFor(() => expect(callAgentResponsesApi).toHaveBeenCalledTimes(1))

    expect(vi.mocked(callAgentResponsesApi).mock.calls[0][0].params.size).toBe('1024x1024')
  })

  it('does not apply Codex text-profile limits to a non-Codex image profile', async () => {
    const textProfile = createDefaultOpenAIProfile({
      ...responsesProfile,
      id: 'codex-text-profile',
      codexCli: true,
    })
    const imageProfile = createDefaultOpenAIProfile({
      id: 'standard-image-profile',
      apiKey: 'image-key',
      apiMode: 'images',
      codexCli: false,
    })
    useStore.setState({
      settings: normalizeSettings({
        ...useStore.getState().settings,
        profiles: [textProfile, imageProfile],
        agentProfiles: undefined,
        activeProfileId: textProfile.id,
        agentApiConfigMode: 'hybrid',
        agentTextProfileId: textProfile.id,
        agentImageProfileId: imageProfile.id,
      }),
      params: { ...DEFAULT_PARAMS, size: '2048x2048', quality: 'high' },
    })
    vi.mocked(callAgentResponsesApi).mockResolvedValueOnce({
      text: '',
      images: [],
      outputItems: [],
      responseId: 'response-standard-image-params',
    })

    await submitAgentMessage()
    await vi.waitFor(() => expect(callAgentResponsesApi).toHaveBeenCalledTimes(1))

    expect(vi.mocked(callAgentResponsesApi).mock.calls[0][0].params).toMatchObject({
      size: '2048x2048',
      quality: 'high',
    })
  })

  it('does not commit or report a deleted Hybrid single-image result', async () => {
    const imageProfile = createDefaultOpenAIProfile({ id: 'image-profile', apiKey: 'image-key', apiMode: 'images' })
    const request = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    useStore.setState({
      settings: normalizeSettings({
        ...useStore.getState().settings,
        profiles: [responsesProfile, imageProfile],
        agentProfiles: undefined,
        activeProfileId: responsesProfile.id,
        agentApiConfigMode: 'hybrid',
        agentTextProfileId: responsesProfile.id,
        agentImageProfileId: imageProfile.id,
        agentMaxToolRounds: 1,
      }),
    })
    vi.mocked(callAgentResponsesApi).mockResolvedValueOnce({
      text: '',
      images: [],
      outputItems: [{
        type: 'function_call',
        name: 'generate_image',
        call_id: 'hybrid-single-call',
        arguments: JSON.stringify({ id: 'single', prompt: 'single prompt' }),
      }],
      responseId: 'response-function',
    })
    vi.mocked(callImageApi).mockImplementationOnce(() => request.promise)

    await submitAgentMessage()
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledTimes(1))
    const runningTask = useStore.getState().tasks.find((item) => item.agentToolCallId === 'hybrid-single-call')
    expect(runningTask).toBeDefined()
    await removeTask(runningTask!)
    request.resolve({
      images: ['data:image/png;base64,deleted-hybrid-single'],
      actualParams: {},
      actualParamsList: [{}],
      revisedPrompts: ['single prompt'],
    })

    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0]?.status).toBe('done'))
    const conversation = useStore.getState().agentConversations[0]
    expect(useStore.getState().tasks).toEqual([])
    expect(callAgentResponsesApi).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(conversation.rounds[0].responseOutput)).not.toContain('hybrid-single-call')
    expect(conversation.messages.find((message) => message.role === 'assistant')?.content).not.toContain('已达到最大工具调用次数')
  })

  it('reports only committed Hybrid batch results and counts only those tools', async () => {
    const imageProfile = createDefaultOpenAIProfile({ id: 'image-profile', apiKey: 'image-key', apiMode: 'images' })
    const deletedRequest = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    const liveRequest = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    useStore.setState({
      settings: normalizeSettings({
        ...useStore.getState().settings,
        profiles: [responsesProfile, imageProfile],
        agentProfiles: undefined,
        activeProfileId: responsesProfile.id,
        agentApiConfigMode: 'hybrid',
        agentTextProfileId: responsesProfile.id,
        agentImageProfileId: imageProfile.id,
        agentMaxToolRounds: 3,
      }),
    })
    vi.mocked(callAgentResponsesApi)
      .mockResolvedValueOnce({
        text: '',
        images: [],
        outputItems: [{
          type: 'function_call',
          name: 'generate_image_batch',
          call_id: 'hybrid-batch-call',
          arguments: JSON.stringify({ images: [
            { id: 'deleted-item', prompt: 'deleted prompt' },
            { id: 'live-item', prompt: 'live prompt' },
          ] }),
        }],
        responseId: 'response-batch-function',
      })
      .mockResolvedValueOnce({
        text: 'batch complete',
        images: [],
        outputItems: [{ type: 'message', content: [{ type: 'output_text', text: 'batch complete' }] }],
        responseId: 'response-batch-done',
      })
    vi.mocked(callImageApi)
      .mockImplementationOnce(() => deletedRequest.promise)
      .mockImplementationOnce(() => liveRequest.promise)

    await submitAgentMessage()
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledTimes(2))
    expect(vi.mocked(callImageApi).mock.calls.every(([request]) => request.agentBatch === true)).toBe(true)
    expect(useStore.getState().tasks.filter((item) => item.agentBatchCallId === 'hybrid-batch-call')).toHaveLength(2)
    const deletedTask = useStore.getState().tasks.find((item) => item.prompt === 'deleted prompt')
    expect(deletedTask).toBeDefined()
    expect(deletedTask).toMatchObject({ agentBatchCallId: 'hybrid-batch-call' })
    await removeTask(deletedTask!)
    expect(JSON.stringify(useStore.getState().agentConversations[0].rounds[0].responseOutput)).not.toContain('deleted-item')
    deletedRequest.resolve({ images: ['data:image/png;base64,deleted-batch'], actualParams: {}, actualParamsList: [{}], revisedPrompts: ['deleted prompt'] })
    liveRequest.resolve({ images: ['data:image/png;base64,live-batch'], actualParams: {}, actualParamsList: [{}], revisedPrompts: ['live prompt'] })

    await vi.waitFor(() => expect(callAgentResponsesApi).toHaveBeenCalledTimes(2))
    const continuationInput = JSON.stringify(vi.mocked(callAgentResponsesApi).mock.calls[1][0].input)
    expect(continuationInput).not.toContain('deleted-item')
    expect(continuationInput).not.toContain('deleted prompt')
    expect(continuationInput).toContain('live-item')
    expect(continuationInput).toContain('\\"status\\":\\"done\\"')
    expect(continuationInput).toContain('Tool-call budget: 1/3 used.')
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0]?.status).toBe('done'))
    expect(useStore.getState().tasks).toHaveLength(1)
    expect(useStore.getState().tasks[0]).toMatchObject({ prompt: 'live prompt', status: 'done' })
    const finalOutput = JSON.stringify(useStore.getState().agentConversations[0].rounds[0].responseOutput)
    expect(finalOutput).not.toContain('deleted-item')
    expect(finalOutput).toContain('live-item')
    expect(finalOutput).toContain('function_call_output')
  })

  it('Agent 带参考图连续发送只创建一个轮次并请求一次', async () => {
    await putImage({ ...imageA, source: 'upload', createdAt: 1 })
    useStore.setState({ inputImages: [imageA] })
    vi.mocked(callAgentResponsesApi).mockResolvedValue({ text: '完成', images: [], outputItems: [] })
    await Promise.all([submitAgentMessage(), submitAgentMessage()])
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0]?.status).toBe('done'))
    expect(callAgentResponsesApi).toHaveBeenCalledTimes(1)
    expect(useStore.getState().agentConversations[0].rounds).toHaveLength(1)
  })

  it('Agent 保存参考图期间重试上一轮不会启动并行请求', async () => {
    vi.mocked(callAgentResponsesApi).mockResolvedValue({ text: '完成', images: [], outputItems: [] })
    await submitAgentMessage()
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0]?.status).toBe('done'))
    const previousRound = useStore.getState().agentConversations[0].rounds[0]
    await putImage({ ...imageA, source: 'upload', createdAt: 1 })
    useStore.setState({ prompt: '修改上传的图片', inputImages: [imageA] })
    await Promise.all([submitAgentMessage(), regenerateAgentAssistantMessage('conversation-a', previousRound.id)])
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds.every((round) => round.status === 'done')).toBe(true))
    expect(useStore.getState().agentConversations[0].rounds).toHaveLength(2)
    expect(callAgentResponsesApi).toHaveBeenCalledTimes(2)
  })

  it('Agent 参考图写入失败后保留草稿并允许再次发送', async () => {
    const db = await import('./lib/db')
    const write = vi.spyOn(db, 'storeImage').mockRejectedValueOnce(new Error('图片存储已满'))
    try {
      await putImage({ ...imageA, source: 'upload', createdAt: 1 })
      useStore.setState({ inputImages: [imageA] })
      await submitAgentMessage()
      expect(useStore.getState().showToast).toHaveBeenCalledWith('图片存储已满', 'error')
      expect(useStore.getState()).toMatchObject({ prompt: '画一张图', inputImages: [imageA] })
      expect(useStore.getState().agentConversations[0].rounds).toHaveLength(0)
      vi.mocked(callAgentResponsesApi).mockResolvedValueOnce({ text: '完成', images: [], outputItems: [] })
      await submitAgentMessage()
      await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0]?.status).toBe('done'))
      expect(callAgentResponsesApi).toHaveBeenCalledTimes(1)
    } finally {
      write.mockRestore()
    }
  })

  it('Agent 停止后立即重试，迟到的取消回调不会停止新请求', async () => {
    const original = deferred<Awaited<ReturnType<typeof callAgentResponsesApi>>>()
    const retry = deferred<Awaited<ReturnType<typeof callAgentResponsesApi>>>()
    vi.mocked(callAgentResponsesApi).mockReturnValueOnce(original.promise).mockReturnValueOnce(retry.promise)
    await submitAgentMessage()
    await vi.waitFor(() => expect(callAgentResponsesApi).toHaveBeenCalledTimes(1))
    const roundId = useStore.getState().agentConversations[0].rounds[0].id
    stopAgentResponse('conversation-a')
    await regenerateAgentAssistantMessage('conversation-a', roundId)
    await vi.waitFor(() => expect(callAgentResponsesApi).toHaveBeenCalledTimes(2))
    original.reject(new Error('旧请求已取消'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    const statusAfterCancel = useStore.getState().agentConversations[0].rounds[0].status
    retry.resolve({ text: '重试完成', images: [], outputItems: [] })
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0].status).toBe('done'))
    expect(statusAfterCancel).toBe('running')
    expect(useStore.getState().agentConversations[0].messages.find((message) => message.role === 'assistant')?.content).toBe('重试完成')
  })

  it.each(['流事件', '最终响应'])('Agent 停止后立即重试，旧图片延迟保存不能改写新轮次（%s）', async (mode) => {
    const db = await import('./lib/db')
    const save = db.storeImageWithSize
    const ready = deferred<void>()
    const finish = deferred<void>()
    const write = vi.spyOn(db, 'storeImageWithSize').mockImplementationOnce(async (...args) => {
      ready.resolve()
      await finish.promise
      return save(...args)
    })
    const retry = deferred<Awaited<ReturnType<typeof callAgentResponsesApi>>>()
    const image = { toolCallId: 'ig_late', dataUrl: 'data:image/png;base64,YQ==' }
    vi.mocked(callAgentResponsesApi).mockImplementationOnce(async (opts) => {
      if (mode === '流事件') await opts.onImageToolCompleted?.(image)
      return { text: '旧回复', images: [image], outputItems: [] }
    }).mockReturnValueOnce(retry.promise)
    try {
      await submitAgentMessage()
      await ready.promise
      const roundId = useStore.getState().agentConversations[0].rounds[0].id
      stopAgentResponse('conversation-a')
      await regenerateAgentAssistantMessage('conversation-a', roundId)
      await vi.waitFor(() => expect(callAgentResponsesApi).toHaveBeenCalledTimes(2))
      finish.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(useStore.getState().agentConversations[0].rounds[0]).toMatchObject({ status: 'running', outputTaskIds: [] })
      expect(useStore.getState().tasks.flatMap((item) => item.outputImages)).toEqual([])
      expect(await getAllImageIds()).toEqual([])
    } finally {
      finish.resolve()
      retry.resolve({ text: '新回复', images: [], outputItems: [] })
      await retry.promise
      write.mockRestore()
    }
  })

  it.each(['另一个会话', '同会话其他轮次'])('Agent 工具编号与%s重复时保留各自原图，同轮重放只保存一次', async (scope) => {
    const oldTask = task({
      id: 'old-tool-task', agentToolCallId: 'ig_shared', agentRoundId: 'older-round',
      agentConversationId: scope === '另一个会话' ? 'another-conversation' : 'conversation-a',
      outputImages: ['older-image'], status: 'done',
    })
    useStore.setState({ tasks: [oldTask] })
    const image = { toolCallId: 'ig_shared', dataUrl: 'data:image/png;base64,YQ==' }
    vi.mocked(callAgentResponsesApi).mockImplementationOnce(async (opts) => {
      await opts.onImageToolStarted?.({ toolCallId: image.toolCallId })
      await opts.onImageToolCompleted?.(image)
      return { text: '完成', images: [image], outputItems: [] }
    })
    await submitAgentMessage()
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0]?.status).toBe('done'))
    const { tasks, agentConversations } = useStore.getState()
    expect(tasks).toHaveLength(2)
    const newTask = tasks.find((item) => item.id !== oldTask.id)!
    expect(agentConversations[0].rounds[0].outputTaskIds).toEqual([newTask.id])
    expect(newTask.outputImages).toHaveLength(1)
    expect(await getImage(newTask.outputImages[0])).toMatchObject({ dataUrl: image.dataUrl })
    expect(await getAllImageIds()).toEqual(newTask.outputImages)
    expect(tasks.find((item) => item.id === oldTask.id)).toEqual(oldTask)
  })

  it('Agent 同轮重放没有流事件的成图时只保存一份结果', async () => {
    const image = { toolCallId: 'ig_replay', dataUrl: 'data:image/png;base64,YQ==' }
    vi.mocked(callAgentResponsesApi).mockResolvedValueOnce({ text: '完成', images: [image, image], outputItems: [] })
    await submitAgentMessage()
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0]?.status).toBe('done'))
    const { tasks, agentConversations } = useStore.getState()
    expect(tasks).toHaveLength(1)
    expect(agentConversations[0].rounds[0].outputTaskIds).toEqual([tasks[0].id])
    expect(await getAllImageIds()).toEqual(tasks[0].outputImages)
  })

  it('混合 Agent 单张改图遇到相同调用重放时只发送一次带原图的请求', async () => {
    const source = { id: 'edit-source', dataUrl: 'data:image/png;base64,c291cmNl' }
    await putImage({ ...source, source: 'upload', createdAt: 1 })
    const imageProfile = createDefaultOpenAIProfile({ id: 'edit-profile', apiMode: 'images', apiKey: 'test-key' })
    useStore.setState({
      settings: normalizeSettings({ ...useStore.getState().settings, agentProfiles: [responsesProfile, imageProfile],
        agentApiConfigMode: 'hybrid', agentTextProfileId: responsesProfile.id, agentImageProfileId: imageProfile.id }),
      prompt: '把球改成蓝色', inputImages: [source],
    })
    const editCall = {
      id: 'fc_edit', type: 'function_call', name: 'generate_image', call_id: 'call_edit',
      arguments: JSON.stringify({ id: 'blue', prompt: '把 <ref id="round-1-reference-1" /> 里的球改成蓝色' }),
    }
    vi.mocked(callAgentResponsesApi)
      .mockResolvedValueOnce({ images: [], text: '', outputItems: [editCall] })
      .mockResolvedValueOnce({ images: [], text: '', outputItems: [{ ...editCall, id: 'fc_edit_repeated' }] })
      .mockResolvedValue({ images: [], text: '完成', outputItems: [] })
    vi.mocked(callImageApi).mockResolvedValue({
      images: ['data:image/png;base64,Ymx1ZQ=='], actualParams: {}, actualParamsList: [{}], revisedPrompts: [],
    })
    await submitAgentMessage()
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0]?.status).toBe('done'))
    expect(callImageApi).toHaveBeenCalledTimes(1)
    expect(vi.mocked(callImageApi).mock.calls[0][0].inputImageDataUrls).toEqual([source.dataUrl])
    expect(useStore.getState().tasks).toHaveLength(1)
    expect(useStore.getState().tasks[0].outputImages).toHaveLength(1)
    const output = useStore.getState().agentConversations[0].rounds[0].responseOutput ?? []
    expect(output.filter((item) => item.type === 'function_call_output' && item.call_id === editCall.call_id)).toHaveLength(1)
  })

  it.each(['正常', '第二张断流', '成图后断流', '同一调用重放', '同包重复调用'])('原生 Agent 双图批量逐张请求并保存一次（%s）', async (scenario) => {
    const actual = await vi.importActual<typeof import('./lib/agentApi')>('./lib/agentApi')
    vi.mocked(callBatchImageSingle).mockImplementation(actual.callBatchImageSingle)
    const batch = {
      id: 'fc_batch', type: 'function_call', name: 'generate_image_batch', call_id: 'call_batch',
      arguments: JSON.stringify({ images: [{ id: 'red', prompt: 'red ball' }, { id: 'blue', prompt: 'blue cube' }] }),
    }
    const response = { images: [], text: '', outputItems: scenario === '同包重复调用' ? [batch, { ...batch, id: 'fc_batch_replay' }] : [batch] }
    vi.mocked(callAgentResponsesApi).mockResolvedValueOnce(response)
    if (scenario === '同一调用重放') vi.mocked(callAgentResponsesApi).mockResolvedValueOnce(response)
    vi.mocked(callAgentResponsesApi).mockResolvedValue({ images: [], text: '完成', outputItems: [] })
    const prompts: string[] = []
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string }
      const id = input.includes('red ball') ? 'red' : 'blue'
      prompts.push(id)
      const item = { type: 'image_generation_call', id: `ig_${id}`, result: id === 'red' ? 'cmVk' : 'Ymx1ZQ==' }
      if (id === 'red') return Response.json({ output: [item] })
      if (scenario === '第二张断流') throw new TypeError('Failed to fetch')
      const events = [
        { type: 'response.output_item.done', item },
        scenario === '成图后断流'
          ? { type: 'response.failed', response: { error: { message: 'stream interrupted' } } }
          : { type: 'response.completed', response: { output: [item] } },
      ]
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    })
    try {
      await submitAgentMessage()
      const failed = scenario === '第二张断流'
      await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0]?.status).toBe(failed ? 'error' : 'done'))
      const tasks = useStore.getState().tasks
      expect(prompts.sort()).toEqual(['blue', 'red'])
      expect(tasks).toHaveLength(2)
      expect(new Set(tasks.flatMap((task) => task.outputImages)).size).toBe(failed ? 1 : 2)
      expect(await getAllImageIds()).toHaveLength(failed ? 1 : 2)
      const output = useStore.getState().agentConversations[0].rounds[0].responseOutput ?? []
      expect(output.filter((item) => item.type === 'function_call' && item.call_id === batch.call_id)).toHaveLength(1)
      const result = output.filter((item) => item.type === 'function_call_output' && item.call_id === batch.call_id)
      expect(result).toHaveLength(1)
      expect(JSON.parse(String(result[0].output)).images).toEqual([
        { id: 'red', status: 'done' }, failed ? { id: 'blue', status: 'error', error: 'Failed to fetch' } : { id: 'blue', status: 'done' },
      ])
    } finally {
      fetchMock.mockRestore()
    }
  })

  it('canonicalizes batch identities across tasks, round output, and continuation without deletion', async () => {
    const imageProfile = createDefaultOpenAIProfile({ id: 'image-profile', apiKey: 'image-key', apiMode: 'images' })
    const requests = Array.from({ length: 4 }, () => deferred<Awaited<ReturnType<typeof callImageApi>>>())
    useStore.setState({
      settings: normalizeSettings({
        ...useStore.getState().settings,
        profiles: [responsesProfile, imageProfile],
        agentProfiles: undefined,
        activeProfileId: responsesProfile.id,
        agentApiConfigMode: 'hybrid',
        agentTextProfileId: responsesProfile.id,
        agentImageProfileId: imageProfile.id,
      }),
    })
    vi.mocked(callAgentResponsesApi)
      .mockResolvedValueOnce({
        text: '',
        images: [],
        outputItems: [{
          type: 'function_call',
          name: 'generate_image_batch',
          call_id: 'normalized-batch-call',
          arguments: JSON.stringify({ images: [
            { id: ' duplicate ', prompt: ' deleted duplicate ' },
            { id: 'duplicate', prompt: 'live duplicate' },
            { id: '   ', prompt: 'blank id' },
            { prompt: 'missing id' },
            { id: 'ignored', prompt: '   ' },
          ] }),
        }],
        responseId: 'response-normalized-batch',
      })
      .mockResolvedValueOnce({
        text: 'complete',
        images: [],
        outputItems: [{ type: 'message', content: [{ type: 'output_text', text: 'complete' }] }],
        responseId: 'response-normalized-complete',
      })
    for (const request of requests) vi.mocked(callImageApi).mockImplementationOnce(() => request.promise)

    await submitAgentMessage()
    await vi.waitFor(() => expect(useStore.getState().tasks.filter((item) => item.agentBatchCallId === 'normalized-batch-call')).toHaveLength(4))
    for (let index = 0; index < requests.length; index++) {
      requests[index].resolve({
        images: [`data:image/png;base64,normalized-${index}`],
        actualParams: {},
        actualParamsList: [{}],
        revisedPrompts: [],
      })
    }

    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0]?.status).toBe('done'))
    expect(useStore.getState().tasks.map((item) => item.agentBatchItemId).sort()).toEqual(['duplicate', 'duplicate_2', 'image_3', 'image_4'])
    expect(callImageApi).toHaveBeenCalledTimes(4)
    const output = useStore.getState().agentConversations[0].rounds[0].responseOutput ?? []
    const functionCall = output.find((item) => item.type === 'function_call' && item.call_id === 'normalized-batch-call')
    const functionOutput = output.find((item) => item.type === 'function_call_output' && item.call_id === 'normalized-batch-call')
    expect(JSON.parse(functionCall?.arguments ?? '{}').images).toEqual([
      { id: 'duplicate', prompt: 'deleted duplicate' },
      { id: 'duplicate_2', prompt: 'live duplicate' },
      { id: 'image_3', prompt: 'blank id' },
      { id: 'image_4', prompt: 'missing id' },
    ])
    expect(JSON.parse(typeof functionOutput?.output === 'string' ? functionOutput.output : '{}').images.map((item: { id: string }) => item.id)).toEqual(['duplicate', 'duplicate_2', 'image_3', 'image_4'])
    const continuationInput = JSON.stringify(vi.mocked(callAgentResponsesApi).mock.calls[1][0].input)
    expect(continuationInput).toContain('duplicate_2')
    expect(continuationInput).not.toContain(' duplicate ')
    expect(continuationInput).not.toContain('ignored')
  })

  it('keeps live batch output through repeated cleanup when deleted items fail or reject', async () => {
    const imageProfile = createDefaultOpenAIProfile({ id: 'image-profile', apiKey: 'image-key', apiMode: 'images' })
    const failedRequest = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    const rejectedRequest = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    const liveRequest = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    useStore.setState({
      settings: normalizeSettings({
        ...useStore.getState().settings,
        profiles: [responsesProfile, imageProfile],
        agentProfiles: undefined,
        activeProfileId: responsesProfile.id,
        agentApiConfigMode: 'hybrid',
        agentTextProfileId: responsesProfile.id,
        agentImageProfileId: imageProfile.id,
      }),
    })
    vi.mocked(callAgentResponsesApi)
      .mockResolvedValueOnce({
        text: '',
        images: [],
        outputItems: [{
          type: 'function_call',
          name: 'generate_image_batch',
          call_id: 'batch-failure-call',
          arguments: JSON.stringify({ images: [
            { id: 'failed-deleted', prompt: 'failed deleted prompt' },
            { id: 'rejected-deleted', prompt: 'rejected deleted prompt' },
            { id: 'live-item', prompt: 'live prompt' },
          ] }),
        }],
        responseId: 'response-batch-failures',
      })
      .mockImplementationOnce(async () => {
        useStore.setState((state) => ({
          agentConversations: state.agentConversations.map((conversation) => ({
            ...conversation,
            rounds: conversation.rounds.map((round) => round.id === conversation.activeRoundId
              ? {
                  ...round,
                  responseOutput: [
                    {
                      type: 'function_call',
                      name: 'generate_image_batch',
                      call_id: 'batch-failure-call',
                      arguments: JSON.stringify({ images: [
                        { id: 'failed-deleted', prompt: 'failed deleted prompt' },
                        { id: 'rejected-deleted', prompt: 'rejected deleted prompt' },
                        { id: 'live-item', prompt: 'live prompt' },
                      ] }),
                    },
                    {
                      type: 'function_call_output',
                      call_id: 'batch-failure-call',
                      output: JSON.stringify({ images: [
                        { id: 'failed-deleted', status: 'error' },
                        { id: 'rejected-deleted', status: 'error' },
                        { id: 'live-item', status: 'done' },
                      ] }),
                    },
                  ],
                }
              : round),
          })),
        }))
        throw new Error('continuation failed')
      })
    vi.mocked(callImageApi)
      .mockImplementationOnce(() => failedRequest.promise)
      .mockImplementationOnce(() => rejectedRequest.promise)
      .mockImplementationOnce(() => liveRequest.promise)

    await submitAgentMessage()
    await vi.waitFor(() => expect(useStore.getState().tasks.filter((item) => item.agentBatchCallId === 'batch-failure-call')).toHaveLength(3))
    await removeTask(useStore.getState().tasks.find((item) => item.agentBatchItemId === 'failed-deleted')!)
    await removeTask(useStore.getState().tasks.find((item) => item.agentBatchItemId === 'rejected-deleted')!)
    const afterRepeatedCleanup = JSON.stringify(useStore.getState().agentConversations[0].rounds[0].responseOutput)
    expect(afterRepeatedCleanup).not.toContain('failed-deleted')
    expect(afterRepeatedCleanup).not.toContain('rejected-deleted')
    expect(afterRepeatedCleanup).toContain('live-item')

    failedRequest.resolve({
      images: [],
      actualParams: {},
      actualParamsList: [],
      revisedPrompts: [],
      failedRequests: [{ requestIndex: 0, error: 'deleted null result' }],
    })
    rejectedRequest.reject(new Error('deleted rejection'))
    liveRequest.resolve({ images: ['data:image/png;base64,live'], actualParams: {}, actualParamsList: [{}], revisedPrompts: ['live prompt'] })

    await vi.waitFor(() => {
      const round = useStore.getState().agentConversations[0].rounds[0]
      expect(round?.status).toBe('error')
      expect(JSON.stringify(round.responseOutput)).not.toContain('failed-deleted')
      expect(JSON.stringify(round.responseOutput)).not.toContain('rejected-deleted')
    })
    const finalOutput = JSON.stringify(useStore.getState().agentConversations[0].rounds[0].responseOutput)
    expect(finalOutput).not.toContain('failed-deleted')
    expect(finalOutput).not.toContain('rejected-deleted')
    expect(finalOutput).not.toContain('deleted null result')
    expect(finalOutput).not.toContain('deleted rejection')
    expect(finalOutput).toContain('live-item')
    expect(finalOutput).toContain('function_call_output')
    expect(useStore.getState().tasks).toHaveLength(1)
    expect(useStore.getState().tasks[0]).toMatchObject({ agentBatchItemId: 'live-item', status: 'done' })
    await vi.waitFor(async () => {
      const persistedOutput = JSON.stringify((await getAllAgentConversations())[0]?.rounds[0]?.responseOutput)
      expect(persistedOutput).not.toContain('failed-deleted')
      expect(persistedOutput).not.toContain('rejected-deleted')
      expect(persistedOutput).toContain('live-item')
    })
  })

  it('removes the function pair without reporting success when an entire batch is deleted', async () => {
    const imageProfile = createDefaultOpenAIProfile({ id: 'image-profile', apiKey: 'image-key', apiMode: 'images' })
    const failedRequest = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    const rejectedRequest = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    useStore.setState({
      settings: normalizeSettings({
        ...useStore.getState().settings,
        profiles: [responsesProfile, imageProfile],
        agentProfiles: undefined,
        activeProfileId: responsesProfile.id,
        agentApiConfigMode: 'hybrid',
        agentTextProfileId: responsesProfile.id,
        agentImageProfileId: imageProfile.id,
      }),
    })
    vi.mocked(callAgentResponsesApi).mockResolvedValueOnce({
      text: '',
      images: [],
      outputItems: [{
        type: 'function_call',
        name: 'generate_image_batch',
        call_id: 'all-deleted-batch',
        arguments: JSON.stringify({ images: [
          { id: 'deleted-a', prompt: 'deleted a' },
          { id: 'deleted-b', prompt: 'deleted b' },
        ] }),
      }],
      responseId: 'response-all-deleted',
    })
    vi.mocked(callImageApi)
      .mockImplementationOnce(() => failedRequest.promise)
      .mockImplementationOnce(() => rejectedRequest.promise)

    await submitAgentMessage()
    await vi.waitFor(() => expect(useStore.getState().tasks.filter((item) => item.agentBatchCallId === 'all-deleted-batch')).toHaveLength(2))
    await removeMultipleTasks(useStore.getState().tasks.map((item) => item.id))
    failedRequest.resolve({
      images: [],
      actualParams: {},
      actualParamsList: [],
      revisedPrompts: [],
      failedRequests: [{ requestIndex: 0, error: 'deleted failure' }],
    })
    rejectedRequest.reject(new Error('deleted rejection'))

    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0]?.status).toBe('done'))
    expect(callAgentResponsesApi).toHaveBeenCalledTimes(1)
    expect(useStore.getState().tasks).toEqual([])
    const conversation = useStore.getState().agentConversations[0]
    expect(JSON.stringify(conversation.rounds[0].responseOutput)).not.toContain('all-deleted-batch')
    expect(conversation.messages.find((message) => message.role === 'assistant')?.content).not.toContain('图像已生成')
  })

  it.each([true, false])('Agent 遇到损坏最终图片时拒绝坏图并保留同响应的后续好图，流式=%s', async (stream) => {
    const profile = { ...responsesProfile, streamImages: stream }
    useStore.setState({ settings: normalizeSettings({ ...useStore.getState().settings, agentProfiles: [profile], agentTextProfileId: profile.id }) })
    const images = [
      { toolCallId: 'bad-image', dataUrl: invalidImageDataUrl },
      { toolCallId: 'good-image', dataUrl: 'data:image/png;base64,valid-1024x1024' },
    ]
    vi.mocked(callAgentResponsesApi).mockImplementationOnce(async (opts) => {
      expect(opts.profile.streamImages).toBe(stream)
      if (stream) {
        for (const image of images) {
          await opts.onImageToolStarted?.({ toolCallId: image.toolCallId })
          await opts.onImageToolCompleted?.(image)
        }
      }
      return { text: '图片', images, outputItems: [] }
    })
    await submitAgentMessage()
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0].status).toBe('error'))
    expect(useStore.getState().agentConversations[0].rounds[0].error).toContain('解码')
    const tasks = useStore.getState().tasks
    expect(tasks.find((item) => item.agentToolCallId === 'bad-image')).toMatchObject({ status: 'error', outputImages: [] })
    const good = tasks.find((item) => item.agentToolCallId === 'good-image')
    expect(good?.status).toBe('done')
    expect(await getAllImageIds()).toEqual(good!.outputImages)
    expect((await getImage(good!.outputImages[0]))?.dataUrl).toBe(images[1].dataUrl)
    expect(callAgentResponsesApi).toHaveBeenCalledTimes(1)
  })

  it('未提供工具编号时逐张配对流式和终态中的相同图片', async () => {
    const image = { dataUrl: 'data:image/png;base64,valid-1024x1024' }
    vi.mocked(callAgentResponsesApi).mockImplementationOnce(async (opts) => {
      await opts.onImageToolCompleted?.(image)
      await opts.onImageToolCompleted?.(image)
      return { text: '完成', images: [image, image], outputItems: [] }
    })
    await submitAgentMessage()
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0].status).toBe('done'))
    expect(useStore.getState().tasks.map((item) => item.status)).toEqual(['done', 'done'])
    expect(useStore.getState().agentConversations[0].rounds[0].outputTaskIds).toHaveLength(2)
  })

  it.each([true, false])('Agent 已创建任务=%s 时仅为缺失尺寸的原图补解码', async (started) => {
    const decoded: string[] = []
    const images = ['1024x1024', 'measurable', 'unreadable'].map((name) => ({
      toolCallId: name, dataUrl: `data:image/png;base64,${name}`, actualParams: { size: '3840x2160' },
    }))
    vi.stubGlobal('Image', class {
      naturalWidth = 0
      naturalHeight = 0
      complete = true
      onerror?: () => void
      /** 模拟浏览器对存储层未测量的原图进行解码，记录重复读取。 */
      set src(value: string) {
        decoded.push(value)
        if (value.endsWith(',measurable')) {
          this.naturalWidth = 1672
          this.naturalHeight = 941
        } else this.onerror?.()
      }
    })
    try {
      vi.mocked(callAgentResponsesApi).mockImplementationOnce(async (opts) => {
        if (started) {
          for (const image of images) await opts.onImageToolStarted?.({ toolCallId: image.toolCallId })
        }
        return { text: '完成', images, outputItems: [] }
      })
      await submitAgentMessage()
      await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0].status).toBe('done'))
      const tasks = useStore.getState().tasks
      expect(tasks).toHaveLength(3)
      expect(Object.fromEntries(tasks.map((task) => [task.agentToolCallId, task.actualParams?.size]))).toEqual({
        '1024x1024': '1024x1024', measurable: '1672x941', unreadable: undefined,
      })
      expect(decoded).toEqual([images[1].dataUrl, images[2].dataUrl])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('marks a started built-in image task as error when the stream fails', async () => {
    vi.mocked(callAgentResponsesApi).mockImplementationOnce(async (opts) => {
      await opts.onImageToolStarted?.({ toolCallId: 'ig-fail' })
      await opts.onImagePartialImage?.({
        toolCallId: 'ig-fail',
        image: 'data:image/png;base64,cGFydGlhbA==',
        partialImageIndex: 0,
      })
      throw new Error('image_generation failed')
    })

    await submitAgentMessage()
    await vi.waitFor(() => expect(useStore.getState().tasks[0]?.status).toBe('error'))

    const state = useStore.getState()
    const failedTask = state.tasks[0]
    expect(failedTask).toMatchObject({
      status: 'error',
      error: 'image_generation failed',
      agentToolCallId: 'ig-fail',
      sourceMode: 'agent',
    })
    expect(state.streamPreviews[failedTask.id]).toBeUndefined()
    expect(state.streamPreviewSlots[failedTask.id]).toBeUndefined()

    const round = state.agentConversations[0].rounds[0]
    expect(round).toMatchObject({
      status: 'error',
      error: 'image_generation failed',
      outputTaskIds: [failedTask.id],
    })
  })

  it('marks a failed built-in image task as error while the Agent stream continues', async () => {
    vi.mocked(callAgentResponsesApi).mockImplementationOnce(async (opts) => {
      await opts.onImageToolStarted?.({ toolCallId: 'ig-fail' })
      await opts.onImagePartialImage?.({
        toolCallId: 'ig-fail',
        image: 'data:image/png;base64,cGFydGlhbA==',
        partialImageIndex: 0,
      })
      await opts.onImageToolFailed?.({ toolCallId: 'ig-fail', error: 'safety rejected' })
      opts.onTextDelta?.('图片失败，但回复继续。')
      return {
        text: '图片失败，但回复继续。',
        images: [],
        outputItems: [{ type: 'message', content: [{ type: 'output_text', text: '图片失败，但回复继续。' }] }],
        responseId: 'response-continued',
      }
    })

    await submitAgentMessage()
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0]?.status).toBe('error'))

    const state = useStore.getState()
    const failedTask = state.tasks[0]
    expect(failedTask).toMatchObject({
      status: 'error',
      error: 'safety rejected',
      agentToolCallId: 'ig-fail',
      sourceMode: 'agent',
    })
    expect(state.streamPreviews[failedTask.id]).toBeUndefined()
    expect(state.streamPreviewSlots[failedTask.id]).toBeUndefined()

    const round = state.agentConversations[0].rounds[0]
    expect(round).toMatchObject({
      status: 'error',
      error: 'safety rejected',
      outputTaskIds: [failedTask.id],
    })
    expect(state.agentConversations[0].messages.find((message) => message.role === 'assistant')).toMatchObject({
      content: '图片失败，但回复继续。',
      outputTaskIds: [failedTask.id],
    })
  })

  it.each(['原生返回错误', '混合抛出错误'])('同批另一张仍在请求时，已限流的卡片立即结束计时（%s）', async (mode) => {
    const hybrid = mode === '混合抛出错误'
    const textProfile = { ...responsesProfile, streamImages: false }
    const imageProfile = createDefaultOpenAIProfile({ id: 'image', apiMode: 'images', apiKey: 'fixture' })
    useStore.setState({ settings: normalizeSettings({
      ...useStore.getState().settings, profiles: [textProfile, imageProfile], agentProfiles: undefined,
      activeProfileId: textProfile.id, agentApiConfigMode: hybrid ? 'hybrid' : 'native',
      agentTextProfileId: textProfile.id, agentImageProfileId: hybrid ? imageProfile.id : textProfile.id,
    }) })
    const waiting = deferred<void>()
    const reason = 'HTTP 429 请求过多'
    vi.mocked(callAgentResponsesApi).mockResolvedValueOnce({ text: '', images: [], outputItems: [{
      type: 'function_call', name: 'generate_image_batch', call_id: 'batch',
      arguments: JSON.stringify({ images: [{ id: 'limited', prompt: 'limited' }, { id: 'slow', prompt: 'slow' }] }),
    }] })
    vi.mocked(callBatchImageSingle).mockImplementation(async (opts) => {
      if (opts.batchItemId === 'slow') await waiting.promise
      return { batchItemId: opts.batchItemId, image: null, error: reason }
    })
    vi.mocked(callImageApi).mockImplementation(async (opts) => {
      if (opts.prompt === 'slow') await waiting.promise
      throw new Error(reason)
    })
    await submitAgentMessage()
    try {
      await vi.waitFor(() => expect(useStore.getState().tasks.find((item) => item.agentBatchItemId === 'limited')).toMatchObject({
        status: 'error', error: reason, finishedAt: expect.any(Number),
      }))
      expect(useStore.getState().tasks.find((item) => item.agentBatchItemId === 'slow')?.status).toBe('running')
      expect(useStore.getState().agentConversations[0].rounds[0].status).toBe('running')
    } finally {
      stopAgentResponse()
      waiting.resolve()
    }
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0].error).toBe('已停止生成。'))
    expect(useStore.getState().tasks.find((item) => item.agentBatchItemId === 'limited')?.error).toBe(reason)
    expect(useStore.getState().tasks.find((item) => item.agentBatchItemId === 'slow')?.error).toBe('已停止生成。')
  })

  it.each(['完成写入', '写入失败', '删除卡片'])('Agent 单图批次等到任务引用持久化才确认成功（%s）', async (scenario) => {
    const saved = deferred<void>()
    const finish = deferred<void>()
    const put = vi.mocked(putDbTask).getMockImplementation()!
    let confirmed: boolean | void = false
    vi.mocked(callAgentResponsesApi).mockResolvedValueOnce({
      text: '', images: [], outputItems: [{ type: 'function_call', name: 'generate_image_batch', call_id: 'durable',
        arguments: JSON.stringify({ images: [{ id: 'one', prompt: '画一张' }] }) }],
    }).mockResolvedValue({ text: '完成', images: [], outputItems: [] })
    vi.mocked(callBatchImageSingle).mockImplementationOnce(async (opts) => {
      const image = { dataUrl: 'data:image/png;base64,YQ==' }
      vi.mocked(putDbTask).mockImplementationOnce(async (row) => {
        if (scenario !== '写入失败') await put(row)
        saved.resolve()
        await finish.promise
        if (scenario === '写入失败') throw new Error('QuotaExceededError')
        return row.id
      })
      confirmed = await opts.onImageToolCompleted?.(image)
      return { batchItemId: 'one', image, error: null }
    })
    try {
      await submitAgentMessage()
      await saved.promise
      expect(confirmed).toBe(false)
      expect(useStore.getState().tasks[0].status).toBe('running')
      if (scenario === '删除卡片') await removeMultipleTasks([useStore.getState().tasks[0].id])
      finish.resolve()
      await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0].status).not.toBe('running'))
      expect(confirmed).toBe(scenario === '完成写入')
      const tasks = await getAllTasks()
      if (scenario === '删除卡片') {
        expect(tasks).toEqual([])
        expect(await getAllImageIds()).toEqual([])
      } else if (scenario === '写入失败') {
        expect(tasks[0].status).toBe('error')
        expect(tasks[0].error).toContain('本地任务记录保存失败')
      } else {
        expect(tasks[0].status).toBe('done')
        expect(tasks[0].outputImages).toHaveLength(1)
      }
      expect(callBatchImageSingle).toHaveBeenCalledTimes(1)
    } finally { finish.resolve() }
  })

  it('整轮图片失败时保留接口原因，不会自动再次生图', async () => {
    vi.mocked(callAgentResponsesApi).mockResolvedValueOnce({
      text: '', images: [], outputItems: [{
        type: 'function_call', name: 'generate_image_batch', call_id: 'failed-call',
        arguments: JSON.stringify({ images: [{ id: 'one', prompt: '一张图' }] }),
      }],
    })
    vi.mocked(callBatchImageSingle).mockResolvedValueOnce({ batchItemId: 'one', image: null, error: '图像额度已耗尽' })

    await submitAgentMessage()
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0]?.status).toBe('error'))
    const state = useStore.getState()
    expect(callAgentResponsesApi).toHaveBeenCalledTimes(1)
    expect(callBatchImageSingle).toHaveBeenCalledTimes(1)
    expect(state.agentConversations[0].rounds[0].error).toBe('图像额度已耗尽')
    expect(state.agentConversations[0].messages.find((message) => message.role === 'assistant')?.content).not.toContain('图像已生成')
    expect(state.showToast).not.toHaveBeenCalledWith(expect.anything(), 'success')

    // 原位重试仍保留旧失败卡片，下一次工具续跑只检查本次执行的卡片。
    vi.mocked(callAgentResponsesApi)
      .mockResolvedValueOnce({
        text: '', images: [], outputItems: [{ type: 'function_call', name: 'continue_generation', call_id: 'retry-next', arguments: '{}' }],
      })
      .mockResolvedValueOnce({ text: '重试已继续', images: [], outputItems: [] })
    const conversation = state.agentConversations[0]
    await regenerateAgentAssistantMessage(conversation.id, conversation.rounds[0].id)
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0].status).toBe('done'))
    expect(callAgentResponsesApi).toHaveBeenCalledTimes(3)
    expect(useStore.getState().agentConversations[0].messages.find((message) => message.role === 'assistant')?.content).toBe('重试已继续')
  })

  it('图片已保存后尾部断流，仍可从同一条回复找到成功的图片', async () => {
    vi.mocked(callAgentResponsesApi).mockImplementationOnce(async (opts) => {
      await opts.onImageToolStarted?.({ toolCallId: 'ig-saved' })
      await opts.onImageToolCompleted?.({ toolCallId: 'ig-saved', dataUrl: 'data:image/png;base64,c2F2ZWQ=' })
      throw new Error('连接已中断')
    })

    await submitAgentMessage()
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0]?.status).toBe('error'))
    const state = useStore.getState()
    const task = state.tasks[0]
    expect(task.status).toBe('done')
    expect(task.outputImages).toHaveLength(1)
    expect(state.agentConversations[0].rounds[0].error).toContain('已保存 1 张图片')
    expect(state.agentConversations[0].rounds[0].error).toContain('连接已中断')
    expect(state.agentConversations[0].messages.find((message) => message.role === 'assistant')?.outputTaskIds).toEqual([task.id])
    expect(callAgentResponsesApi).toHaveBeenCalledTimes(1)
  })

  it.each(['编辑重试', '重新生成'])('非流式响应同时返回成图和错误时保留原图，%s 创建同级分支', async (retryAction) => {
    const profile = { ...responsesProfile, streamImages: false }
    useStore.setState({
      settings: normalizeSettings({
        ...useStore.getState().settings, agentProfiles: [profile], agentTextProfileId: profile.id,
        agentImageProfileId: profile.id, agentApiConfigMode: 'native',
      }),
    })
    vi.mocked(callAgentResponsesApi).mockResolvedValueOnce({
      text: '第一张图已完成。', responseError: '第二张图未完成',
      images: [{ toolCallId: 'ig-saved', dataUrl: 'data:image/png;base64,c2F2ZWQ=' }],
      outputItems: [{ type: 'function_call', name: 'continue_generation', call_id: 'next', arguments: '{}' }],
    })
    await submitAgentMessage()
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0]?.status).toBe('error'))
    const state = useStore.getState()
    expect(state.tasks[0].outputImages).toHaveLength(1)
    const round = state.agentConversations[0].rounds[0]
    expect(round.error).toBe('已保存 1 张图片，Agent 回复未完成。第二张图未完成')
    expect(state.agentConversations[0].messages.find((message) => message.id === round.assistantMessageId)).toMatchObject({
      content: '第一张图已完成。', outputTaskIds: [state.tasks[0].id],
    })
    expect(callAgentResponsesApi).toHaveBeenCalledTimes(1)

    const originalImageId = state.tasks[0].outputImages[0]
    vi.mocked(callAgentResponsesApi).mockResolvedValueOnce({ text: '新回复', images: [], outputItems: [] })
    if (retryAction === '重新生成') {
      await regenerateAgentAssistantMessage(state.agentConversations[0].id, round.id)
    } else {
      state.setAgentEditingRoundId(round.id)
      state.setPrompt('重新编辑')
      await submitAgentMessage()
    }
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[1]?.status).toBe('done'))
    const [original, edited] = useStore.getState().agentConversations[0].rounds
    expect(original).toMatchObject({ id: round.id, status: 'error', outputTaskIds: [state.tasks[0].id] })
    expect(useStore.getState().agentConversations[0].messages.find((message) => message.id === original.assistantMessageId)).toMatchObject({
      content: '第一张图已完成。', outputTaskIds: original.outputTaskIds,
    })
    expect(edited.parentRoundId).toBe(original.parentRoundId)
    expect(useStore.getState().tasks[0].outputImages).toContain(originalImageId)
  })

  it('连续只要求继续的工具调用也受最大轮数限制', async () => {
    useStore.setState({ settings: { ...useStore.getState().settings, agentMaxToolRounds: 2 } })
    for (const id of ['step-1', 'step-2', 'step-3']) {
      vi.mocked(callAgentResponsesApi).mockResolvedValueOnce({
        text: '', images: [], outputItems: [{ type: 'function_call', name: 'continue_generation', call_id: id, arguments: '{}' }],
      })
    }
    vi.mocked(callAgentResponsesApi).mockResolvedValueOnce({ text: '结束', images: [], outputItems: [] })
    await submitAgentMessage()
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0]?.status).toBe('done'))
    expect(callAgentResponsesApi).toHaveBeenCalledTimes(2)
    expect(useStore.getState().agentConversations[0].messages.find((message) => message.role === 'assistant')?.content).toContain('最大工具调用次数')
  })

  it('does not restore a deleted Agent task when its image and final response arrive late', async () => {
    let deletedTaskId = ''
    let liveTaskId = ''
    vi.mocked(callAgentResponsesApi).mockImplementationOnce(async (opts) => {
      await opts.onImageToolStarted?.({ toolCallId: 'ig-deleted' })
      await opts.onImageToolStarted?.({ toolCallId: 'ig-live' })
      const runningTask = useStore.getState().tasks.find((item) => item.agentToolCallId === 'ig-deleted')
      const liveTask = useStore.getState().tasks.find((item) => item.agentToolCallId === 'ig-live')
      if (!runningTask) throw new Error('Agent task was not created')
      if (!liveTask) throw new Error('Live Agent task was not created')
      deletedTaskId = runningTask.id
      liveTaskId = liveTask.id
      await removeTask(runningTask)
      await opts.onImageToolCompleted?.({
        toolCallId: 'ig-deleted',
        dataUrl: 'data:image/png;base64,late-agent-output',
      })
      const outputItems = [
        { type: 'image_generation_call' as const, id: 'ig-deleted', result: 'late-agent-base64' },
        { type: 'image_generation_call' as const, id: 'ig-live', result: 'live-agent-base64' },
      ]
      return {
        text: '',
        images: [],
        outputItems,
        rawResponsePayload: JSON.stringify({ output: outputItems }),
        responseId: 'response-late',
      }
    })

    await submitAgentMessage()
    await vi.waitFor(() => {
      const state = useStore.getState()
      // 幸存任务只返回工具记录，没有可保存的图片，轮次必须反映图片失败。
      expect(state.agentConversations[0].rounds[0]?.status).toBe('error')
      expect(state.tasks[0]?.status).toBe('error')
      expect(state.tasks[0]?.rawResponsePayload).not.toContain('ig-deleted')
    })

    const state = useStore.getState()
    const round = state.agentConversations[0].rounds[0]
    const assistantMessage = state.agentConversations[0].messages.find((message) => message.role === 'assistant')
    expect(deletedTaskId).not.toBe('')
    expect(liveTaskId).not.toBe('')
    expect(state.tasks.map((item) => item.id)).toEqual([liveTaskId])
    expect((await getAllTasks()).map((item) => item.id)).toEqual([liveTaskId])
    expect(await getAllImageIds()).toEqual([])
    expect(round.outputTaskIds).toEqual([liveTaskId])
    expect(JSON.stringify(round.responseOutput)).not.toContain('ig-deleted')
    expect(JSON.stringify(round.responseOutput)).not.toContain('late-agent-base64')
    expect(JSON.stringify(round.responseOutput)).toContain('ig-live')
    expect(state.tasks[0].rawResponsePayload).not.toContain('ig-deleted')
    expect(state.tasks[0].rawResponsePayload).toContain('ig-live')
    expect(assistantMessage?.outputTaskIds).toEqual([liveTaskId])
  })

  it('cleans late response output after an Agent failure', async () => {
    vi.mocked(callAgentResponsesApi).mockImplementationOnce(async (opts) => {
      await opts.onImageToolStarted?.({ toolCallId: 'ig-deleted-failure' })
      const runningTask = useStore.getState().tasks.find((item) => item.agentToolCallId === 'ig-deleted-failure')
      if (!runningTask) throw new Error('Agent task was not created')
      await removeTask(runningTask)
      opts.onOutputItems?.([{ type: 'image_generation_call', id: 'ig-deleted-failure', result: 'late-failure-base64' }])
      throw new Error('stream failed')
    })

    await submitAgentMessage()
    await vi.waitFor(() => {
      const round = useStore.getState().agentConversations[0].rounds[0]
      expect(round).toMatchObject({ status: 'error', error: 'stream failed' })
      expect(JSON.stringify(round.responseOutput)).not.toContain('ig-deleted-failure')
    })

    const round = useStore.getState().agentConversations[0].rounds[0]
    expect(round).toMatchObject({ status: 'error', error: 'stream failed' })
    expect(JSON.stringify(round.responseOutput)).not.toContain('ig-deleted-failure')
    expect(JSON.stringify(round.responseOutput)).not.toContain('late-failure-base64')
  })

  it('cleans late response output after an Agent abort', async () => {
    let ready: () => void = () => {}
    const outputWritten = new Promise<void>((resolve) => { ready = resolve })
    vi.mocked(callAgentResponsesApi).mockImplementationOnce(async (opts) => {
      await opts.onImageToolStarted?.({ toolCallId: 'ig-deleted-abort' })
      const runningTask = useStore.getState().tasks.find((item) => item.agentToolCallId === 'ig-deleted-abort')
      if (!runningTask) throw new Error('Agent task was not created')
      await removeTask(runningTask)
      opts.onOutputItems?.([{ type: 'image_generation_call', id: 'ig-deleted-abort', result: 'late-abort-base64' }])
      ready()
      const signal = opts.signal
      if (!signal) throw new Error('Abort signal was not provided')
      return new Promise((_, reject) => {
        const abort = () => reject(new DOMException('Agent 请求已停止', 'AbortError'))
        if (signal.aborted) abort()
        else signal.addEventListener('abort', abort, { once: true })
      })
    })

    await submitAgentMessage()
    await outputWritten
    stopAgentResponse('conversation-a')
    await vi.waitFor(() => {
      const round = useStore.getState().agentConversations[0].rounds[0]
      expect(round).toMatchObject({ status: 'error', error: '已停止生成。' })
      expect(JSON.stringify(round.responseOutput)).not.toContain('ig-deleted-abort')
    })

    const round = useStore.getState().agentConversations[0].rounds[0]
    expect(round).toMatchObject({ status: 'error', error: '已停止生成。' })
    expect(JSON.stringify(round.responseOutput)).not.toContain('ig-deleted-abort')
    expect(JSON.stringify(round.responseOutput)).not.toContain('late-abort-base64')
  })

  it('deletes a stopped round while its aborted controller is still awaiting cleanup', async () => {
    const response = deferred<Awaited<ReturnType<typeof callAgentResponsesApi>>>()
    vi.mocked(callAgentResponsesApi).mockImplementationOnce(() => response.promise)
    vi.mocked(commitTaskDeletion).mockImplementation(commitTaskDeletionImplementation)

    await submitAgentMessage()
    await vi.waitFor(() => expect(callAgentResponsesApi).toHaveBeenCalledTimes(1))
    const roundId = useStore.getState().agentConversations[0].rounds[0].id
    stopAgentResponse('conversation-a')
    expect(useStore.getState().agentConversations[0].rounds[0]).toMatchObject({
      status: 'error',
      error: '已停止生成。',
    })

    const result = await useStore.getState().deleteAgentRound('conversation-a', roundId)

    expect(result).toBe('deleted')
    expect(useStore.getState().agentConversations[0].rounds).toEqual([])
    expect(useStore.getState().agentConversations[0].messages).toEqual([])
    expect(useStore.getState().tasks).toEqual([])

    response.resolve({
      text: '不应复活',
      images: [],
      outputItems: [{ type: 'message', content: [{ type: 'output_text', text: '不应复活' }] }],
      responseId: 'late-response',
    })
    await response.promise
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(useStore.getState().agentConversations[0].rounds).toEqual([])
    expect(useStore.getState().agentConversations[0].messages).toEqual([])
    expect(useStore.getState().tasks).toEqual([])
  })

  it('cleans late response output when Agent execution pauses for recovery', async () => {
    const { callImageApi } = await import('./lib/api')
    const falProfile = createDefaultFalProfile({ id: 'fal-profile', apiKey: 'fal-key' })
    useStore.setState({
      settings: normalizeSettings({
        ...DEFAULT_SETTINGS,
        profiles: [responsesProfile, falProfile],
        agentProfiles: undefined,
        activeProfileId: responsesProfile.id,
        agentApiConfigMode: 'hybrid',
        agentTextProfileId: responsesProfile.id,
        agentImageProfileId: falProfile.id,
      }),
    })
    vi.mocked(callAgentResponsesApi).mockImplementationOnce(async (opts) => {
      await opts.onImageToolStarted?.({ toolCallId: 'ig-deleted-recovery' })
      const runningTask = useStore.getState().tasks.find((item) => item.agentToolCallId === 'ig-deleted-recovery')
      if (!runningTask) throw new Error('Agent task was not created')
      await removeTask(runningTask)
      const outputItems = [
        { type: 'image_generation_call' as const, id: 'ig-deleted-recovery', result: 'late-recovery-base64' },
        { type: 'function_call' as const, name: 'generate_image', call_id: 'recovery-call', arguments: JSON.stringify({ id: 'image', prompt: '画一张图' }) },
      ]
      opts.onOutputItems?.(outputItems)
      return { text: '', images: [], outputItems, responseId: 'response-recovery' }
    })
    vi.mocked(callImageApi).mockImplementationOnce(async (opts) => {
      opts.onFalRequestEnqueued?.({ requestId: 'fal-request', endpoint: 'fal-endpoint' })
      throw new Error('Failed to fetch')
    })

    await submitAgentMessage()
    await vi.waitFor(() => {
      const state = useStore.getState()
      const recoveryTask = state.tasks.find((item) => item.agentToolCallId === 'recovery-call')
      const responseOutput = JSON.stringify(state.agentConversations[0].rounds[0]?.responseOutput)
      expect(recoveryTask?.falRecoverable).toBe(true)
      expect(responseOutput).not.toContain('ig-deleted-recovery')
    })

    const state = useStore.getState()
    const recoveryTask = state.tasks.find((item) => item.agentToolCallId === 'recovery-call')
    expect(recoveryTask).toMatchObject({ status: 'error', falRecoverable: true })
    expect(callAgentResponsesApi).toHaveBeenCalledTimes(1)
    expect(state.agentConversations[0].rounds[0].status).toBe('running')
    expect(JSON.stringify(state.agentConversations[0].rounds[0].responseOutput)).not.toContain('ig-deleted-recovery')
    expect(JSON.stringify(state.agentConversations[0].rounds[0].responseOutput)).not.toContain('late-recovery-base64')
    await removeTask(recoveryTask!)
  })
})

describe('agent batch reference resolution', () => {
  const responsesProfile = createDefaultOpenAIProfile({
    id: 'responses-profile',
    apiKey: 'test-key',
    apiMode: 'responses',
    model: DEFAULT_RESPONSES_MODEL,
  })

  beforeEach(async () => {
    await clearImages()
    await putImage(imageA)
    await putImage(imageB)
    vi.mocked(callAgentResponsesApi).mockReset()
    vi.mocked(callBatchImageSingle).mockReset().mockImplementation(callBatchImageSingleImplementation)
    useStore.setState({
      settings: normalizeSettings({
        ...DEFAULT_SETTINGS,
        apiKey: 'test-key',
        apiMode: 'responses',
        model: DEFAULT_RESPONSES_MODEL,
        profiles: [responsesProfile],
        agentProfiles: undefined,
        activeProfileId: responsesProfile.id,
      }),
      prompt: '继续生成',
      inputImages: [],
      maskDraft: null,
      params: { ...DEFAULT_PARAMS },
      appMode: 'agent',
      tasks: [
        task({ id: 'task-branch-a', outputImages: [imageA.id], sourceMode: 'agent', agentRoundId: 'round-2-a' }),
        task({ id: 'task-branch-b', outputImages: [imageB.id], sourceMode: 'agent', agentRoundId: 'round-2-b' }),
      ],
      agentConversations: [agentConversation({
        id: 'conversation-a',
        activeRoundId: 'round-2-b',
        rounds: [
          {
            id: 'round-1',
            index: 1,
            parentRoundId: null,
            userMessageId: 'user-1',
            assistantMessageId: 'assistant-1',
            prompt: '画基础图',
            inputImageIds: [],
            outputTaskIds: [],
            status: 'done',
            error: null,
            createdAt: 1,
            finishedAt: 2,
          },
          {
            id: 'round-2-a',
            index: 2,
            parentRoundId: 'round-1',
            userMessageId: 'user-2-a',
            assistantMessageId: 'assistant-2-a',
            prompt: '分支 A',
            inputImageIds: [],
            outputTaskIds: ['task-branch-a'],
            status: 'done',
            error: null,
            createdAt: 3,
            finishedAt: 4,
          },
          {
            id: 'round-2-b',
            index: 2,
            parentRoundId: 'round-1',
            userMessageId: 'user-2-b',
            assistantMessageId: 'assistant-2-b',
            prompt: '分支 B',
            inputImageIds: [],
            outputTaskIds: ['task-branch-b'],
            status: 'done',
            error: null,
            createdAt: 5,
            finishedAt: 6,
          },
        ],
        messages: [
          { id: 'user-1', role: 'user', content: '画基础图', roundId: 'round-1', createdAt: 1 },
          { id: 'assistant-1', role: 'assistant', content: '完成', roundId: 'round-1', createdAt: 2 },
          { id: 'user-2-a', role: 'user', content: '分支 A', roundId: 'round-2-a', createdAt: 3 },
          { id: 'assistant-2-a', role: 'assistant', content: '完成', roundId: 'round-2-a', outputTaskIds: ['task-branch-a'], createdAt: 4 },
          { id: 'user-2-b', role: 'user', content: '分支 B', roundId: 'round-2-b', createdAt: 5 },
          { id: 'assistant-2-b', role: 'assistant', content: '完成', roundId: 'round-2-b', outputTaskIds: ['task-branch-b'], createdAt: 6 },
        ],
      })],
      activeAgentConversationId: 'conversation-a',
      agentEditingRoundId: null,
      showToast: vi.fn(),
    })
  })

  it('resolves batch references from the active branch path only', async () => {
    vi.mocked(callAgentResponsesApi)
      .mockResolvedValueOnce({
        text: '',
        images: [],
        outputItems: [{
          type: 'function_call',
          name: 'generate_image_batch',
          call_id: 'batch-call',
          arguments: JSON.stringify({
            images: [{
              id: 'next-image',
              prompt: '参考 <ref id="round-2-image-1" /> 生成',
            }],
          }),
        }],
        responseId: 'response-1',
      })
      .mockResolvedValueOnce({
        text: '完成',
        images: [],
        outputItems: [{ type: 'message', content: [{ type: 'output_text', text: '完成' }] }],
        responseId: 'response-2',
      })

    await submitAgentMessage()

    await vi.waitFor(() => expect(callBatchImageSingle).toHaveBeenCalled())
    expect(callBatchImageSingle).toHaveBeenCalled()
    const batchArgs = vi.mocked(callBatchImageSingle).mock.calls[0][0]
    expect(batchArgs.referenceImageDataUrls).toEqual([imageB.dataUrl])
    expect(batchArgs.referenceImageDataUrls).not.toContain(imageA.dataUrl)
    expect(batchArgs.referenceIds).toEqual(['round-2-image-1'])
  })

  it.each(['轮次图', '编辑输出'])('模型工具漏写标签时，单张改图仍携带用户指定的%s', async (source) => {
    const state = useStore.getState()
    const live = state.tasks.find((item) => item.id === 'task-branch-b')!
    if (source === '轮次图') {
      useStore.setState({ tasks: state.tasks.map((item) => item.id === live.id ? { ...item, outputImages: [imageA.id, imageB.id] } : item) })
      state.setPrompt('只把 @第2轮图2 的背景改成蓝色')
    } else {
      await editOutputs(live)
      state.setPrompt('只把这张图的背景改成蓝色')
    }
    vi.mocked(callAgentResponsesApi).mockResolvedValueOnce({
      text: '', images: [], outputItems: [{
        type: 'function_call', name: 'generate_image_batch', call_id: 'change',
        arguments: JSON.stringify({ images: [{ id: 'one', prompt: 'change the background to blue' }] }),
      }],
    }).mockResolvedValueOnce({ text: '完成', images: [], outputItems: [] })
    await submitAgentMessage()
    await vi.waitFor(() => expect(callBatchImageSingle).toHaveBeenCalledTimes(1))
    expect(vi.mocked(callBatchImageSingle).mock.calls[0][0]).toMatchObject({
      referenceImageDataUrls: [imageB.dataUrl], referenceIds: [source === '轮次图' ? 'round-2-image-2' : 'round-3-reference-1'],
    })
  })

  it.each(['混合单图', '单项批量'])('多图合成的%s工具漏写标签，按用户指定的顺序发送全部原图', async (mode) => {
    const state = useStore.getState()
    const hybrid = mode === '混合单图'
    const imageProfile = createDefaultOpenAIProfile({ id: 'merge-images', apiMode: 'images', apiKey: 'image-key' })
    if (hybrid) vi.mocked(callImageApi).mockClear().mockResolvedValueOnce({ images: [imageA.dataUrl] })
    useStore.setState({
      settings: normalizeSettings({ ...state.settings, profiles: [responsesProfile, imageProfile], agentProfiles: undefined,
        activeProfileId: responsesProfile.id, agentApiConfigMode: hybrid ? 'hybrid' : 'native',
        agentTextProfileId: responsesProfile.id, agentImageProfileId: hybrid ? imageProfile.id : responsesProfile.id }),
      inputImages: [imageB, imageA],
      prompt: hybrid ? '请把这两张原图合成一张' : `合成 ${getSelectedImageMentionLabel(1)} 和 ${getSelectedImageMentionLabel(0)}`,
    })
    const item = { id: 'merge', prompt: '将两张原图合成为一张' }
    vi.mocked(callAgentResponsesApi).mockResolvedValueOnce({ text: '', images: [], outputItems: [{
      type: 'function_call', name: hybrid ? 'generate_image' : 'generate_image_batch', call_id: 'merge-call',
      arguments: JSON.stringify(hybrid ? item : { images: [item] }),
    }] }).mockResolvedValueOnce({ text: '完成', images: [], outputItems: [] })
    await submitAgentMessage()
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds.every((round) => round.status !== 'running')).toBe(true))
    if (hybrid) {
      expect(vi.mocked(callImageApi).mock.calls[0][0].inputImageDataUrls).toEqual([imageB.dataUrl, imageA.dataUrl])
    } else {
      expect(vi.mocked(callBatchImageSingle).mock.calls[0][0]).toMatchObject({
        referenceImageDataUrls: [imageA.dataUrl, imageB.dataUrl], referenceIds: ['round-3-reference-2', 'round-3-reference-1'],
      })
    }
  })

  it.each(['批次多项', '同轮多个工具', '已生成原生图片', '续跑后单项工具'])('用户指定的合成参考图不自动分配给%s中的独立输出', async (mode) => {
    useStore.setState({ inputImages: [imageA, imageB], prompt: `参考 ${getSelectedImageMentionLabel(1)} 与 ${getSelectedImageMentionLabel(0)}，再分别画独立的风景` })
    const items = [{ id: 'one', prompt: '独立风景一' }, { id: 'two', prompt: '独立风景二' }]
    const batch = (id: string, images: typeof items) => ({
      type: 'function_call', name: 'generate_image_batch', call_id: id, arguments: JSON.stringify({ images }),
    })
    const batches = mode === '批次多项' ? [batch('one-batch', items)] : items.map((item) => batch(item.id, [item]))
    if (mode === '续跑后单项工具') {
      vi.mocked(callAgentResponsesApi).mockResolvedValueOnce({ text: '', images: [], outputItems: [
        { type: 'function_call', name: 'continue_generation', call_id: 'continue-first', arguments: '{}' },
      ] })
    }
    const outputItems = mode === '续跑后单项工具' ? [batches[0]]
      : mode === '已生成原生图片' ? [{ type: 'image_generation_call', id: 'native-done', result: 'bmF0aXZl' }, batches[0]] : batches
    vi.mocked(callAgentResponsesApi).mockResolvedValueOnce({ text: '', images: [], outputItems })
      .mockResolvedValueOnce({ text: '完成', images: [], outputItems: [] })
    await submitAgentMessage()
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds.every((round) => round.status !== 'running')).toBe(true))
    expect(callBatchImageSingle).toHaveBeenCalledTimes(mode === '批次多项' || mode === '同轮多个工具' ? 2 : 1)
    for (const [opts] of vi.mocked(callBatchImageSingle).mock.calls) expect(opts.referenceImageDataUrls).toEqual([])
  })

  it.each(['hybrid-single', 'hybrid-batch', 'native-batch'])('局部改图将遮罩与对应原图一起发送并存入任务（%s）', async (mode) => {
    const hybrid = mode !== 'native-batch'
    const single = mode === 'hybrid-single'
    const state = useStore.getState()
    const mask = { id: 'saved-mask', dataUrl: 'data:image/png;base64,bWFzaw==' }
    await putImage(mask)
    const conversation = state.agentConversations[0]
    const sourceId = conversation.activeRoundId!
    const imageProfile = createDefaultOpenAIProfile({ id: 'image-profile', apiMode: 'images', apiKey: 'image-key' })
    useStore.setState({
      agentConversations: [{ ...conversation, rounds: conversation.rounds.map((round) => round.id === sourceId
        ? { ...round, inputImageIds: [imageA.id, imageB.id], maskTargetImageId: imageA.id, maskImageId: mask.id } : round) }],
      settings: normalizeSettings({ ...state.settings, profiles: [responsesProfile, imageProfile], agentProfiles: undefined,
        activeProfileId: responsesProfile.id, agentApiConfigMode: hybrid ? 'hybrid' : 'native',
        agentTextProfileId: responsesProfile.id, agentImageProfileId: hybrid ? imageProfile.id : responsesProfile.id }),
    })
    const item = { id: 'edit', prompt: '参考 <ref id="round-2-reference-2" />，修改 <ref id="round-2-reference-1" /> 的选区' }
    vi.mocked(callAgentResponsesApi).mockResolvedValueOnce({ text: '', images: [], outputItems: [{
      type: 'function_call', name: single ? 'generate_image' : 'generate_image_batch', call_id: 'mask-edit',
      arguments: JSON.stringify(single ? item : { images: [item, { id: 'other', prompt: '只修改 <ref id="round-2-reference-2" />' }] }),
    }] }).mockResolvedValueOnce({ text: '完成', images: [], outputItems: [] })
    if (hybrid) {
      vi.mocked(callImageApi).mockClear().mockResolvedValueOnce({ images: [imageB.dataUrl] })
      if (!single) vi.mocked(callImageApi).mockResolvedValueOnce({ images: [imageA.dataUrl] })
    }
    await regenerateAgentAssistantMessage(conversation.id, sourceId)
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds.every((round) => round.status !== 'running')).toBe(true))
    if (hybrid) {
      expect(vi.mocked(callImageApi).mock.calls[0][0]).toMatchObject({ inputImageDataUrls: [imageA.dataUrl, imageB.dataUrl], maskDataUrl: mask.dataUrl })
    } else {
      expect(vi.mocked(callBatchImageSingle).mock.calls[0][0]).toMatchObject({
        referenceImageDataUrls: [imageA.dataUrl, imageB.dataUrl], referenceIds: ['round-2-reference-1', 'round-2-reference-2'], maskDataUrl: mask.dataUrl,
      })
    }
    const tasks = useStore.getState().tasks
    const editedTask = tasks.find((task) => single ? task.agentToolCallId === 'mask-edit' : task.agentBatchItemId === 'edit')
    expect(editedTask).toMatchObject({ inputImageIds: [imageA.id, imageB.id], maskTargetImageId: imageA.id, maskImageId: mask.id })
    if (!single) {
      const otherOpts = hybrid ? vi.mocked(callImageApi).mock.calls[1][0] : vi.mocked(callBatchImageSingle).mock.calls[1][0]
      expect(otherOpts.maskDataUrl).toBeUndefined()
      expect(tasks.find((task) => task.agentBatchItemId === 'other')).toMatchObject({
        inputImageIds: [imageB.id], maskImageId: null, maskTargetImageId: null,
      })
    }
  })

  it('批量中的错误参考图不会变成文生图，也不阻塞有正确参考图的项', async () => {
    vi.mocked(callAgentResponsesApi).mockResolvedValueOnce({
      text: '', images: [], outputItems: [{
        type: 'function_call', name: 'generate_image_batch', call_id: 'edit-batch',
        arguments: JSON.stringify({ images: [
          { id: 'missing', prompt: '编辑 <ref id="round-2-image-9" />' },
          { id: 'valid', prompt: '编辑 <ref id="round-2-image-1" />' },
        ] }),
      }],
    }).mockResolvedValueOnce({ text: '结束', images: [], outputItems: [] })
    await submitAgentMessage()
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds.every((round) => round.status !== 'running')).toBe(true))
    expect(vi.mocked(callBatchImageSingle).mock.calls.map(([opts]) => opts.batchItemId)).toEqual(['valid'])
    expect(useStore.getState().tasks.find((item) => item.agentBatchItemId === 'missing')?.error).toContain('round-2-image-9')
  })

  it('resolves batch references to current round input images', async () => {
    useStore.setState({ inputImages: [imageA] })
    vi.mocked(callAgentResponsesApi)
      .mockResolvedValueOnce({
        text: '',
        images: [],
        outputItems: [{
          type: 'function_call',
          name: 'generate_image_batch',
          call_id: 'batch-call',
          arguments: JSON.stringify({
            images: [{
              id: 'variant-image',
              prompt: '参考 <ref id="round-3-reference-1" /> 生成变体',
            }],
          }),
        }],
        responseId: 'response-1',
      })
      .mockResolvedValueOnce({
        text: '完成',
        images: [],
        outputItems: [{ type: 'message', content: [{ type: 'output_text', text: '完成' }] }],
        responseId: 'response-2',
      })

    await submitAgentMessage()

    await vi.waitFor(() => expect(callBatchImageSingle).toHaveBeenCalled())
    expect(callBatchImageSingle).toHaveBeenCalled()
    const batchArgs = vi.mocked(callBatchImageSingle).mock.calls[0][0]
    expect(batchArgs.referenceImageDataUrls).toEqual([imageA.dataUrl])
    expect(batchArgs.referenceIds).toEqual(['round-3-reference-1'])
  })

  afterEach(async () => {
    await vi.waitFor(() => {
      expect(useStore.getState().agentConversations.flatMap((conversation) => conversation.rounds).every((round) => round.status !== 'running')).toBe(true)
    })
  })
})

describe('agent assistant regeneration', () => {
  const responsesProfile = createDefaultOpenAIProfile({ id: 'openai-responses', apiKey: 'openai-key', apiMode: 'responses' })
  let response: ReturnType<typeof deferred<Awaited<ReturnType<typeof callAgentResponsesApi>>>>

  beforeEach(() => {
    response = deferred<Awaited<ReturnType<typeof callAgentResponsesApi>>>()
    vi.mocked(callAgentResponsesApi).mockReset().mockImplementation(() => response.promise)
    useStore.setState({
      settings: normalizeSettings({
        ...DEFAULT_SETTINGS,
        profiles: [responsesProfile],
        agentProfiles: undefined,
        activeProfileId: responsesProfile.id,
        alwaysShowRetryButton: false,
      }),
      params: { ...DEFAULT_PARAMS, n: 4 },
      agentEditingRoundId: 'round-a',
      agentConversations: [
        agentConversation({
          id: 'conversation-a',
          activeRoundId: 'round-a',
          rounds: [{
            id: 'round-a',
            index: 1,
            parentRoundId: null,
            userMessageId: 'user-a',
            assistantMessageId: 'assistant-a',
            prompt: '画一只猫',
            inputImageIds: [imageA.id],
            outputTaskIds: [],
            status: 'done',
            error: null,
            createdAt: 1,
            finishedAt: 2,
          }],
          messages: [
            { id: 'user-a', role: 'user', content: '画一只猫', roundId: 'round-a', inputImageIds: [imageA.id], createdAt: 1 },
            { id: 'assistant-a', role: 'assistant', content: '已完成。', roundId: 'round-a', createdAt: 2 },
          ],
        }),
      ],
      toast: null,
      showToast: vi.fn(),
      setConfirmDialog: vi.fn(),
    })
  })

  afterEach(async () => {
    response.resolve({
      text: '已完成。',
      images: [],
      outputItems: [{ type: 'message', content: [{ type: 'output_text', text: '已完成。' }] }],
      responseId: 'response-regenerated',
    })
    await response.promise
    await vi.waitFor(() => {
      expect(useStore.getState().agentConversations.flatMap((conversation) => conversation.rounds).every((round) => round.status !== 'running')).toBe(true)
    })
  })

  it('助手轮次含已发送但结果未知的图片时，确认前不会再次发送', async () => {
    const previousTasks = useStore.getState().tasks
    useStore.setState({ tasks: [task({ id: 'uncertain', sourceMode: 'agent', agentRoundId: 'round-a', agentConversationId: 'conversation-a',
      outputImages: [], status: 'error', imageRequests: [{ state: 'unknown', queuedAt: 1, startedAt: 2 }] })] })
    try {
      await regenerateAgentAssistantMessage('conversation-a', 'round-a')
      expect(callAgentResponsesApi).not.toHaveBeenCalled()
      const confirm = vi.mocked(useStore.getState().setConfirmDialog).mock.calls[0][0]
      expect(confirm?.title).toBe('确认重新生成本轮？')
      await confirm?.action?.()
      await vi.waitFor(() => expect(callAgentResponsesApi).toHaveBeenCalledOnce())
    } finally {
      useStore.setState({ tasks: previousTasks })
    }
  })

  it('creates a sibling round from the assistant message regardless of retry setting', async () => {
    await regenerateAgentAssistantMessage('conversation-a', 'round-a')

    const conversation = useStore.getState().agentConversations[0]
    const newRound = conversation.rounds.find((round) => round.id !== 'round-a')
    expect(newRound).toMatchObject({
      index: 1,
      parentRoundId: null,
      prompt: '画一只猫',
      inputImageIds: [imageA.id],
      status: 'running',
      outputTaskIds: [],
    })
    expect(conversation.activeRoundId).toBe(newRound?.id)
    expect(conversation.messages).toContainEqual(expect.objectContaining({
      role: 'user',
      content: '画一只猫',
      roundId: newRound?.id,
      inputImageIds: [imageA.id],
    }))
    expect(useStore.getState().agentEditingRoundId).toBeNull()
  })

  it('overwrites the same round when regenerating an error assistant message', async () => {
    useStore.setState({
      agentConversations: [
        agentConversation({
          id: 'conversation-a',
          activeRoundId: 'round-a',
          rounds: [{
            id: 'round-a',
            index: 1,
            parentRoundId: null,
            userMessageId: 'user-a',
            assistantMessageId: 'assistant-a',
            prompt: '画一只猫',
            inputImageIds: [imageA.id],
            outputTaskIds: ['task-a'],
            status: 'error',
            error: '失败',
            createdAt: 1,
            finishedAt: 2,
          }],
          messages: [
            { id: 'user-a', role: 'user', content: '画一只猫', roundId: 'round-a', inputImageIds: [imageA.id], createdAt: 1 },
            { id: 'assistant-a', role: 'assistant', content: '请求失败：失败', roundId: 'round-a', outputTaskIds: ['task-a'], createdAt: 2 },
          ],
        }),
      ],
    })

    await regenerateAgentAssistantMessage('conversation-a', 'round-a')

    const conversation = useStore.getState().agentConversations[0]
    expect(conversation.rounds).toHaveLength(1)
    expect(conversation.activeRoundId).toBe('round-a')
    expect(conversation.rounds[0]).toMatchObject({
      id: 'round-a',
      status: 'running',
      error: null,
      outputTaskIds: [],
      finishedAt: null,
    })
    expect(conversation.messages.find((message) => message.id === 'assistant-a')).toMatchObject({
      content: '',
      outputTaskIds: [],
    })
  })
})

describe('reused task API profile', () => {
  const openaiProfile = createDefaultOpenAIProfile({ id: 'openai-profile', apiKey: 'openai-key' })
  const falProfile = createDefaultFalProfile({ id: 'fal-profile', name: 'fal 配置', apiKey: 'fal-key' })

  beforeEach(async () => {
    await clearTasks()
    useStore.setState({
      settings: normalizeSettings({
        ...DEFAULT_SETTINGS,
        profiles: [openaiProfile, falProfile],
        agentProfiles: undefined,
        activeProfileId: openaiProfile.id,
        reuseTaskApiProfileTemporarily: true,
      }),
      prompt: '',
      inputImages: [],
      maskDraft: null,
      params: { ...DEFAULT_PARAMS },
      tasks: [],
      showSettings: false,
      toast: null,
      reusedTaskApiProfileId: null,
      reusedTaskApiProfileName: null,
      reusedTaskApiProfileMissing: false,
      showToast: vi.fn(),
      setConfirmDialog: vi.fn(),
    })
  })

  it('resolves a task API profile by stored profile id', () => {
    const resolved = getTaskApiProfile(useStore.getState().settings, task({ apiProvider: 'fal', apiProfileId: falProfile.id }))

    expect(resolved?.id).toBe(falProfile.id)
  })

  it('does not resolve a task API profile by stored name or model', () => {
    const resolved = getTaskApiProfile(useStore.getState().settings, task({
      apiProvider: 'fal',
      apiProfileName: falProfile.name,
      apiModel: falProfile.model,
    }))

    expect(resolved).toBeNull()
  })

  it('keeps unlocked preset settings and task profile references on refresh', async () => {
    const provider = { id: 'provider-internal', name: 'Custom Provider', submit: { path: 'v1/generate' } }
    const profile = createDefaultOpenAIProfile({ id: 'profile-internal', isDefault: true, provider: provider.id, model: 'model-v1' })
    const sourceTask = task({ apiProvider: provider.id, apiProfileId: profile.id })
    await putDbTask(sourceTask)
    useStore.setState({
      settings: normalizeSettings({
        ...useStore.getState().settings,
        profiles: [profile, openaiProfile],
        agentProfiles: undefined,
        customProviders: [provider],
        activeProfileId: openaiProfile.id,
      }),
      tasks: [sourceTask],
      reusedTaskApiProfileId: profile.id,
    })

    await useStore.getState().setPresetImportedSettings({
      customProviders: [{ id: provider.id, name: provider.name, submit: { path: 'v2/generate' } }],
      profiles: [{ ...profile, provider: provider.id, model: 'model-v2' }],
      agentProfiles: undefined,
    })

    const state = useStore.getState()
    expect(state.tasks[0]).toMatchObject({
      apiProfileId: profile.id,
      apiProvider: provider.id,
    })
    expect(state.settings.profiles[0]).toMatchObject({ id: profile.id, model: 'model-v1' })
    expect(state.settings.customProviders[0]).toMatchObject({ id: provider.id, submit: { path: 'generate' } })
    expect(state.reusedTaskApiProfileId).toBe(profile.id)
    expect((await getAllTasks())[0]).toMatchObject({
      apiProfileId: profile.id,
      apiProvider: provider.id,
    })
  })

  it('does not change an unlocked preset provider on refresh', async () => {
    const oldProvider = { id: 'provider-old', name: 'Old Provider', submit: { path: 'old' } }
    const profile = createDefaultOpenAIProfile({ id: 'stable-profile', isDefault: true, provider: oldProvider.id })
    const sourceTask = task({ apiProvider: oldProvider.id, apiProfileId: profile.id })
    useStore.setState({
      settings: normalizeSettings({ ...DEFAULT_SETTINGS, customProviders: [oldProvider], profiles: [profile] }),
      tasks: [sourceTask],
    })

    await useStore.getState().setPresetImportedSettings({
      customProviders: [{ id: 'provider-new', name: 'New Provider', submit: { path: 'new' } }],
      profiles: [{ ...profile, provider: 'provider-new', model: 'model-new' }],
      agentProfiles: undefined,
    })

    expect(getTaskApiProfile(useStore.getState().settings, sourceTask)).toMatchObject({
      id: profile.id,
      provider: 'provider-old',
      model: 'gpt-image-2.5-sunburst',
    })
  })

  it('reuses the task API profile temporarily without switching the active profile', async () => {
    await reuseConfig(task({
      apiProvider: 'fal',
      apiProfileId: falProfile.id,
      params: { ...DEFAULT_PARAMS, n: 8, size: 'auto', quality: 'auto' },
    }))

    const state = useStore.getState()
    expect(state.settings.activeProfileId).toBe(openaiProfile.id)
    expect(state.reusedTaskApiProfileId).toBe(falProfile.id)
    expect(state.params).toMatchObject({ n: 4, size: '1360x1024', quality: 'high' })
    expect(state.showToast).toHaveBeenCalledWith('已临时复用该任务的 API 配置「fal 配置」', 'success')
  })

  it('keeps selected image mentions when reusing a task with different current input images', async () => {
    await clearImages()
    await putImage(imageA)
    await putImage(imageB)
    const taskPrompt = `参考 ${getSelectedImageMentionLabel(1)} 生成`

    useStore.setState({
      prompt: `当前 ${getSelectedImageMentionLabel(1)}`,
      inputImages: [
        { id: 'current-x', dataUrl: 'data:image/png;base64,x' },
        { id: 'current-y', dataUrl: 'data:image/png;base64,y' },
      ],
    })

    await reuseConfig(task({
      apiProvider: 'openai',
      apiProfileId: openaiProfile.id,
      prompt: taskPrompt,
      inputImageIds: [imageA.id, imageB.id],
    }))

    const state = useStore.getState()
    expect(state.inputImages.map((img) => img.id)).toEqual([imageA.id, imageB.id])
    expect(state.prompt).toBe(taskPrompt)
  })

  it('clears temporary reuse when switching current settings to the reused API profile', async () => {
    await reuseConfig(task({ apiProvider: 'fal', apiProfileId: falProfile.id }))

    useStore.getState().setSettings({ activeProfileId: falProfile.id })

    const state = useStore.getState()
    expect(state.settings.activeProfileId).toBe(falProfile.id)
    expect(state.reusedTaskApiProfileId).toBeNull()
    expect(state.reusedTaskApiProfileMissing).toBe(false)
  })

  it('normalizes reused params to the current API profile when temporary reuse is disabled', async () => {
    useStore.setState({
      settings: normalizeSettings({
        ...useStore.getState().settings,
        reuseTaskApiProfileTemporarily: false,
      }),
    })

    await reuseConfig(task({
      apiProvider: 'fal',
      apiProfileId: falProfile.id,
      params: { ...DEFAULT_PARAMS, n: 8, size: 'auto', quality: 'auto' },
    }))

    const state = useStore.getState()
    expect(state.settings.activeProfileId).toBe(openaiProfile.id)
    expect(state.reusedTaskApiProfileId).toBeNull()
    expect(state.params).toMatchObject({ n: 8, size: 'auto', quality: 'auto' })
  })

  it('asks whether to submit with current API profile when the reused API profile is missing', async () => {
    await reuseConfig(task({ apiProvider: 'fal', apiProfileId: 'missing-profile' }))

    const state = useStore.getState()
    expect(state.tasks).toEqual([])
    expect(state.setConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({
      title: '找不到 API 配置',
      message: '找不到复用任务所使用的 API 配置「未知配置」，要使用当前的 API 配置「默认」提交任务吗？',
      confirmText: '使用当前配置提交',
      cancelText: '放弃提交',
    }))
    expect(state.showSettings).toBe(false)
  })
})

describe('task failure notification', () => {
  const responsesProfile = createDefaultOpenAIProfile({
    id: 'responses-profile',
    apiKey: 'test-key',
    apiMode: 'responses',
    model: DEFAULT_RESPONSES_MODEL,
  })

  beforeEach(async () => {
    await clearTasks()
    await clearImages()
    await clearAgentConversations()
    vi.mocked(callImageApi).mockReset()
    vi.mocked(callAgentResponsesApi).mockReset()
    vi.mocked(showBrowserNotification).mockClear()
    useStore.setState({
      settings: normalizeSettings({
        ...DEFAULT_SETTINGS,
        profiles: [responsesProfile],
        agentProfiles: undefined,
        activeProfileId: responsesProfile.id,
        taskCompletionNotification: true,
      }),
      appMode: 'gallery',
      prompt: 'prompt',
      inputImages: [],
      maskDraft: null,
      params: { ...DEFAULT_PARAMS },
      tasks: [],
      agentConversations: [agentConversation({ id: 'conversation-a' })],
      activeAgentConversationId: 'conversation-a',
      agentEditingRoundId: null,
      detailTaskId: null,
      showToast: vi.fn(),
    })
  })

  it('notifies a gallery failure once without the error detail', async () => {
    vi.mocked(callImageApi).mockRejectedValueOnce(new Error('接口报错'))

    await submitTask()
    await vi.waitFor(() => expect(useStore.getState().tasks[0]?.status).toBe('error'))

    expect(showBrowserNotification).toHaveBeenCalledOnce()
    expect(showBrowserNotification).toHaveBeenCalledWith('图像生成失败', { body: '请回到应用查看详情。', tag: 'task-failure' })
  })

  it('does not notify a failure when the setting is off', async () => {
    useStore.setState({ settings: { ...useStore.getState().settings, taskCompletionNotification: false } })
    vi.mocked(callImageApi).mockRejectedValueOnce(new Error('接口报错'))

    await submitTask()
    await vi.waitFor(() => expect(useStore.getState().tasks[0]?.status).toBe('error'))

    expect(showBrowserNotification).not.toHaveBeenCalled()
  })

  it('reports batch failures once in the batch summary', async () => {
    vi.mocked(callImageApi)
      .mockRejectedValueOnce(new Error('第一条失败'))
      .mockResolvedValueOnce({ images: [], actualParams: {}, actualParamsList: [], revisedPrompts: [] })
    useStore.setState({
      settings: { ...useStore.getState().settings, showBatchPrompt: true, batchPromptEnabled: true, batchPromptMode: 'queue' },
      prompt: 'first\n\n\nsecond',
    })

    await submitTask()
    await vi.waitFor(() => expect(useStore.getState().batchProgress).toBeNull())

    expect(showBrowserNotification).toHaveBeenCalledOnce()
    expect(showBrowserNotification).toHaveBeenCalledWith('批量生成完成', { body: '批量生成完成：成功 1 条，失败 1 条。', tag: 'task-completion' })
  })

  it('notifies an Agent reply failure', async () => {
    useStore.setState({ appMode: 'agent' })
    vi.mocked(callAgentResponsesApi).mockRejectedValueOnce(new Error('模型不可用'))

    await submitAgentMessage()
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0]).toMatchObject({ status: 'error' }))

    expect(showBrowserNotification).toHaveBeenCalledOnce()
    expect(showBrowserNotification).toHaveBeenCalledWith('Agent 回复失败', { body: '请回到应用查看详情。', tag: 'task-failure' })
  })

  it('notifies when a recovered fal task finally fails', async () => {
    const falProfile = createDefaultFalProfile({ id: 'fal-profile', apiKey: 'fal-key' })
    useStore.setState({ settings: normalizeSettings({ ...useStore.getState().settings, profiles: [falProfile], activeProfileId: falProfile.id }) })
    await putDbTask(task({
      id: 'fal-task',
      apiProvider: 'fal',
      apiProfileId: 'fal-profile',
      status: 'error',
      error: '与 fal.ai 的连接已断开，之后会继续查询任务结果。',
      falRequestId: 'fal-request-id',
      falEndpoint: 'fal-endpoint',
      falRecoverable: true,
      finishedAt: null,
      elapsed: null,
    }))
    vi.mocked(getFalQueuedImageResult).mockRejectedValueOnce(new Error('quota exceeded'))

    await initStore()
    await vi.waitFor(() => expect(useStore.getState().tasks[0]).toMatchObject({ status: 'error', error: 'quota exceeded', falRecoverable: false }))

    expect(showBrowserNotification).toHaveBeenCalledOnce()
    expect(showBrowserNotification).toHaveBeenCalledWith('图像生成失败', { body: '请回到应用查看详情。', tag: 'task-failure' })
  })

  it.each([true, false])('网络已经返回最终图时，慢速本地保存不触发超时（增量回调 %s）', async (incremental) => {
    const db = await import('./lib/db')
    const save = db.storeImageWithSize
    const ready = deferred<void>()
    const finish = deferred<void>()
    const write = vi.spyOn(db, 'storeImageWithSize').mockImplementationOnce(async (...args) => {
      ready.resolve()
      await finish.promise
      return save(...args)
    })
    vi.useFakeTimers()
    try {
      const profile = createDefaultOpenAIProfile({ id: 'slow-save-profile', apiKey: 'test-key', timeout: 1 })
      useStore.setState({ settings: normalizeSettings({ ...useStore.getState().settings, profiles: [profile], activeProfileId: profile.id }) })
      vi.mocked(callImageApi).mockImplementationOnce(async (opts) => {
        const result = { images: ['data:image/png;base64,YQ=='] }
        if (incremental) await opts.onImageResult?.({ requestIndex: 0, result })
        return result
      })
      await submitTask()
      await ready.promise
      await vi.advanceTimersByTimeAsync(1200)
      expect(useStore.getState().tasks[0]?.status).toBe('running')
      finish.resolve()
      await vi.waitFor(() => expect(useStore.getState().tasks[0]?.status).toBe('done'))
      expect(useStore.getState().tasks[0]?.outputImages).toHaveLength(1)
    } finally {
      finish.resolve()
      vi.useRealTimers()
      write.mockRestore()
    }
  })

  it('普通画廊保留 Responses 已完成图项，即使未收到整条响应结束事件', async () => {
    const { callImageApi: realCall } = await vi.importActual<typeof import('./lib/api')>('./lib/api')
    vi.mocked(callImageApi).mockImplementationOnce(realCall)
    const profile = createDefaultOpenAIProfile({ ...responsesProfile, streamImages: true, timeout: 0.1 })
    useStore.setState({ settings: normalizeSettings({ ...useStore.getState().settings, profiles: [profile], activeProfileId: profile.id }) })
    const response = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_item.done","item":{"type":"image_generation_call","id":"ok","result":"YWJj"}}\n\n'))
      },
    }), { headers: { 'Content-Type': 'text/event-stream' } })
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response)
    try {
      await submitTask()
      await vi.waitFor(() => expect(useStore.getState().tasks[0]?.status).toBe('done'))
      expect(useStore.getState().tasks[0]?.outputImages).toHaveLength(1)
      expect(fetchMock).toHaveBeenCalledOnce()
    } finally {
      fetchMock.mockRestore()
    }
  })

  it('notifies a watchdog timeout once and ignores the late request failure', async () => {
    vi.useFakeTimers()
    try {
      const timeoutProfile = createDefaultOpenAIProfile({ id: 'timeout-profile', apiKey: 'test-key', timeout: 1 })
      useStore.setState({ settings: normalizeSettings({ ...useStore.getState().settings, profiles: [timeoutProfile], activeProfileId: timeoutProfile.id }) })
      const request = deferred<Awaited<ReturnType<typeof callImageApi>>>()
      vi.mocked(callImageApi).mockImplementationOnce(() => request.promise)

      await submitTask()
      await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledOnce())
      await vi.advanceTimersByTimeAsync(1000)
      expect(useStore.getState().tasks[0]).toMatchObject({ status: 'error' })
      request.reject(new Error('late failure'))
      await vi.advanceTimersByTimeAsync(0)

      expect(showBrowserNotification).toHaveBeenCalledOnce()
      expect(showBrowserNotification).toHaveBeenCalledWith('图像生成失败', expect.objectContaining({ tag: 'task-failure' }))
    } finally {
      vi.useRealTimers()
    }
  })

  it('only reports the Agent round when its image task fails', async () => {
    const textProfile = createDefaultOpenAIProfile({ id: 'agent-text-profile', apiKey: 'text-key', apiMode: 'responses' })
    const imageProfile = createDefaultFalProfile({ id: 'fal-profile', apiKey: 'fal-key' })
    useStore.setState({
      settings: normalizeSettings({
        ...useStore.getState().settings,
        profiles: [textProfile, imageProfile],
        agentProfiles: undefined,
        activeProfileId: textProfile.id,
        agentApiConfigMode: 'hybrid',
        agentTextProfileId: textProfile.id,
        agentImageProfileId: imageProfile.id,
      }),
      agentConversations: [],
    })
    await putDbTask(task({
      id: 'agent-fal-task',
      apiProvider: 'fal',
      apiProfileId: imageProfile.id,
      status: 'error',
      error: '与 fal.ai 的连接已断开，之后会继续查询任务结果。',
      falRequestId: 'fal-request-id',
      falEndpoint: 'fal-endpoint',
      falRecoverable: true,
      sourceMode: 'agent',
      agentConversationId: 'conversation-a',
      agentRoundId: 'round-a',
      agentMessageId: 'assistant-a',
      agentToolCallId: 'tool-a',
    }))
    await putAgentConversation(agentConversation({
      id: 'conversation-a',
      activeRoundId: 'round-a',
      rounds: [{
        id: 'round-a',
        index: 1,
        parentRoundId: null,
        userMessageId: 'user-a',
        assistantMessageId: 'assistant-a',
        prompt: '画一只猫',
        inputImageIds: [],
        outputTaskIds: ['agent-fal-task'],
        responseOutput: [{ type: 'function_call', name: 'generate_image', call_id: 'tool-a', arguments: JSON.stringify({ id: 'cat', prompt: '画一只猫' }) }],
        status: 'running',
        error: null,
        createdAt: 1,
        finishedAt: null,
      }],
      messages: [
        { id: 'user-a', role: 'user', content: '画一只猫', roundId: 'round-a', createdAt: 1 },
        { id: 'assistant-a', role: 'assistant', content: '', roundId: 'round-a', outputTaskIds: ['agent-fal-task'], createdAt: 2 },
      ],
    }))
    vi.mocked(getFalQueuedImageResult).mockRejectedValueOnce(new Error('quota exceeded'))

    await initStore()
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0]?.rounds[0]).toMatchObject({ status: 'error', error: 'quota exceeded' }))

    expect(showBrowserNotification).toHaveBeenCalledOnce()
    expect(showBrowserNotification).toHaveBeenCalledWith('Agent 回复失败', expect.objectContaining({ tag: 'task-failure' }))
    expect(showBrowserNotification).not.toHaveBeenCalledWith('图像生成失败', expect.anything())
  })

  it('does not notify when the user stops an Agent reply', async () => {
    useStore.setState({ appMode: 'agent' })
    vi.mocked(callAgentResponsesApi).mockImplementationOnce((opts) => new Promise((_, reject) => {
      opts.signal?.addEventListener('abort', () => reject(new DOMException('Agent 请求已停止', 'AbortError')), { once: true })
    }))

    await submitAgentMessage()
    await vi.waitFor(() => expect(callAgentResponsesApi).toHaveBeenCalledOnce())
    stopAgentResponse('conversation-a')
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0].rounds[0]).toMatchObject({ status: 'error', error: '已停止生成。' }))
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(showBrowserNotification).not.toHaveBeenCalled()
  })
})

describe('client connection errors', () => {
  beforeEach(async () => {
    await clearTasks()
    vi.mocked(callImageApi).mockReset()
    const profile = createDefaultOpenAIProfile({ id: 'client-profile', apiKey: 'test-key', apiMode: 'images' })
    useStore.setState({
      settings: normalizeSettings({ ...DEFAULT_SETTINGS, profiles: [profile], activeProfileId: profile.id }),
      appMode: 'gallery',
      prompt: 'prompt',
      inputImages: [],
      maskDraft: null,
      params: { ...DEFAULT_PARAMS },
      tasks: [],
      showToast: vi.fn(),
    })
  })

  it('shows an identified reason without the immediate failure hint', async () => {
    vi.mocked(callImageApi).mockRejectedValueOnce(new FetchConnectError('无法解析域名，请检查 API 地址是否正确。（错误码 11001）'))

    await submitTask()
    await vi.waitFor(() => expect(useStore.getState().tasks[0]?.status).toBe('error'))

    expect(useStore.getState().tasks[0].error).toBe('无法解析域名，请检查 API 地址是否正确。（错误码 11001）')
  })

  it('keeps the immediate failure hint for the fallback reason', async () => {
    vi.mocked(callImageApi).mockRejectedValueOnce(new FetchConnectError('无法连接到服务器。（unexpected eof）'))

    await submitTask()
    await vi.waitFor(() => expect(useStore.getState().tasks[0]?.status).toBe('error'))

    const error = useStore.getState().tasks[0].error!
    expect(error.startsWith('无法连接到服务器。（unexpected eof）\n提示：请求立即失败，可能原因：')).toBe(true)
    expect(error).not.toContain('Failed to fetch')
  })

  it('treats a connection error as recoverable for queued fal requests', async () => {
    const falProfile = createDefaultFalProfile({ id: 'fal-profile', apiKey: 'fal-key' })
    useStore.setState({ settings: normalizeSettings({ ...DEFAULT_SETTINGS, profiles: [falProfile], activeProfileId: falProfile.id }) })
    vi.mocked(callImageApi).mockImplementationOnce(async (opts) => {
      opts.onFalRequestEnqueued?.({ requestId: 'fal-request', endpoint: 'fal-endpoint' })
      // 消息不含“连接”“断开”等字样，只能靠错误类型判断为可恢复
      throw new FetchConnectError('无法解析域名，请检查 API 地址是否正确。（错误码 11001）')
    })

    await submitTask()
    await vi.waitFor(() => expect(useStore.getState().tasks[0]?.status).toBe('error'))

    expect(useStore.getState().tasks[0]).toMatchObject({ falRecoverable: true, error: '与 fal.ai 的连接已断开，之后会继续查询任务结果。' })
    await removeTask(useStore.getState().tasks[0])
  })

  it.each([
    ['连接被服务器重置。（错误码 10054）', true],
    ['无法解析域名，请检查 API 地址是否正确。（错误码 11001）', false],
  ])('adds the gateway timeout hint after about 60 seconds only when the connection was dropped: %s', async (reason, hinted) => {
    const now = Date.now()
    const dateNow = vi.spyOn(Date, 'now')
    vi.mocked(callImageApi).mockImplementationOnce(async () => {
      dateNow.mockReturnValue(now + 60_000)
      throw new FetchConnectError(reason)
    })

    try {
      await submitTask()
      await vi.waitFor(() => expect(useStore.getState().tasks[0]?.status).toBe('error'))
    } finally {
      dateNow.mockRestore()
    }

    const error = useStore.getState().tasks[0].error!
    if (hinted) expect(error.startsWith(`${reason}\n提示：请求等待约 60 秒后被断开`)).toBe(true)
    else expect(error).toBe(reason)
  })
})


describe('site backup profile collisions', () => {
  beforeEach(async () => {
    vi.resetModules()
    vi.stubEnv('VITE_SITE_MODE', 'true')
    await clearTasks()
    await clearAgentConversations()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it.each(['single', 'multipart', 'multiple'])('导入 %s 备份时重映射冲突配置的任务引用，保留已有配置和任务', async (mode) => {
    const profiles = await import('./lib/apiProfiles')
    const policy = await import('./lib/presetConfig')
    const store = await import('./store')
    const local = profiles.createDefaultOpenAIProfile({ id: 'shared', baseUrl: 'https://site.example/v1', apiKey: 'local-test-key' })
    const grok = { ...local, provider: 'grok', model: 'grok-imagine-image', apiKey: 'backup-test-key' }
    const localTask = task({ id: 'local-task', apiProfileId: local.id, apiProvider: local.provider })
    const backupTask = task({ id: 'backup-task', apiProfileId: grok.id, apiProvider: grok.provider, apiModel: grok.model })
    policy.setPresetConfig({ customProviders: [], profiles: [local] })
    store.useStore.setState({ settings: profiles.normalizeSettings({ profiles: [local], activeProfileId: local.id }), tasks: [localTask], agentConversations: [], showToast: vi.fn() })
    await putDbTask(localTask)
    const settings = profiles.normalizeSettings({ profiles: [grok], activeProfileId: grok.id })
    const first = { version: 3 as const, exportedAt: new Date(0).toISOString(), settings, tasks: [backupTask] }
    const secondTask = { ...backupTask, id: 'backup-task-2' }
    const secondProfile = { ...grok, baseUrl: 'https://other.example/v1', apiKey: 'second-backup-test-key' }
    const files = mode === 'single' ? [importFile(first)] : mode === 'multipart'
      ? [importFile({ ...first, backupPart: { id: 'backup', index: 1, total: 2 } }), importFile({ version: 3, exportedAt: first.exportedAt, backupPart: { id: 'backup', index: 2, total: 2 }, tasks: [secondTask] })].reverse()
      : [importFile(first), importFile({ ...first, settings: profiles.normalizeSettings({ profiles: [secondProfile] }), tasks: [secondTask] })]

    expect(await store.importData(files, { importConfig: true, importTasks: true })).toBe(true)
    const state = store.useStore.getState()
    const restoredProfile = state.settings.profiles.find((profile) => profile.apiKey === grok.apiKey)!
    expect(restoredProfile.id).not.toBe(local.id)
    expect(state.settings.profiles.find((profile) => profile.id === local.id)).toMatchObject(local)
    expect(state.tasks.find((item) => item.id === localTask.id)?.apiProfileId).toBe(local.id)
    const restoredTask = state.tasks.find((item) => item.id === backupTask.id)!
    expect(restoredTask.apiProfileId).toBe(restoredProfile.id)
    expect(store.getTaskApiProfile(state.settings, restoredTask)).toMatchObject({ provider: 'grok', apiKey: grok.apiKey })
    expect((await getAllTasks()).find((item) => item.id === backupTask.id)?.apiProfileId).toBe(restoredProfile.id)
    if (mode !== 'single') {
      const secondId = mode === 'multipart' ? restoredProfile.id : state.settings.profiles.find((profile) => profile.apiKey === secondProfile.apiKey)!.id
      expect(state.tasks.find((item) => item.id === secondTask.id)?.apiProfileId).toBe(secondId)
      expect((await getAllTasks()).find((item) => item.id === secondTask.id)?.apiProfileId).toBe(secondId)
      if (mode === 'multiple') expect(secondId).not.toBe(restoredProfile.id)
    }
  })

  it('仅导入任务时不合并配置或改写其配置 ID', async () => {
    const profiles = await import('./lib/apiProfiles')
    const policy = await import('./lib/presetConfig')
    const store = await import('./store')
    const local = profiles.createDefaultOpenAIProfile({ id: 'shared', baseUrl: 'https://site.example/v1', apiKey: 'local-test-key' })
    policy.setPresetConfig({ customProviders: [], profiles: [local] })
    store.useStore.setState({ settings: profiles.normalizeSettings({ profiles: [local] }), tasks: [], agentConversations: [], showToast: vi.fn() })
    const importedTask = task({ apiProfileId: local.id, apiProvider: 'grok' })
    const settings = profiles.normalizeSettings({ profiles: [{ ...local, provider: 'grok', apiKey: 'backup-test-key' }] })
    expect(await store.importData(importFile({ version: 3, exportedAt: new Date(0).toISOString(), settings, tasks: [importedTask] }), { importConfig: false, importTasks: true })).toBe(true)
    expect(store.useStore.getState().settings.profiles).toEqual([local])
    expect((await getAllTasks())[0].apiProfileId).toBe(local.id)
  })
})

describe('Grok task lifecycle', () => {
  const grokProfile = { id: 'grok-profile', name: 'Grok', provider: 'grok', baseUrl: 'https://relay.example/v1', apiKey: 'grok-test-key', model: 'grok-imagine-image' }
  const textProfile = createDefaultOpenAIProfile({ id: 'grok-text-profile', baseUrl: 'https://relay.example/v1', apiKey: 'text-test-key', apiMode: 'responses', model: DEFAULT_RESPONSES_MODEL })

  beforeEach(async () => {
    await clearTasks()
    await clearImages()
    await clearAgentConversations()
    vi.mocked(callImageApi).mockReset().mockResolvedValue({ images: ['data:image/jpeg;base64,grok-result'], actualParamsList: [{ output_format: 'jpeg' }] })
    vi.mocked(callAgentResponsesApi).mockReset()
    useStore.setState({
      settings: normalizeSettings({ profiles: [grokProfile, textProfile], activeProfileId: grokProfile.id }),
      prompt: 'Grok test', params: { ...DEFAULT_PARAMS, resolution: '2k', aspect_ratio: '16:9' },
      tasks: [], inputImages: [], maskDraft: null, maskEditorImageId: null,
      appMode: 'gallery', agentConversations: [], activeAgentConversationId: null, agentEditingRoundId: null,
      reusedTaskApiProfileId: null, reusedTaskApiProfileName: null, reusedTaskApiProfileMissing: false, reusedTaskApiModel: null,
      batchProgress: null, showToast: vi.fn(), confirmDialog: null,
    })
  })

  it.each(['mask', 'references'])('rejects unsupported gallery %s without saving inputs or changing the draft', async (kind) => {
    const images = kind === 'mask' ? [imageA] : [imageA, imageB, { ...imageA, id: 'c' }, { ...imageB, id: 'd' }]
    const mask = kind === 'mask' ? { targetImageId: imageA.id, maskDataUrl: 'data:image/png;base64,mask', updatedAt: 1 } : null
    useStore.setState({ inputImages: images, maskDraft: mask })
    await submitTask()
    expect(useStore.getState().tasks).toEqual([])
    expect(await getAllImageIds()).toEqual([])
    expect(useStore.getState().inputImages).toEqual(images)
    expect(useStore.getState().maskDraft).toEqual(mask)
    expect(callImageApi).not.toHaveBeenCalled()
    expect(useStore.getState().showToast).toHaveBeenCalledWith(expect.stringContaining(kind === 'mask' ? '遮罩' : '3 张'), 'error')
  })

  it.each([200, 500])('does not start queued Grok requests after deletion when the first batch returns HTTP %s', async (status) => {
    const { callImageApi: realCallImageApi } = await vi.importActual<typeof import('./lib/api')>('./lib/api')
    const { enqueueImageRequest: enqueueRealImageRequest } = await import('./lib/imageRequestQueue')
    const firstBatch = deferred<void>()
    // 预占两个 Grok 槽位，使十张批次中保留两张等待项，验证删除后不会继续发送。
    const occupied = Promise.all(Array.from({ length: 2 }, () => enqueueRealImageRequest(() => firstBatch.promise, { lane: 'grok' })))
    const settled = deferred<void>()
    vi.mocked(callImageApi).mockImplementation(async (opts) => {
      try {
        return await realCallImageApi(opts)
      } finally {
        settled.resolve()
      }
    })
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      await firstBatch.promise
      return new Response(JSON.stringify(status === 200 ? { data: [{ b64_json: 'iVBORw0KGgoAAAANSUhEUg==' }] } : { error: { message: 'failed' } }), { status })
    })
    try {
      useStore.setState({ params: { ...DEFAULT_PARAMS, n: 10 } })
      await submitTask()
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(8))
      await removeTask(useStore.getState().tasks[0])
      firstBatch.resolve()
      await settled.promise
      expect(fetchMock).toHaveBeenCalledTimes(8)
      expect(useStore.getState().tasks).toEqual([])
      expect(await getAllTasks()).toEqual([])
    } finally {
      firstBatch.resolve()
      await occupied
      fetchMock.mockRestore()
    }
  })

  it('preserves native geometry through saved tasks, reuse, and retry', async () => {
    await submitTask()
    await vi.waitFor(() => expect(useStore.getState().tasks[0]?.status).toBe('done'))
    const original = useStore.getState().tasks[0]
    expect(original).toMatchObject({ apiProvider: 'grok', params: { resolution: '2k', aspect_ratio: '16:9' } })
    expect((await getAllTasks())[0].params).toMatchObject({ resolution: '2k', aspect_ratio: '16:9' })
    await reuseConfig(original)
    expect(useStore.getState().params).toMatchObject({ resolution: '2k', aspect_ratio: '16:9' })
    await retryTask(original)
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledTimes(2))
    expect(vi.mocked(callImageApi).mock.calls[1][0].params).toMatchObject({ resolution: '2k', aspect_ratio: '16:9' })
    await vi.waitFor(() => expect(useStore.getState().tasks.every((item) => item.status === 'done')).toBe(true))
  })

  it('rejects masks before creating an Agent conversation or saving images', async () => {
    const mask = { targetImageId: imageA.id, maskDataUrl: 'data:image/png;base64,mask', updatedAt: 1 }
    useStore.setState({
      settings: normalizeSettings({ profiles: [grokProfile, textProfile], activeProfileId: textProfile.id, agentApiConfigMode: 'hybrid', agentTextProfileId: textProfile.id, agentImageProfileId: grokProfile.id }),
      appMode: 'agent', inputImages: [imageA], maskDraft: mask,
    })
    await submitAgentMessage()
    expect(useStore.getState().agentConversations).toEqual([])
    expect(useStore.getState().maskDraft).toEqual(mask)
    expect(await getAllImageIds()).toEqual([])
    expect(callAgentResponsesApi).not.toHaveBeenCalled()
  })

  it('routes the Agent image function to Grok while keeping text credentials separate', async () => {
    useStore.setState({
      settings: normalizeSettings({ profiles: [grokProfile, textProfile], activeProfileId: textProfile.id, agentApiConfigMode: 'hybrid', agentTextProfileId: textProfile.id, agentImageProfileId: grokProfile.id, agentMaxToolRounds: 2 }),
      appMode: 'agent',
    })
    vi.mocked(callAgentResponsesApi)
      .mockResolvedValueOnce({ text: '', images: [], outputItems: [{ type: 'function_call', name: 'generate_image', call_id: 'grok-call', arguments: JSON.stringify({ id: 'grok-image', prompt: 'a cat' }) }], responseId: 'grok-text-1' })
      .mockResolvedValueOnce({ text: 'done', images: [], outputItems: [], responseId: 'grok-text-2' })
    await submitAgentMessage()
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledTimes(1))
    const request = vi.mocked(callImageApi).mock.calls[0][0]
    expect(request.settings.apiKey).toBe('grok-test-key')
    expect(request.params).toMatchObject({ resolution: '2k', aspect_ratio: '16:9', n: 1 })
    expect(vi.mocked(callAgentResponsesApi).mock.calls[0][0].profile.apiKey).toBe('text-test-key')
    await vi.waitFor(() => expect(useStore.getState().agentConversations[0]?.rounds[0]?.status).toBe('done'))
    expect(useStore.getState().tasks[0]).toMatchObject({ apiProvider: 'grok', status: 'done' })
  })

  it('restores Grok geometry and profile identity from a ZIP manifest', async () => {
    const original = task({ apiProvider: 'grok', apiProfileId: grokProfile.id, params: { ...DEFAULT_PARAMS, resolution: '2k', aspect_ratio: '9:16' } })
    const imported = await importData(importFile({ version: 3, exportedAt: new Date(0).toISOString(), settings: useStore.getState().settings, tasks: [original] }), { importConfig: true, importTasks: true })
    expect(imported).toBe(true)
    expect(useStore.getState().tasks[0]).toMatchObject({ apiProvider: 'grok', params: { resolution: '2k', aspect_ratio: '9:16' } })
    expect(useStore.getState().settings.profiles.find((profile) => profile.id === grokProfile.id)?.provider).toBe('grok')
  })

  it('does not migrate built-in Grok tasks or tasks whose original profile is missing', () => {
    const original = task({ apiProvider: 'grok', apiProfileId: grokProfile.id })
    expect(migrateLegacyGrokTask(original, useStore.getState().settings)).toBe(original)
    const legacy = normalizeSettings({
      customProviders: [{ id: 'grok', name: 'Legacy', submit: { path: 'legacy/image' } }],
      profiles: [{ ...grokProfile, id: 'other-profile' }],
      agentProfiles: undefined,
    })
    expect(migrateLegacyGrokTask(original, legacy)).toBe(original)
  })

  it.each(['local', 'zip'])('preserves a legacy custom Grok task and its retry protocol after %s restore', async (mode) => {
    const legacySettings = {
      ...useStore.getState().settings,
      customProviders: [{ id: 'grok', name: 'Legacy Grok', submit: { path: 'custom/image', body: { prompt: '$prompt', legacy: true } } }],
      profiles: [{ ...useStore.getState().settings.profiles[0], id: 'legacy-profile', model: 'legacy-model' }],
      agentProfiles: undefined,
      activeProfileId: 'legacy-profile',
    }
    const original = task({ apiProvider: 'grok', apiProfileId: 'legacy-profile', apiModel: 'legacy-model' })
    if (mode === 'local') {
      useStore.setState({ settings: normalizeSettings(legacySettings) })
      await putDbTask(original)
      await initStore()
    } else {
      expect(await importData(importFile({ version: 3, exportedAt: new Date(0).toISOString(), settings: legacySettings, tasks: [original] }), { importConfig: true, importTasks: true })).toBe(true)
    }
    const restored = useStore.getState().tasks[0]
    const customId = useStore.getState().settings.customProviders[0].id
    expect(restored).toMatchObject({ apiProvider: customId, apiProfileId: 'legacy-profile' })
    expect((await getAllTasks())[0].apiProvider).toBe(customId)
    expect(getTaskApiProfile(useStore.getState().settings, restored)).toMatchObject({ provider: customId, model: 'legacy-model' })
    // 使用真实分派逻辑和模拟 HTTP，确认历史重试没有进入内置 Grok 参数校验或路径。
    const { callImageApi: realCallImageApi } = await vi.importActual<typeof import('./lib/api')>('./lib/api')
    vi.mocked(callImageApi).mockImplementation(realCallImageApi)
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ data: [{ b64_json: 'iVBORw0KGgoAAAANSUhEUg==' }] })))
    try {
      useStore.getState().setSettings({ activeProfileId: 'legacy-profile' })
      await retryTask(restored)
      await vi.waitFor(() => expect(useStore.getState().tasks[0]?.status).toBe('done'))
      expect(String(fetchMock.mock.calls[0][0])).toBe('https://relay.example/v1/custom/image')
      expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).legacy).toBe(true)
    } finally {
      fetchMock.mockRestore()
    }
  })

  it('rejects a historical mask when retrying with Grok before creating a task', async () => {
    const original = task({ maskImageId: 'old-mask', inputImageIds: [imageA.id] })
    useStore.setState({ tasks: [original] })
    await retryTask(original)
    expect(useStore.getState().tasks).toEqual([original])
    expect(callImageApi).not.toHaveBeenCalled()
  })
})


describe('工作区配置与参数隔离', () => {
  const image = createDefaultOpenAIProfile({ id: 'shared-id', apiKey: 'fixture-gallery', model: 'image-a, image-b' })
  const text = createDefaultOpenAIProfile({ id: 'shared-id', apiKey: 'fixture-agent', apiMode: 'responses', model: 'text-a, text-b' })

  beforeEach(async () => {
    setPresetConfig(null)
    await clearTasks()
    vi.mocked(callImageApi).mockReset().mockResolvedValue({ images: [], actualParams: {}, actualParamsList: [], revisedPrompts: [] })
    useStore.setState({ settings: normalizeSettings({ profiles: [image], agentProfiles: [text], agentTextProfileId: text.id }), appMode: 'gallery', params: { ...DEFAULT_PARAMS }, galleryParams: { ...DEFAULT_PARAMS }, agentParams: { ...DEFAULT_PARAMS, quality: 'high' }, agentConversations: [], activeAgentConversationId: null, galleryInputDraft: null, agentInputDrafts: {}, tasks: [], reusedTaskApiProfileId: null, reusedTaskApiProfileScope: 'gallery', reusedTaskApiProfileMissing: false, showToast: vi.fn() })
  })

  it('切换工作区分别恢复尺寸和质量，默认打开各自的配置页', () => {
    useStore.getState().setParams({ size: '1536x1024', quality: 'low' })
    useStore.getState().setAppMode('agent')
    expect(useStore.getState().appMode).toBe('agent')
    expect(useStore.getState().params).toMatchObject({ size: 'auto', quality: 'high' })
    useStore.getState().setParams({ size: '1024x1536' })
    useStore.getState().setShowSettings(true)
    expect(useStore.getState().settingsTabRequest).toBe('agent')
    useStore.getState().setAppMode('gallery')
    expect(useStore.getState().params).toMatchObject({ size: '1536x1024', quality: 'low' })
    useStore.getState().setShowSettings(true)
    expect(useStore.getState().settingsTabRequest).toBe('api')
    useStore.getState().setAppMode('agent')
    expect(useStore.getState().params).toMatchObject({ size: '1024x1536', quality: 'high' })
  })

  it('同 ID 的历史任务从原工作区读取配置，失效时不回退另一套密钥', () => {
    const settings = useStore.getState().settings
    expect(getTaskApiProfile(settings, task({ apiProfileId: image.id }))?.apiKey).toBe('fixture-gallery')
    expect(getTaskApiProfile(settings, task({ apiProfileId: text.id, agentConversationId: 'conversation-a' }))?.apiKey).toBe('fixture-agent')
    expect(getTaskApiProfile({ ...settings, agentProfiles: [] }, task({ apiProfileId: text.id, apiConfigScope: 'agent' }))).toBeNull()
  })

  it('修改图片模型选择和密钥不改 Agent；从 Agent 重试仍使用原配置', async () => {
    const settings = useStore.getState().settings
    useStore.getState().setSettings({ profiles: [{ ...image, apiKey: 'fixture-gallery-updated', selectedModel: 'image-b' }] })
    expect(useStore.getState().settings.agentProfiles).toEqual(settings.agentProfiles)
    const source = task({ id: 'independent-retry', apiProfileId: text.id, apiConfigScope: 'agent', apiModel: 'text-b' })
    useStore.setState({ tasks: [source] })
    await retryTask(source)
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledOnce())
    expect(callImageApi).toHaveBeenCalledWith(expect.objectContaining({ settings: expect.objectContaining({ apiKey: 'fixture-agent', model: 'text-b' }) }))
    expect(useStore.getState().settings.profiles[0].apiKey).toBe('fixture-gallery-updated')
  })

  it('原任务配置缺失时不创建重试任务，也不发出请求', async () => {
    const source = task({ id: 'missing-profile', apiProfileId: 'missing', apiConfigScope: 'agent' })
    useStore.setState({ tasks: [source] })
    await retryTask(source)
    expect(callImageApi).not.toHaveBeenCalled()
    expect(useStore.getState().tasks).toEqual([source])
    expect(useStore.getState().showToast).toHaveBeenCalledWith(expect.stringContaining('原任务的配置已不存在'), 'error')
  })

  it('批量生成在清除临时复用状态后，仍按提交时的 Agent 配置归属请求', async () => {
    useStore.setState({
      settings: { ...useStore.getState().settings, reuseTaskApiProfileTemporarily: true, showBatchPrompt: true, batchPromptEnabled: true, batchPromptMode: 'queue' },
      prompt: '第一张图片\n\n\n第二张图片',
      inputImages: [], maskDraft: null, batchProgress: null,
    })
    useStore.getState().setReusedTaskApiProfile(text.id, false, text.name, 'text-b', 'agent')
    await submitTask()
    expect(callImageApi).toHaveBeenCalledTimes(2)
    for (const [request] of vi.mocked(callImageApi).mock.calls) {
      expect(request.settings.apiKey).toBe('fixture-agent')
      expect(request.settings.model).toBe('text-b')
    }
    expect(useStore.getState().tasks.every((item) => item.apiConfigScope === 'agent')).toBe(true)
    expect(useStore.getState().reusedTaskApiProfileId).toBeNull()
  })
})

describe('任务配置固定绑定', () => {
  it('创建 Responses 任务时持久化图片工具模型，失败重试仍沿用原快照', async () => {
    await clearTasks()
    const profile = createDefaultOpenAIProfile({ id: 'responses-snapshot', apiKey: 'test-key', apiMode: 'responses', model: 'gpt-6.1-sol', imageGenerationModel: 'gpt-image-2.5-sunburst' })
    vi.mocked(callImageApi).mockReset().mockRejectedValueOnce(new Error('busy')).mockResolvedValueOnce({ images: [], actualParams: {}, actualParamsList: [], revisedPrompts: [] })
    useStore.setState({ settings: normalizeSettings({ profiles: [profile] }), tasks: [], appMode: 'gallery', prompt: 'prompt', inputImages: [], maskDraft: null, params: { ...DEFAULT_PARAMS }, reusedTaskApiProfileId: null, showToast: vi.fn() })
    await submitTask()
    await vi.waitFor(() => expect(useStore.getState().tasks[0]?.status).toBe('error'))
    const source = useStore.getState().tasks[0]
    expect((await getAllTasks())[0]).toMatchObject({ apiMode: 'responses', apiModel: profile.model, apiImageModel: profile.imageGenerationModel })
    await retryTask(source)
    await vi.waitFor(() => expect(useStore.getState().tasks[0]?.status).toBe('done'))
    expect((await getAllTasks())[0]).toMatchObject({ apiMode: 'responses', apiModel: profile.model, apiImageModel: profile.imageGenerationModel })
  })

  it('旧任务补图不把当前图片工具模型追认为已保存结果的模型', async () => {
    await clearTasks()
    const profile = createDefaultOpenAIProfile({ id: 'legacy-responses', apiKey: 'test-key', apiMode: 'responses', model: 'gpt-6.1-sol', imageGenerationModel: 'gpt-image-2.5-sunburst' })
    const source = task({ apiProfileId: profile.id, apiMode: 'responses', apiModel: profile.model, params: { ...DEFAULT_PARAMS, n: 2 }, outputImages: ['old-output'], outputErrors: [{ requestIndex: 1, error: 'busy' }] })
    vi.mocked(callImageApi).mockReset().mockResolvedValueOnce({ images: [], actualParams: {}, actualParamsList: [], revisedPrompts: [] })
    useStore.setState({ settings: normalizeSettings({ profiles: [profile] }), tasks: [source], showToast: vi.fn() })
    await retryTask(source, 1)
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledOnce())
    expect(useStore.getState().tasks[0].apiImageModel).toBeUndefined()
    expect(useStore.getState().tasks[0].outputImages).toContain('old-output')
  })

  it('禁止历史任务随配置切换 API 路径或 Responses 图片模型', () => {
    const profile = createDefaultOpenAIProfile({ id: 'route-bound', apiMode: 'responses', model: 'gpt-6.1-sol', imageGenerationModel: 'gpt-image-2.5-sunburst' })
    const settings = normalizeSettings({ profiles: [profile] })
    const source = task({ apiProfileId: profile.id, apiModel: profile.model, apiMode: 'responses', apiImageModel: profile.imageGenerationModel })
    expect(getTaskApiProfile(settings, source, true)).toMatchObject({ apiMode: 'responses', imageGenerationModel: 'gpt-image-2.5-sunburst' })
    expect(getTaskApiProfile(normalizeSettings({ profiles: [{ ...profile, apiMode: 'images' }] }), source, true)).toBeNull()
    expect(getTaskApiProfile(normalizeSettings({ profiles: [{ ...profile, imageGenerationModel: 'gpt-image-2.6-flare' }] }), source, true)).toBeNull()
  })

  it('原模型已移除时不回退当前选中的模型', () => {
    const profile = createDefaultOpenAIProfile({ id: 'bound', model: 'new-model', apiKey: 'test-key' })
    const settings = normalizeSettings({ profiles: [profile], activeProfileId: profile.id })
    expect(getTaskApiProfile(settings, task({ apiProfileId: 'bound', apiModel: 'old-model' }), true)).toBeNull()
  })

  it('缺少历史模型时不猜测配置当前模型', () => {
    const profile = createDefaultOpenAIProfile({ id: 'bound', model: 'new-model', apiKey: 'test-key' })
    expect(getTaskApiProfile(normalizeSettings({ profiles: [profile] }), task({ apiProfileId: 'bound', apiModel: undefined }), true)).toBeNull()
  })

  it('收到首张最终图即持久化，后续请求失败仍保留该图', async () => {
    await clearTasks()
    const profile = createDefaultOpenAIProfile({ id: 'bound', apiKey: 'test-key', baseUrl: 'https://api.example.com/v1' })
    const source = task({ id: 'incremental', status: 'error', outputImages: [], params: { ...DEFAULT_PARAMS, n: 3 }, apiProfileId: profile.id, apiModel: profile.model })
    useStore.setState({ settings: normalizeSettings({ profiles: [profile], activeProfileId: profile.id }), tasks: [source], showToast: vi.fn() })
    const gate = deferred<Awaited<ReturnType<typeof callImageApi>>>()
    vi.mocked(callImageApi).mockImplementationOnce(async (opts) => {
      await opts.onImageResult?.({ requestIndex: 0, result: { images: ['data:image/png;base64,1024x1024'] } })
      return gate.promise
    })
    const handled = gate.promise.catch(() => {})
    await retryTask(source)
    try {
      await vi.waitFor(async () => expect((await getAllTasks()).find((item) => item.id === source.id)?.outputImages).toHaveLength(1))
    } finally { gate.reject(new Error('连接断开')); await handled }
    await vi.waitFor(() => expect(useStore.getState().tasks[0].status).not.toBe('running'))
    expect(useStore.getState().tasks[0].outputImages).toHaveLength(1)
  })
})

describe('批量可靠性边界', () => {
  beforeEach(async () => {
    await clearTasks()
    await clearImages()
    vi.mocked(callImageApi).mockReset()
    const profile = createDefaultOpenAIProfile({ id: 'reliable', apiKey: 'test-key', baseUrl: 'https://api.example.com/v1' })
    useStore.setState({ settings: normalizeSettings({ profiles: [profile], activeProfileId: profile.id }), tasks: [], showToast: vi.fn(), confirmDialog: null, setConfirmDialog: (dialog) => useStore.setState({ confirmDialog: dialog }) })
  })

  it.each([false, true])('全失败任务只补选中的位置，兼容旧记录=%s', async (legacy) => {
    const profile = useStore.getState().settings.profiles[0]
    const source = task({ status: 'error', error: '参数拒绝', apiProfileId: profile.id, apiModel: profile.model,
      params: { ...DEFAULT_PARAMS, n: 3 }, outputImages: [],
      outputErrors: legacy ? undefined : [0, 1, 2].map((requestIndex) => ({ requestIndex, error: '参数拒绝' })) })
    useStore.setState({ tasks: [source] })
    vi.mocked(callImageApi).mockResolvedValueOnce({ images: ['data:image/png;base64,1024x1024'] })
    await retryTask(source, 1)
    await vi.waitFor(() => expect(callImageApi).toHaveBeenCalledOnce())
    expect(vi.mocked(callImageApi).mock.calls[0][0].params.n).toBe(1)
    await vi.waitFor(() => expect(useStore.getState().tasks[0].status).toBe('done'))
    const result = useStore.getState().tasks[0]
    expect(result.params.n).toBe(3)
    expect(result.outputImages).toHaveLength(1)
    expect(result.outputErrors?.map((item) => item.requestIndex)).toEqual([0, 2])
  })

  it('重试只确认选中位置的未知结果，保留其他未知位置且不重发成功图片', async () => {
    const profile = useStore.getState().settings.profiles[0]
    const source = task({ status: 'error', error: '请求中断', apiProfileId: profile.id, apiModel: profile.model,
      params: { ...DEFAULT_PARAMS, n: 3 }, outputImages: ['saved'],
      outputErrors: [{ requestIndex: 1, error: '未知' }, { requestIndex: 2, error: '未发送' }],
      imageRequests: [{ state: 'saved', queuedAt: 1 }, { state: 'unknown', queuedAt: 1 }, { state: 'queued', queuedAt: 1 }] })
    useStore.setState({ tasks: [source] })
    await retryTask(source, 1)
    expect(callImageApi).not.toHaveBeenCalled()
    expect(useStore.getState().confirmDialog?.message).toContain('计费')
    useStore.setState({ confirmDialog: null })
    vi.mocked(callImageApi).mockResolvedValueOnce({ images: ['data:image/png;base64,1024x1024'] })
    await retryTask(source, 2)
    await vi.waitFor(() => expect(useStore.getState().tasks[0].status).toBe('done'))
    expect(useStore.getState().confirmDialog).toBeNull()
    expect(vi.mocked(callImageApi).mock.calls[0][0].params.n).toBe(1)
    expect(useStore.getState().tasks[0].outputImages[0]).toBe('saved')
    expect(useStore.getState().tasks[0].outputErrors?.map((item) => item.requestIndex)).toEqual([1])
    expect(useStore.getState().tasks[0].imageRequests?.[1].state).toBe('unknown')
  })

  it('重试旧任务的排队起点使用本轮时间，不把创建以来的时间计入排队', async () => {
    const profile = useStore.getState().settings.profiles[0]
    const source = task({ status: 'error', createdAt: 1, apiProfileId: profile.id, apiModel: profile.model, outputImages: [] })
    useStore.setState({ tasks: [source] })
    const beforeRetry = Date.now()
    vi.mocked(callImageApi).mockImplementationOnce(async (opts) => {
      opts.onRequestState?.({ state: 'running', requestIndex: 0, position: 0 })
      return { images: ['data:image/png;base64,1024x1024'] }
    })
    await retryTask(source)
    await vi.waitFor(() => expect(useStore.getState().tasks[0].status).toBe('done'))
    expect(useStore.getState().tasks[0].imageRequests?.[0].queuedAt).toBeGreaterThanOrEqual(beforeRetry)
    expect(useStore.getState().tasks[0].createdAt).toBe(1)
  })

  it('无归属旧任务不能使用当前配置重试', async () => {
    const source = task({ status: 'error', apiProfileId: undefined })
    useStore.setState({ tasks: [source] })
    await retryTask(source)
    expect(callImageApi).not.toHaveBeenCalled()
    expect(useStore.getState().tasks[0]).toEqual(source)
  })

  it('重试参数不再兼容时拒绝请求，不静默修改历史参数', async () => {
    const profile = useStore.getState().settings.profiles[0]
    const source = task({ status: 'error', apiProfileId: profile.id, apiModel: profile.model, params: { ...DEFAULT_PARAMS, n: 11 } })
    useStore.setState({ tasks: [source] })
    await retryTask(source)
    expect(callImageApi).not.toHaveBeenCalled()
    expect(useStore.getState().tasks[0].params.n).toBe(11)
    expect(useStore.getState().showToast).toHaveBeenCalledWith(expect.stringContaining('最多生成 10 张'), 'error')
  })

  it('结果未知的补图必须提示可能重复计费，取消时不请求', async () => {
    const profile = useStore.getState().settings.profiles[0]
    const source = task({ status: 'error', apiProfileId: profile.id, apiModel: profile.model, imageRequests: [{ state: 'unknown', queuedAt: 1 }] })
    useStore.setState({ tasks: [source] })
    await retryTask(source)
    expect(callImageApi).not.toHaveBeenCalled()
    expect(useStore.getState().confirmDialog?.message).toContain('计费')
  })

  it('乱序最终图按槽位保存，重复回调不重复新增图片', async () => {
    const profile = useStore.getState().settings.profiles[0]
    const source = task({ status: 'error', apiProfileId: profile.id, apiModel: profile.model, params: { ...DEFAULT_PARAMS, n: 3 } })
    useStore.setState({ tasks: [source] })
    vi.mocked(callImageApi).mockImplementationOnce(async (opts) => {
      const result = { images: ['data:image/png;base64,1024x512'] }
      await opts.onImageResult?.({ requestIndex: 2, result })
      await opts.onImageResult?.({ requestIndex: 2, result })
      await opts.onImageResult?.({ requestIndex: 0, result: { images: ['data:image/png;base64,512x1024'] } })
      return { images: ['data:image/png;base64,512x1024', ...result.images], failedRequests: [{ requestIndex: 1, error: '参数拒绝' }] }
    })
    await retryTask(source)
    await vi.waitFor(() => expect(useStore.getState().tasks[0].status).toBe('done'))
    const saved = useStore.getState().tasks[0]
    expect(saved.outputImages).toHaveLength(2)
    expect(saved.outputErrors).toEqual([{ requestIndex: 1, error: '参数拒绝' }])
    expect(saved.actualParamsByImage?.[saved.outputImages[0]].size).toBe('512x1024')
    expect((await getAllTasks())[0].outputImages).toEqual(saved.outputImages)
  })

  it('后续任务引用写入失败不抹掉已落盘图片，也不报告新图片保存成功', async () => {
    const profile = useStore.getState().settings.profiles[0]
    const source = task({ status: 'error', apiProfileId: profile.id, apiModel: profile.model, params: { ...DEFAULT_PARAMS, n: 2 } })
    useStore.setState({ tasks: [source] })
    vi.mocked(callImageApi).mockImplementationOnce(async (opts) => {
      await opts.onImageResult?.({ requestIndex: 0, result: { images: ['data:image/png;base64,1024x512'] } })
      vi.mocked(putDbTask).mockRejectedValueOnce(new Error('QuotaExceededError'))
      await opts.onImageResult?.({ requestIndex: 1, result: { images: ['data:image/png;base64,512x1024'] } })
      return { images: [] }
    })
    await retryTask(source)
    await vi.waitFor(() => expect(useStore.getState().tasks[0].status).toBe('error'))
    const saved = useStore.getState().tasks[0]
    expect(saved.outputImages).toHaveLength(1)
    expect(saved.imageRequests?.map((item) => item.state)).toEqual(['saved', 'unknown'])
    expect(saved.error).toContain('本地任务记录保存失败')
    expect((await getAllTasks())[0].outputImages).toEqual(saved.outputImages)
  })
})
