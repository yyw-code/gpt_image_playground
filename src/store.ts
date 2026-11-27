import type { ReactNode } from 'react'
import { create } from 'zustand'
import { createJSONStorage, persist } from 'zustand/middleware'
import type {
  AgentConversation,
  AgentConversationChange,
  AgentInputDraft,
  AgentMessage,
  AgentRound,
  ApiMode,
  ApiProfile,
  AppSettings,
  BatchProgress,
  PresetConfig,
  AppMode,
  TaskParams,
  InputImage,
  ImageRegenerationDraft,
  ImageRegenerationTarget,
  MaskDraft,
  SketchBoardRequest,
  TaskRecord,
  FavoriteCollection,
  GalleryGroup,
  ResponsesOutputItem,
  StoredImage,
  StoredImageThumbnail,
} from './types'
import { DEFAULT_AGENT_MAX_TOOL_ROUNDS, DEFAULT_PARAMS } from './types'
import { DEFAULT_SETTINGS, getTaskApiConfigScope, getActiveApiProfile, getAgentImageApiProfile, getAgentTextApiProfile, getCustomProviderDefinition, mergeImportedSettings, mergePresetImportedSettings, migrateLegacyGrokTask, normalizeSettings, resolveApiProfileModel, splitModelList, validateApiProfile } from './lib/apiProfiles'
import { enforcePresetConfigPolicy, getPresetConfig, getPresetProfileIds, getPresetProfileSourceId, getPresetProviderIds, isPresetConfigDeletionPrevented, isPresetConfigOnlyEnabled, isPresetConfigParamsLocked, isPresetProfile, isPresetProviderDeletionPrevented } from './lib/presetConfig'
import { IS_SITE_MODE } from './lib/siteMode'
import { isSiteApiProfile, isSiteOfficialImageProfile, usesCodexCli } from './lib/siteProfiles'
import { dismissAllTooltips } from './lib/tooltipDismiss'
import { getTaskPromptText, remapImageMentionsForOrder, replaceImageMentionsForApi, stripImageMentionMarkers } from './lib/promptImageMentions'
import {
  addTaskIfMissing,
  addImageIfMissing,
  addThumbnailIfMissing,
  getAllTasks,
  putTask as dbPutTask,
  deleteTask as dbDeleteTask,
  commitTaskDeletion,
  clearTasks as dbClearTasks,
  getAllAgentConversations,
  readObservedGenerations,
  applyAgentConversationChanges,
  mergeAgentConversationBackups,
  clearAgentConversations as dbClearAgentConversations,
  getImage,
  getStoredImageThumbnail,
  getAllImageIds,
  putImage,
  putImageThumbnail,
  deleteImage,
  clearImages,
  storeImage,
  storeImageWithSize,
} from './lib/db'
import { callImageApi, type CallApiResult } from './lib/api'
import { callAgentConversationTitleApi, callAgentResponsesApi, callBatchImageSingle, parseBatchImageCallArguments, type AgentApiResultImage } from './lib/agentApi'
import { buildAgentApiInput, buildAgentContinuationInput } from './lib/agentInputBuilder'
import { collectAgentRoundOutputImageSlots, extractAgentReferenceIds, getAgentCurrentReferenceId, getAgentGeneratedImageReferenceId, replaceAgentPromptImageReferencesForApi } from './lib/agentImageReferences'
import { showBrowserNotification } from './lib/browserNotification'
import { IMAGE_FETCH_CORS_HINT, ImageRequestOutcomeUnknownError } from './lib/imageApiShared'
import { getImageOutputIssues, getImageParameterMode, getSitePixelSizeError, usesImageAspectRatio } from './lib/imageModels'
import { prepareSiteImageQuota } from './lib/siteImageQuota'
import type { ImageQueueQuota } from './lib/imageRequestQueue'
import { getFalErrorMessage, getFalQueuedImageResult } from './lib/falAiImageApi'
import { getCustomQueuedImageResult } from './lib/openaiCompatibleImageApi'
import { validateMaskMatchesImage } from './lib/canvasImage'
import { orderInputImagesForMask } from './lib/mask'
import { getAgentImageParams, getImageSubmissionError, getChangedParams, normalizeParamsForSettings } from './lib/paramCompatibility'
import { getGrokImageInputError } from './lib/grokImage'
import { runWithConcurrency, splitBatchPrompts } from './lib/batchPrompts'
import { addTaskReferencedImageIds, createImageReferenceCheck } from './lib/storedImageReferences'
import { getTaskOutputSlots, isTaskOutputResultUnknown, mergeRetriedTaskOutputs } from './lib/taskOutputRetry'
import { buildImageRegenerationJob } from './lib/imageRegeneration'
import { createTransparentOutputMeta, getTransparentRequestParams, removeKeyedBackgroundFromDataUrl } from './lib/transparentImage'
import { blobToDataUrl, fileToDataUrl } from './lib/dataUrl'
import { cacheImage, cacheThumbnail, clearImageCaches, deleteCachedImage, deleteImageCacheEntry, ensureImageCached, scheduleMissingThumbnailBackfill } from './lib/imageCache'
import { migrateImagesToBlob } from './lib/imageBlob'
import { hasActiveDataOperations, isCustomRecoverableTask, isFalRecoverableTask } from './lib/dataOperations'
import { formatExportFileTime } from './lib/exportFileName'
import { buildExportZip, createExportBlob, getExportZipPlan, MAX_EXPORT_ZIP_BYTES, readExportZip, readExportZipFileAsDataUrl, readExportZipManifest } from './lib/exportZip'
import { getExportImageSizes, readExportImages } from './lib/exportImages'
import { deleteAgentRoundFromConversation, getActiveAgentRounds, getAgentRoundPath, hasSavedAgentRoundImages, normalizeAgentConversations, remapAgentRoundMentionsForPathChange, uniqueIds } from './lib/agentConversationState'
import { canonicalizeBatchFunctionCallArguments, countResponseToolCalls, createReadyAgentRecoveredToolState, getAgentFunctionOutputCallIds, getAgentRecoveredFailureError, getAgentRecoveredToolCallCount, getPersistableAgentConversations, getPersistableRawResponsePayload, mergeResponseOutputItems, scrubResponseOutputForDeletedAgentTasks, scrubTaskRawResponsePayloadForDeletedTasks } from './lib/agentResponseState'
import { cleanStaleAgentInputDrafts, clearInputDraftState, isEmptyAgentInputDraft, normalizeAgentInputDrafts, remapAgentInputDraftMentionsForPathChange, restoreAgentInputDraftState, restoreGalleryInputDraftState, saveActiveAgentInputDrafts, saveGalleryInputDraft, syncActiveInputDraft, updateInputDraftImages } from './lib/inputDraftState'
import { ALL_FAVORITES_COLLECTION_ID, DEFAULT_FAVORITE_COLLECTION_ID, createDefaultFavoriteCollection, deleteFavoriteCollectionState, ensureDefaultFavoriteCollection, getTaskFavoriteCollectionIds, mergeFavoriteCollections, normalizeFavoriteCollectionIds, normalizeFavoriteCollectionName, normalizeFavoriteCollections, normalizeFavoritePatch, normalizeLoadedFavoriteState, resolveDefaultFavoriteCollectionId, sameFavoriteCollectionIds } from './lib/favoriteState'
import { mergeAgentConversationChange } from './lib/agentConversationChanges'
import { createPersistedState, migratePersistedState, normalizePersistedState } from './lib/persistedState'
import { addImageSizeParam, createTaskDonePatch, createTaskErrorPatch, deriveAgentImageActualParams, deriveGalleryActualParams, firstActualParams, mapActualParamsByImage, mapRevisedPromptsByImage, markInterruptedOpenAIRunningTasks } from './lib/taskState'
import { getRequestedImageAspectRatio, stripInjectedCodexCliSizePrompt, stripInjectedImageAspectRatioPrompt } from './lib/size'
import { apiFetch, FetchConnectError, isTauri } from './lib/platform'
import { pickSaveDir, saveFile, saveFileToDir, type SaveOptions } from './lib/saveFile'
import { endDataProgress, setDataProgressCancelable, startDataProgress, updateDataProgress } from './lib/dataProgress'
import { throwIfAborted } from './lib/serverSentEvents'
import { flushTauriStorage, tauriStorage } from './lib/tauriStorage'
import { getObservedGenerationIds, replaceGenerationSnapshots } from './lib/observedGenerations'
import { getGalleryTaskOwner, getLiveGalleryTaskIds, getLiveGenerationOwners, isCurrentGenerationOwner } from './lib/galleryTaskOwner'
import { mergeGalleryGroups, moveGalleryGroupTasks, UNGROUPED_GALLERY_ID } from './lib/galleryGroups'

const FAL_RECOVERY_POLL_MS = 10_000
const CUSTOM_RECOVERY_POLL_MS = 10_000
const SUPPORT_PROMPT_IMAGE_THRESHOLD = 50
const falRecoveryTimers = new Map<string, ReturnType<typeof setTimeout>>()
const customRecoveryTimers = new Map<string, ReturnType<typeof setTimeout>>()
const openAIWatchdogTimers = new Map<string, ReturnType<typeof setTimeout>>()
const taskExecutions = new Map<string, symbol>()
const taskQueueControllers = new Map<string, AbortController>()
const agentRoundControllers = new Map<string, AbortController>()
// 轮次需在原图与遮罩就绪后登记，准备期间按会话阻止重复发送或重试。
const preparingAgentConversations = new Set<string>()
const agentRecoveryContinuations = new Set<string>()
const deletedActiveAgentTasks = new Map<string, { task: TaskRecord; controller: AbortController }>()
let agentConversationPersistenceReady = false
let agentConversationMigrationPending = false
const AGENT_STOPPED_MESSAGE = '已停止生成。'
const AGENT_RECOVERY_PAUSE_ERROR = 'AgentRecoveryPauseError'
const AGENT_CONVERSATION_TITLE_MAX_LENGTH = 28
const ERROR_TOAST_MAX_LENGTH = 80
type ToastType = 'info' | 'success' | 'error'
type AgentDeletionResult = 'deleted' | 'deleted-with-warning' | 'running' | 'not-found'

export function getErrorToastMessage(message: string): string {
  const text = message.trim()
  if (!text) return '操作失败'

  const firstLine = text.split(/\r?\n/)[0]?.trim() ?? ''
  const separatorIndex = firstLine.search(/[：:]/)
  if (separatorIndex > 0) {
    const title = firstLine.slice(0, separatorIndex).trim()
    if (isErrorToastTitle(title)) return title
  }

  if (firstLine.length > ERROR_TOAST_MAX_LENGTH) return '操作失败，请查看详情'
  return firstLine || '操作失败'
}

function getToastMessage(message: string, type: ToastType): string {
  return type === 'error' ? getErrorToastMessage(message) : message
}

function isErrorToastTitle(title: string): boolean {
  return /(?:失败|错误|异常|报错|无法|不能|超时|中断|断开|请先|请输入|已达上限|不存在|已丢失)$/.test(title)
}

export type SettingsTab = 'general' | 'agent' | 'api' | 'data' | 'about'

const TIMEOUT_STREAMING_HINT = '也可尝试打开「流式传输」，并提高「请求中间步骤图像数」来维持连接。'
const TIMEOUT_PARTIAL_IMAGES_ZERO_HINT = '官方流式接口不发送心跳，当前「请求中间步骤图像数」为 0，连接可能因无数据传输而断开。建议提高到 2 或 3。'
const TIMEOUT_PARTIAL_IMAGES_LOW_HINT = '也可尝试提高「请求中间步骤图像数」来维持连接，避免长时间无数据传输导致断开。'

type TimeoutStreamingHintProfile = Pick<ApiProfile, 'provider' | 'streamImages' | 'streamPartialImages'>

function getTimeoutStreamingHint(profile?: TimeoutStreamingHintProfile | null) {
  if (profile?.provider !== 'openai') return ''
  const partialImages = profile.streamPartialImages ?? DEFAULT_SETTINGS.streamPartialImages ?? 0
  if (profile.streamImages !== true) return TIMEOUT_STREAMING_HINT
  if (partialImages === 0) return TIMEOUT_PARTIAL_IMAGES_ZERO_HINT
  return partialImages < 3 ? TIMEOUT_PARTIAL_IMAGES_LOW_HINT : ''
}

function createOpenAITimeoutError(timeoutSeconds: number, profile?: TimeoutStreamingHintProfile | null) {
  return `请求超时：超过 ${timeoutSeconds} 秒仍未完成，请稍后重试或提高超时时间。${getTimeoutStreamingHint(profile)}`
}

function orderImagesWithMaskFirst(images: InputImage[], maskTargetImageId: string | null | undefined) {
  if (!maskTargetImageId) return images
  const maskIdx = images.findIndex((img) => img.id === maskTargetImageId)
  if (maskIdx <= 0) return images
  const next = [...images]
  const [maskImage] = next.splice(maskIdx, 1)
  next.unshift(maskImage)
  return next
}

export function isAgentTask(task: TaskRecord) {
  return task.sourceMode === 'agent' || Boolean(task.agentConversationId || task.agentRoundId)
}

// 失败通知用独立 tag，避免与成功通知互相覆盖
function showTaskCompletionNotification(title: string, body: string, tag = 'task-completion') {
  const settings = normalizeSettings(useStore.getState().settings)
  if (!settings.taskCompletionNotification) return
  showBrowserNotification(title, { body, tag })
}

function showTaskFailureNotification(task: TaskRecord) {
  // Agent 任务由所在回合统一通知，批量任务在整批结束时汇总失败数量
  if (isAgentTask(task) || batchTaskIds.has(task.id)) return
  showTaskCompletionNotification('图像生成失败', '请回到应用查看详情。', 'task-failure')
}

export function countSuccessfulOutputImages(tasks: TaskRecord[]) {
  return tasks.reduce((count, task) => count + (task.status === 'done' && !isAgentTask(task) ? task.outputImages.length : 0), 0)
}

function skipSupportPromptForImportedData(tasks: TaskRecord[]) {
  const count = countSuccessfulOutputImages(tasks)
  useStore.setState((state) => {
    if (state.supportPromptDismissed) return {}
    if (count <= SUPPORT_PROMPT_IMAGE_THRESHOLD) {
      return { supportPromptSkippedForImportedData: false }
    }
    if (state.supportPromptOpen) return {}
    return { supportPromptSkippedForImportedData: true }
  })
}

function showSupportPromptForExistingLocalData(tasks: TaskRecord[]) {
  const count = countSuccessfulOutputImages(tasks)
  useStore.setState((state) => {
    if (state.supportPromptDismissed || state.supportPromptOpen) return {}
    if (count <= SUPPORT_PROMPT_IMAGE_THRESHOLD) {
      return { supportPromptSkippedForImportedData: false }
    }
    if (state.supportPromptSkippedForImportedData) return {}
    return { supportPromptOpen: true }
  })
}

function maybeOpenSupportPrompt(previousTasks: TaskRecord[], nextTasks: TaskRecord[], taskId: string) {
  const state = useStore.getState()
  if (state.supportPromptDismissed || state.supportPromptOpen || state.supportPromptSkippedForImportedData) return

  const previousTask = previousTasks.find((task) => task.id === taskId)
  const nextTask = nextTasks.find((task) => task.id === taskId)
  if (!nextTask || previousTask?.status === 'done' || nextTask.status !== 'done' || nextTask.outputImages.length === 0) return

  const previousCount = countSuccessfulOutputImages(previousTasks)
  const nextCount = countSuccessfulOutputImages(nextTasks)
  if (previousCount <= SUPPORT_PROMPT_IMAGE_THRESHOLD && nextCount > SUPPORT_PROMPT_IMAGE_THRESHOLD) {
    useStore.setState({ supportPromptOpen: true })
  }
}

function createAgentConversation(now = Date.now()): AgentConversation {
  return {
    id: genId(),
    title: '新对话',
    activeRoundId: null,
    createdAt: now,
    updatedAt: now,
    rounds: [],
    messages: [],
  }
}

function createAgentConversationTitle(prompt: string, fallbackTitle: string) {
  const title = prompt.replace(/\s+/g, ' ').trim()
  if (!title) return fallbackTitle
  const chars = Array.from(title)
  if (chars.length <= AGENT_CONVERSATION_TITLE_MAX_LENGTH) return title
  return `${chars.slice(0, AGENT_CONVERSATION_TITLE_MAX_LENGTH - 3).join('')}...`
}

function isEmptyAgentConversation(conversation: AgentConversation) {
  return conversation.rounds.length === 0 && conversation.messages.length === 0 && !conversation.activeRoundId
}

function getLatestAgentConversation(conversations: AgentConversation[]) {
  return conversations.reduce<AgentConversation | null>((latest, conversation) => {
    if (!latest) return conversation
    if (conversation.updatedAt !== latest.updatedAt) return conversation.updatedAt > latest.updatedAt ? conversation : latest
    return conversation.createdAt > latest.createdAt ? conversation : latest
  }, null)
}

export function getPersistedState(state: AppState) {
  return createPersistedState(state, agentConversationMigrationPending && !agentConversationPersistenceReady)
}

/** 按对象身份找出当前操作实际修改的会话，保留修改前后的快照供数据库事务合并。 */
function getAgentConversationChanges(previous: AgentConversation[], next: AgentConversation[]): AgentConversationChange[] {
  if (next === previous) return []
  const remaining = new Map(previous.map((conversation) => [conversation.id, conversation]))
  const changes: AgentConversationChange[] = []
  for (const conversation of next) {
    const before = remaining.get(conversation.id)
    remaining.delete(conversation.id)
    if (before !== conversation) changes.push({ previous: before, next: conversation })
  }
  for (const before of remaining.values()) changes.push({ previous: before })
  return changes
}

/** 写盘前剥离响应中的图片字节，原图由图片仓持久化。 */
function getPersistableConversationChanges(changes: AgentConversationChange[]): AgentConversationChange[] {
  return changes.map(({ previous, next }) => ({
    previous: previous && getPersistableAgentConversations([previous])[0],
    next: next && getPersistableAgentConversations([next])[0],
  }))
}

/** 读取或导入期间仍可编辑会话；将本页期间的改动叠加到数据库返回的最新记录。 */
function restoreAgentConversationChanges(stored: AgentConversation[], previous: AgentConversation[], current: AgentConversation[]) {
  if (previous === current) return stored
  const rows = new Map(stored.map((conversation) => [conversation.id, conversation]))
  for (const change of getAgentConversationChanges(previous, current)) {
    const id = (change.next ?? change.previous)!.id
    const merged = mergeAgentConversationChange(rows.get(id), change)
    if (merged) rows.set(id, merged)
    else rows.delete(id)
  }
  return Array.from(rows.values())
}

/** 合并历史设置与分组，重载时重置弹窗和当前筛选，不替换数据库中的任务。 */
function mergePersistedState(persistedState: unknown, currentState: AppState): AppState {
  const plan = normalizePersistedState(persistedState, currentState)
  if (!plan) return currentState
  if (plan.shouldMigrateAgentConversations) agentConversationMigrationPending = true
  return {
    ...currentState,
    ...plan.state,
    activeFavoriteCollectionId: null,
    favoritePickerTaskIds: null,
    activeGalleryGroupId: null,
    galleryGroupDialog: null,
  }
}

// ===== Store 类型 =====

interface AppState {
  // 模式
  appMode: AppMode
  setAppMode: (mode: AppMode) => void

  // 设置
  settings: AppSettings
  previousPresetConfig: PresetConfig | null
  setSettings: (s: Partial<AppSettings>) => void
  setPresetImportedSettings: (
    importedSettings: Partial<AppSettings> | unknown,
    transform?: (settings: AppSettings) => Partial<AppSettings>,
  ) => Promise<void>
  dismissedPresetProfileIds: string[]
  dismissPresetProfile: (id: string) => void
  restorePresetProfile: (id: string) => void
  dismissedPresetProviderIds: string[]
  dismissPresetProvider: (id: string) => void
  restorePresetProvider: (id: string) => void
  dismissedCodexCliPrompts: string[]
  dismissCodexCliPrompt: (key: string) => void

  // 输入
  prompt: string
  setPrompt: (p: string) => void
  /**
   * 输入框最后一次的选区（可见文本偏移），供画板等外部入口插入胶囊并覆盖选中内容；未聚焦过时为 null。
   * 同时记下当时的提示词，提示词被其他途径替换后选区即失效，使用前需比对。
   */
  promptSelection: { start: number; end: number; prompt: string } | null
  setPromptSelection: (selection: { start: number; end: number }) => void
  inputImages: InputImage[]
  addInputImage: (img: InputImage) => void
  replaceInputImage: (idx: number, img: InputImage) => void
  removeInputImage: (idx: number) => void
  clearInputImages: () => void
  setInputImages: (imgs: InputImage[], options?: { equivalentImageIds?: Record<string, string> }) => void
  moveInputImage: (fromIdx: number, toIdx: number) => void
  maskDraft: MaskDraft | null
  setMaskDraft: (draft: MaskDraft | null) => void
  clearMaskDraft: () => void
  maskEditorImageId: string | null
  setMaskEditorImageId: (id: string | null) => void
  galleryInputDraft: AgentInputDraft | null

  // 参数
  params: TaskParams
  galleryParams: TaskParams
  agentParams: TaskParams
  setParams: (p: Partial<TaskParams>) => void
  reusedTaskApiProfileId: string | null
  reusedTaskApiProfileScope: AppMode
  reusedTaskApiProfileName: string | null
  reusedTaskApiProfileMissing: boolean
  /** 临时复用其他配置时使用的模型，只在本次复用中生效，不写入该配置 */
  reusedTaskApiModel: string | null
  setReusedTaskApiProfile: (profileId: string | null, missing?: boolean, profileName?: string | null, model?: string | null, scope?: AppMode) => void
  setReusedTaskApiModel: (model: string) => void
  /** 正在进行的批量提交进度，仅保存在内存中 */
  batchProgress: BatchProgress | null
  setBatchProgress: (progress: BatchProgress | null) => void

  // Agent
  agentConversations: AgentConversation[]
  agentConversationsLoaded: boolean
  activeAgentConversationId: string | null
  agentInputDrafts: Record<string, AgentInputDraft>
  agentSidebarCollapsed: boolean
  agentAssetTab: 'references' | 'outputs'
  agentAssetPanelCollapsed: boolean
  agentMobileHeaderVisible: boolean
  agentEditingRoundId: string | null
  agentEditingConversationId: string | null
  agentGeneratingTitleIds: Record<string, true>
  createAgentConversation: () => string
  setActiveAgentConversationId: (id: string | null) => void
  setActiveAgentRoundId: (conversationId: string, roundId: string | null) => void
  renameAgentConversation: (id: string, title: string) => void
  deleteAgentConversation: (id: string) => void
  deleteAgentRound: (conversationId: string, roundId: string) => Promise<AgentDeletionResult>
  deleteAgentAssistantMessage: (conversationId: string, messageId: string) => Promise<AgentDeletionResult>
  setAgentSidebarCollapsed: (collapsed: boolean) => void
  setAgentAssetTab: (tab: 'references' | 'outputs') => void
  setAgentAssetPanelCollapsed: (collapsed: boolean) => void
  setAgentMobileHeaderVisible: (visible: boolean) => void
  setAgentEditingRoundId: (id: string | null) => void
  setAgentEditingConversationId: (id: string | null) => void

  // 任务列表
  tasks: TaskRecord[]
  galleryGroups: GalleryGroup[]
  activeGalleryGroupId: string | null
  setActiveGalleryGroupId: (id: string | null) => void
  galleryGroupDialog: { mode: 'manage' } | { mode: 'move'; taskIds: string[] } | null
  setGalleryGroupDialog: (dialog: AppState['galleryGroupDialog']) => void
  setTasks: (t: TaskRecord[]) => void
  favoriteCollections: FavoriteCollection[]
  setFavoriteCollections: (collections: FavoriteCollection[]) => void
  defaultFavoriteCollectionId: string | null
  setDefaultFavoriteCollectionId: (id: string | null) => void
  activeFavoriteCollectionId: string | null
  isManageCollectionsModalOpen: boolean
  setActiveFavoriteCollectionId: (id: string | null) => void
  openManageCollectionsModal: () => void
  closeManageCollectionsModal: () => void
  favoritePickerTaskIds: string[] | null
  openFavoritePicker: (taskIds: string[]) => void
  closeFavoritePicker: () => void
  streamPreviews: Record<string, string>
  streamPreviewSlots: Record<string, Record<string, string>>
  setTaskStreamPreview: (taskId: string, image?: string, requestIndex?: number) => void

  // 搜索和筛选
  searchQuery: string
  setSearchQuery: (q: string) => void
  filterStatus: 'all' | 'running' | 'done' | 'error'
  setFilterStatus: (status: AppState['filterStatus']) => void
  filterFavorite: boolean
  setFilterFavorite: (f: boolean) => void

  // 多选
  selectedTaskIds: string[]
  setSelectedTaskIds: (ids: string[] | ((prev: string[]) => string[])) => void
  toggleTaskSelection: (id: string, force?: boolean) => void
  clearSelection: () => void
  selectedFavoriteCollectionIds: string[]
  setSelectedFavoriteCollectionIds: (ids: string[] | ((prev: string[]) => string[])) => void
  toggleFavoriteCollectionSelection: (id: string, force?: boolean) => void
  clearFavoriteCollectionSelection: () => void

  // UI
  detailTaskId: string | null
  setDetailTaskId: (id: string | null) => void
  lightboxImageId: string | null
  lightboxImageList: string[]
  /** 输出图预览保留任务及请求位置，避免重复图片哈希指向其他来源。 */
  lightboxImageTarget: ImageRegenerationTarget | null
  /** 预览参考图时对应的提示词，按图片在列表中的位置取其评论；为空时不显示评论 */
  lightboxCommentPrompt: string | null
  setLightboxImageId: (id: string | null, list?: string[], commentPrompt?: string | null, target?: ImageRegenerationTarget | null) => void
  /** 画板；baseImageSrc 为画布底图，replaceImageId 为完成后要替换的参考图 */
  sketchBoard: SketchBoardRequest | null
  setSketchBoard: (board: SketchBoardRequest | null) => void
  /** 独立重生成面板草稿，不持久化，不与底部输入或 Agent 联动。 */
  imageRegeneration: ImageRegenerationDraft | null
  setImageRegeneration: (draft: ImageRegenerationDraft | null) => void
  showSettings: boolean
  settingsTabRequest: SettingsTab | null
  setShowSettings: (v: boolean, tab?: SettingsTab) => void
  supportPromptOpen: boolean
  supportPromptDismissed: boolean
  supportPromptSkippedForImportedData: boolean
  setSupportPromptOpen: (v: boolean) => void
  dismissSupportPrompt: () => void

  // Toast
  toast: { message: string; type: ToastType } | null
  showToast: (message: string, type?: ToastType) => void

  // Confirm dialog
  confirmDialog: {
    title: string
    message: string
    /** 显示在 message 下方的自定义内容，过长时可滚动 */
    content?: ReactNode
    checkbox?: {
      label: string
      defaultChecked?: boolean
      disabled?: boolean
      tone?: 'primary' | 'danger'
    }
    confirmText?: string
    cancelText?: string
    showCancel?: boolean
    buttons?: Array<{
      label: string
      tone?: 'primary' | 'secondary' | 'danger' | 'warning'
      action: (checkboxChecked?: boolean) => void
    }>
    icon?: 'info' | 'copy'
    minConfirmDelayMs?: number
    messageAlign?: 'left' | 'center'
    tone?: 'danger' | 'warning'
    awaitAction?: boolean
    /** awaitAction 执行期间确认按钮显示的文字 */
    busyText?: string
    action?: (checkboxChecked?: boolean) => void | boolean | Promise<void | boolean>
    cancelAction?: (checkboxChecked?: boolean) => void
  } | null
  setConfirmDialog: (d: AppState['confirmDialog']) => void
}

/** 替换参考图后复核所有本地引用，清理失败时继续保留编辑结果。 */
export async function deleteImageIfUnreferenced(imageId: string) {
  try {
    await deleteStoredImageIfUnreferenced(imageId, createImageReferenceCheck(useStore.getState))
  } catch {
    // 清理是内存/存储优化，失败不影响替换结果。
  }
}

/** 删除无引用原图和缩略图；复查异步窗口内新增的引用，必要时恢复两条记录。 */
async function deleteStoredImageIfUnreferenced(imageId: string, isReferenced: (id: string) => boolean) {
  if (isReferenced(imageId)) return
  const [image, thumbnail] = await Promise.all([getImage(imageId), getStoredImageThumbnail(imageId)])
  if (isReferenced(imageId)) return

  await deleteImage(imageId)
  if (!isReferenced(imageId)) {
    deleteImageCacheEntry(imageId)
    return
  }

  if (image) {
    await putImage(image)
    cacheImage(image.id, image.dataUrl)
  }
  if (thumbnail) {
    await putImageThumbnail(thumbnail)
    cacheThumbnail(thumbnail.id, {
      src: thumbnail.thumbnailDataUrl,
      width: thumbnail.width,
      height: thumbnail.height,
      thumbnailVersion: thumbnail.thumbnailVersion,
    })
  }
}

export const useStore = create<AppState>()(
  persist(
    (set, get) => ({
      // Mode
      appMode: 'gallery',
      /** 切换工作区并保存当前草稿和参数；配置校验始终使用目标工作区。 */
      setAppMode: (appMode) => {
        if (get().appMode === appMode) return
        if (appMode === 'gallery') {
          const state = get()
          const agentInputDrafts = saveActiveAgentInputDrafts(state)
          const galleryInputDraft = saveGalleryInputDraft(state)
          set((state) => ({
            appMode,
            agentParams: state.params,
            params: state.galleryParams,
            agentInputDrafts,
            galleryInputDraft,
            agentMobileHeaderVisible: true,
            selectedTaskIds: [],
            selectedFavoriteCollectionIds: [],
            agentEditingRoundId: null,
            ...(state.appMode === 'agent' ? restoreGalleryInputDraftState(galleryInputDraft) : {}),
          }))
          return
        }

        const state = get()
        const settings = normalizeSettings(state.settings)
        const agentValidationError = getAgentProfileValidationError(settings)

        if (!agentValidationError) {
          const galleryInputDraft = saveGalleryInputDraft(state)
          set((state) => ({
            appMode: 'agent',
            galleryParams: state.params,
            params: state.agentParams,
            galleryInputDraft,
            agentMobileHeaderVisible: false,
            agentSidebarCollapsed: true,
            agentAssetPanelCollapsed: true,
            selectedTaskIds: [],
            selectedFavoriteCollectionIds: [],
            ...restoreAgentInputDraftState(state.agentInputDrafts, state.activeAgentConversationId),
          }))
          return
        }

        state.setConfirmDialog({
          title: 'Agent 配置不完整',
          message: `${agentValidationError.message}\n\n请前往 Agent 配置页，选择或新建 Agent 专用配置。`,
          confirmText: '去设置',
          cancelText: '取消',
          action: () => useStore.getState().setShowSettings(true, 'agent'),
        })
      },

      // Settings
      settings: { ...DEFAULT_SETTINGS },
      previousPresetConfig: null,
      dismissedPresetProfileIds: [],
      /** 记录预置删除；本站冲突别名使用原部署 ID 保存，刷新后也不会重新插入。 */
      dismissPresetProfile: (id) => set((state) => ({
        dismissedPresetProfileIds: state.dismissedPresetProfileIds.includes(getPresetProfileSourceId(id))
          ? state.dismissedPresetProfileIds
          : [...state.dismissedPresetProfileIds, getPresetProfileSourceId(id)],
      })),
      restorePresetProfile: (id) => set((state) => ({
        dismissedPresetProfileIds: state.dismissedPresetProfileIds.filter((item) => item !== id),
      })),
      dismissedPresetProviderIds: [],
      dismissPresetProvider: (id) => set((state) => ({
        dismissedPresetProviderIds: state.dismissedPresetProviderIds.includes(id)
          ? state.dismissedPresetProviderIds
          : [...state.dismissedPresetProviderIds, id],
      })),
      restorePresetProvider: (id) => set((state) => ({
        dismissedPresetProviderIds: state.dismissedPresetProviderIds.filter((item) => item !== id),
      })),
      setSettings: (s) => set((st) => {
        const previous = normalizeSettings(st.settings)
        const incoming = s as Partial<AppSettings>
        const hasLegacyOverrides =
          incoming.baseUrl !== undefined ||
          incoming.apiKey !== undefined ||
          incoming.model !== undefined ||
          incoming.timeout !== undefined ||
          incoming.apiMode !== undefined ||
          incoming.codexCli !== undefined ||
          incoming.apiProxy !== undefined ||
          incoming.streamImages !== undefined ||
          incoming.streamPartialImages !== undefined
        const merged = normalizeSettings({ ...previous, ...incoming })
        if (hasLegacyOverrides && incoming.profiles === undefined) {
          merged.profiles = merged.profiles.map((profile) =>
            profile.id === merged.activeProfileId
              ? {
                  ...profile,
                  baseUrl: incoming.baseUrl ?? profile.baseUrl,
                  apiKey: incoming.apiKey ?? profile.apiKey,
                  model: incoming.model ?? profile.model,
                  timeout: incoming.timeout ?? profile.timeout,
                  apiMode: incoming.apiMode === 'images' || incoming.apiMode === 'responses' ? incoming.apiMode : profile.apiMode,
                  codexCli: incoming.codexCli ?? profile.codexCli,
                  apiProxy: incoming.apiProxy ?? profile.apiProxy,
                  streamImages: incoming.streamImages ?? profile.streamImages,
                  streamPartialImages: incoming.streamPartialImages ?? profile.streamPartialImages,
                }
              : profile,
          )
        }
        const effectiveDismissedPresetProviderIds = st.dismissedPresetProviderIds.filter((id) =>
          !isPresetProviderDeletionPrevented(id, previous.profiles),
        )
        const settings = normalizeSettings(enforcePresetConfigPolicy(merged, {
          dismissedPresetProviderIds: effectiveDismissedPresetProviderIds,
        }))
        const shouldClearReusedProfile = st.reusedTaskApiProfileScope === 'gallery' && st.reusedTaskApiProfileId && settings.activeProfileId === st.reusedTaskApiProfileId
        return {
          settings,
          ...(shouldClearReusedProfile
            ? { reusedTaskApiProfileId: null, reusedTaskApiProfileName: null, reusedTaskApiProfileMissing: false, reusedTaskApiModel: null }
            : {}),
        }
      }),
      /** 合并部署预置；本站保留旧连接原数据，通过站点策略另建配置，避免迁移旧密钥。 */
      setPresetImportedSettings: async (importedSettings, transform) => {
        set((state) => {
          const presetIds = getPresetProfileIds()
          const presetProviderIds = getPresetProviderIds()
          const dismissedPresetProfileIds = state.dismissedPresetProfileIds.filter((id) => presetIds.has(id))
          const deletionPrevented = isPresetConfigDeletionPrevented()
          const remainingPresetProfiles = (getPresetConfig()?.profiles ?? state.settings.profiles)
            .filter((profile) => !dismissedPresetProfileIds.includes(profile.id))
          const dismissedPresetProviderIds = state.dismissedPresetProviderIds
            .filter((id) => presetProviderIds.has(id))
          const effectiveDismissedPresetProviderIds = dismissedPresetProviderIds
            .filter((id) => !isPresetProviderDeletionPrevented(id, remainingPresetProfiles))
          const merged = mergePresetImportedSettings(state.settings, importedSettings, {
            lockPresetParams: isPresetConfigParamsLocked(),
            dismissedPresetProfileIds: deletionPrevented ? [] : dismissedPresetProfileIds,
            dismissedPresetProviderIds: effectiveDismissedPresetProviderIds,
            previousPresetConfig: state.previousPresetConfig,
            usedPresetProfileIds: state.tasks.flatMap((task) => task.apiProfileId ? [task.apiProfileId] : []),
          })
          const settings = normalizeSettings(enforcePresetConfigPolicy(
            normalizeSettings(transform?.(merged.settings) ?? merged.settings),
            { dismissedPresetProviderIds: effectiveDismissedPresetProviderIds, dismissedPresetProfileIds, restoreSitePresets: true },
          ))
          const shouldClearReusedProfile = state.reusedTaskApiProfileScope === 'gallery' && state.reusedTaskApiProfileId && settings.activeProfileId === state.reusedTaskApiProfileId
          return {
            settings,
            previousPresetConfig: getPresetConfig() ? merged.presetConfig : null,
            dismissedPresetProfileIds,
            dismissedPresetProviderIds,
            reusedTaskApiProfileId: shouldClearReusedProfile ? null : state.reusedTaskApiProfileId,
            ...(shouldClearReusedProfile
              ? { reusedTaskApiProfileName: null, reusedTaskApiProfileMissing: false, reusedTaskApiModel: null }
              : {}),
          }
        })
      },
      dismissedCodexCliPrompts: [],
      dismissCodexCliPrompt: (key) => set((st) => ({
        dismissedCodexCliPrompts: st.dismissedCodexCliPrompts.includes(key)
          ? st.dismissedCodexCliPrompts
          : [...st.dismissedCodexCliPrompts, key],
      })),

      // Input
      prompt: '',
      setPrompt: (prompt) => set((s) => syncActiveInputDraft(s, { prompt })),
      promptSelection: null,
      setPromptSelection: (selection) => set((s) => ({ promptSelection: { ...selection, prompt: s.prompt } })),
      inputImages: [],
      addInputImage: (img) =>
        set((s) => {
          if (s.inputImages.find((i) => i.id === img.id)) return s
          return syncActiveInputDraft(s, { inputImages: [...s.inputImages, img] })
        }),
      replaceInputImage: (idx, img) => {
        let removedImageId: string | null = null
        set((s) => {
          if (idx < 0 || idx >= s.inputImages.length) return s
          const previous = s.inputImages[idx]
          if (!previous || previous.id === img.id) return s
          if (s.inputImages.some((item, itemIdx) => itemIdx !== idx && item.id === img.id)) return s
          removedImageId = previous.id
          const inputImages = s.inputImages.map((item, itemIdx) => itemIdx === idx ? img : item)
          return syncActiveInputDraft(s, updateInputDraftImages(s, inputImages, {
            equivalentImageIds: { [previous.id]: img.id },
            clearMissingMask: previous.id === s.maskDraft?.targetImageId,
          }))
        })
        if (removedImageId) void deleteImageIfUnreferenced(removedImageId)
      },
      removeInputImage: (idx) =>
        set((s) => {
          const removed = s.inputImages[idx]
          const inputImages = s.inputImages.filter((_, i) => i !== idx)
          return syncActiveInputDraft(s, updateInputDraftImages(s, inputImages, {
            clearMissingMask: removed?.id === s.maskDraft?.targetImageId,
          }))
        }),
      clearInputImages: () =>
        set((s) => {
          for (const img of s.inputImages) deleteCachedImage(img.id)
          return syncActiveInputDraft(s, {
            ...updateInputDraftImages(s, []),
            maskDraft: null,
            maskEditorImageId: null,
          })
        }),
      setInputImages: (imgs, options) =>
        set((s) => {
          const inputImages = orderImagesWithMaskFirst(imgs, s.maskDraft?.targetImageId)
          return syncActiveInputDraft(s, updateInputDraftImages(s, inputImages, {
            equivalentImageIds: options?.equivalentImageIds,
          }))
        }),
      moveInputImage: (fromIdx, toIdx) =>
        set((s) => {
          const images = [...s.inputImages]
          if (fromIdx < 0 || fromIdx >= images.length) return s
          const maskTargetImageId = s.maskDraft?.targetImageId
          if (maskTargetImageId && images[fromIdx]?.id === maskTargetImageId) return s
          const minTargetIdx = maskTargetImageId && images.some((img) => img.id === maskTargetImageId) ? 1 : 0
          const targetIdx = Math.max(minTargetIdx, Math.min(images.length, toIdx))
          const insertIdx = fromIdx < targetIdx ? targetIdx - 1 : targetIdx
          if (insertIdx === fromIdx) return s
          const [moved] = images.splice(fromIdx, 1)
          images.splice(insertIdx, 0, moved)
          return syncActiveInputDraft(s, updateInputDraftImages(s, images, { clearMissingMask: false }))
        }),
      maskDraft: null,
      setMaskDraft: (maskDraft) =>
        set((s) => {
          const inputImages = orderImagesWithMaskFirst(s.inputImages, maskDraft?.targetImageId)
          return syncActiveInputDraft(s, {
            maskDraft,
            inputImages,
            prompt: remapImageMentionsForOrder(s.prompt, s.inputImages, inputImages),
          })
        }),
      clearMaskDraft: () => set((s) => syncActiveInputDraft(s, { maskDraft: null })),
      maskEditorImageId: null,
      setMaskEditorImageId: (maskEditorImageId) => {
        if (maskEditorImageId) dismissAllTooltips()
        set((s) => syncActiveInputDraft(s, { maskEditorImageId }))
      },
      galleryInputDraft: null,

      // Params
      params: { ...DEFAULT_PARAMS },
      galleryParams: { ...DEFAULT_PARAMS },
      agentParams: { ...DEFAULT_PARAMS },
      /** 更新当前工作区的图片参数，不修改另一个工作区记住的参数。 */
      setParams: (p) => set((s) => {
        const params = { ...s.params, ...p }
        return { params, [s.appMode === 'agent' ? 'agentParams' : 'galleryParams']: params }
      }),
      reusedTaskApiProfileId: null,
      reusedTaskApiProfileScope: 'gallery',
      reusedTaskApiProfileName: null,
      reusedTaskApiProfileMissing: false,
      reusedTaskApiModel: null,
      /** 临时复用历史配置时同时记录所属工作区，隔离同名 ID 和模型选择。 */
      setReusedTaskApiProfile: (profileId, missing = false, profileName = null, model = null, scope = 'gallery') => set({
        reusedTaskApiProfileId: profileId,
        reusedTaskApiProfileScope: scope,
        reusedTaskApiProfileName: profileName,
        reusedTaskApiProfileMissing: missing,
        reusedTaskApiModel: profileId ? model : null,
      }),
      setReusedTaskApiModel: (reusedTaskApiModel) => set({ reusedTaskApiModel }),
      batchProgress: null,
      setBatchProgress: (batchProgress) => set({ batchProgress }),

      // Agent
      agentConversations: [],
      agentConversationsLoaded: false,
      activeAgentConversationId: null,
      agentInputDrafts: {},
      agentSidebarCollapsed: true,
      agentAssetTab: 'outputs',
      agentAssetPanelCollapsed: false,
      agentMobileHeaderVisible: false,
      agentEditingRoundId: null,
      agentEditingConversationId: null,
      agentGeneratingTitleIds: {},
      createAgentConversation: () => {
        const now = Date.now()
        const latestConversation = getLatestAgentConversation(get().agentConversations)
        if (latestConversation && isEmptyAgentConversation(latestConversation)) {
          set((state) => {
            const agentInputDrafts = saveActiveAgentInputDrafts(state)
            return {
              agentConversations: state.agentConversations.map((conversation) =>
                conversation.id === latestConversation.id
                  ? { ...conversation, createdAt: now, updatedAt: now }
                  : conversation,
              ),
              activeAgentConversationId: latestConversation.id,
              agentInputDrafts,
              agentSidebarCollapsed: true,
              agentEditingRoundId: null,
              ...restoreAgentInputDraftState(agentInputDrafts, latestConversation.id),
            }
          })
          return latestConversation.id
        }

        const conversation = createAgentConversation(now)
        set((state) => {
          const agentInputDrafts = saveActiveAgentInputDrafts(state)
          return {
            agentConversations: [
              ...state.agentConversations,
              conversation,
            ],
            activeAgentConversationId: conversation.id,
            agentInputDrafts,
            agentSidebarCollapsed: true,
            agentEditingRoundId: null,
            ...restoreAgentInputDraftState(agentInputDrafts, conversation.id),
          }
        })
        return conversation.id
      },
      setActiveAgentConversationId: (id) => set((state) => {
        if (state.activeAgentConversationId === id) {
          return {
            activeAgentConversationId: id,
            agentSidebarCollapsed: true,
            agentAssetPanelCollapsed: true,
            agentEditingRoundId: null,
          }
        }
        const agentInputDrafts = saveActiveAgentInputDrafts(state)
        return {
          activeAgentConversationId: id,
          agentInputDrafts,
          agentSidebarCollapsed: true,
          agentAssetPanelCollapsed: true,
          agentEditingRoundId: null,
          ...restoreAgentInputDraftState(agentInputDrafts, id),
        }
      }),
      setActiveAgentRoundId: (conversationId, roundId) => set((state) => ({
        agentConversations: state.agentConversations.map((conversation) =>
          conversation.id === conversationId ? { ...conversation, activeRoundId: roundId, updatedAt: Date.now() } : conversation,
        ),
      })),
      renameAgentConversation: (id, title) => set((state) => ({ agentConversations: state.agentConversations.map((c) => (c.id === id ? { ...c, title, updatedAt: Date.now() } : c)) })),
      deleteAgentConversation: (id) => set((state) => {
        const agentInputDrafts = { ...state.agentInputDrafts }
        delete agentInputDrafts[id]
        const activeDeleted = state.activeAgentConversationId === id
        return {
          agentConversations: state.agentConversations.filter((c) => c.id !== id),
          activeAgentConversationId: activeDeleted ? null : state.activeAgentConversationId,
          agentInputDrafts,
          ...(activeDeleted ? clearInputDraftState() : {}),
        }
      }),
      deleteAgentRound: (conversationId, roundId) => deleteAgentRoundAndTasks(conversationId, roundId),
      deleteAgentAssistantMessage: (conversationId, messageId) => deleteAgentAssistantMessageAndTasks(conversationId, messageId),
      setAgentSidebarCollapsed: (agentSidebarCollapsed) => set({ agentSidebarCollapsed }),
      setAgentAssetTab: (agentAssetTab) => set({ agentAssetTab }),
      setAgentAssetPanelCollapsed: (agentAssetPanelCollapsed) => set({ agentAssetPanelCollapsed }),
      setAgentMobileHeaderVisible: (agentMobileHeaderVisible) => set({ agentMobileHeaderVisible }),
      setAgentEditingRoundId: (agentEditingRoundId) => set({ agentEditingRoundId }),
      setAgentEditingConversationId: (agentEditingConversationId) => set({ agentEditingConversationId }),

      // Tasks
      tasks: [],
      galleryGroups: [],
      activeGalleryGroupId: null,
      /** 切换整理范围时清空选择，防止批量操作落到上一组。 */
      setActiveGalleryGroupId: (activeGalleryGroupId) => set({ activeGalleryGroupId, selectedTaskIds: [] }),
      galleryGroupDialog: null,
      /** 打开单任务/批量整理窗口，关闭时保留当前筛选。 */
      setGalleryGroupDialog: (galleryGroupDialog) => {
        if (galleryGroupDialog) dismissAllTooltips()
        set({ galleryGroupDialog })
      },
      setTasks: (tasks) => set(() => ({
        tasks,
        ...(countSuccessfulOutputImages(tasks) <= SUPPORT_PROMPT_IMAGE_THRESHOLD
          ? { supportPromptSkippedForImportedData: false }
          : {}),
      })),
      favoriteCollections: [createDefaultFavoriteCollection()],
      setFavoriteCollections: (favoriteCollections) => set((state) => {
        const nextCollections = ensureDefaultFavoriteCollection(normalizeFavoriteCollections(favoriteCollections))
        return {
          favoriteCollections: nextCollections,
          defaultFavoriteCollectionId: resolveDefaultFavoriteCollectionId(nextCollections, state.defaultFavoriteCollectionId),
        }
      }),
      defaultFavoriteCollectionId: DEFAULT_FAVORITE_COLLECTION_ID,
      setDefaultFavoriteCollectionId: (defaultFavoriteCollectionId) => set((state) => (
        defaultFavoriteCollectionId === null || state.favoriteCollections.some((collection) => collection.id === defaultFavoriteCollectionId)
          ? { defaultFavoriteCollectionId }
          : state
      )),
      activeFavoriteCollectionId: null,
      isManageCollectionsModalOpen: false,
      setActiveFavoriteCollectionId: (activeFavoriteCollectionId) => set({ activeFavoriteCollectionId, selectedTaskIds: [], selectedFavoriteCollectionIds: [] }),
      openManageCollectionsModal: () => set({ isManageCollectionsModalOpen: true }),
      closeManageCollectionsModal: () => set({ isManageCollectionsModalOpen: false }),
      favoritePickerTaskIds: null,
      openFavoritePicker: (taskIds) => {
        if (!taskIds.length) return
        dismissAllTooltips()
        set({ favoritePickerTaskIds: Array.from(new Set(taskIds)).filter(Boolean) })
      },
      closeFavoritePicker: () => set({ favoritePickerTaskIds: null }),
      streamPreviews: {},
      streamPreviewSlots: {},
      setTaskStreamPreview: (taskId, image, requestIndex = 0) => set((s) => {
        if (image) {
          if (!s.tasks.some((task) => task.id === taskId)) return s
          const slotKey = String(requestIndex)
          const currentSlots = s.streamPreviewSlots[taskId] ?? {}
          if (s.streamPreviews[taskId] === image && currentSlots[slotKey] === image) return s
          return {
            streamPreviews: { ...s.streamPreviews, [taskId]: image },
            streamPreviewSlots: {
              ...s.streamPreviewSlots,
              [taskId]: { ...currentSlots, [slotKey]: image },
            },
          }
        }

        if (!(taskId in s.streamPreviews) && !(taskId in s.streamPreviewSlots)) return s
        const next = { ...s.streamPreviews }
        const nextSlots = { ...s.streamPreviewSlots }
        delete next[taskId]
        delete nextSlots[taskId]
        return { streamPreviews: next, streamPreviewSlots: nextSlots }
      }),

      // Search & Filter
      searchQuery: '',
      setSearchQuery: (searchQuery) => set({ searchQuery }),
      filterStatus: 'all',
      setFilterStatus: (filterStatus) => set({ filterStatus }),
      filterFavorite: false,
      setFilterFavorite: (filterFavorite) => set(filterFavorite ? { filterFavorite, selectedTaskIds: [], selectedFavoriteCollectionIds: [] } : { filterFavorite, activeFavoriteCollectionId: null, selectedTaskIds: [], selectedFavoriteCollectionIds: [] }),

      // Selection
      selectedTaskIds: [],
      setSelectedTaskIds: (updater) => set((s) => ({
        selectedTaskIds: typeof updater === 'function' ? updater(s.selectedTaskIds) : updater
      })),
      toggleTaskSelection: (id, force) => set((s) => {
        const isSelected = s.selectedTaskIds.includes(id)
        const shouldSelect = force !== undefined ? force : !isSelected
        if (shouldSelect === isSelected) return s
        return {
          selectedTaskIds: shouldSelect
            ? [...s.selectedTaskIds, id]
            : s.selectedTaskIds.filter((x) => x !== id)
        }
      }),
      clearSelection: () => set({ selectedTaskIds: [] }),
      selectedFavoriteCollectionIds: [],
      setSelectedFavoriteCollectionIds: (updater) => set((s) => ({
        selectedFavoriteCollectionIds: typeof updater === 'function' ? updater(s.selectedFavoriteCollectionIds) : updater
      })),
      toggleFavoriteCollectionSelection: (id, force) => set((s) => {
        const isSelected = s.selectedFavoriteCollectionIds.includes(id)
        const shouldSelect = force !== undefined ? force : !isSelected
        if (shouldSelect === isSelected) return s
        return {
          selectedFavoriteCollectionIds: shouldSelect
            ? [...s.selectedFavoriteCollectionIds, id]
            : s.selectedFavoriteCollectionIds.filter((x) => x !== id)
        }
      }),
      clearFavoriteCollectionSelection: () => set({ selectedFavoriteCollectionIds: [] }),

      // UI
      detailTaskId: null,
      setDetailTaskId: (detailTaskId) => {
        if (detailTaskId) dismissAllTooltips()
        set({ detailTaskId })
      },
      lightboxImageId: null,
      lightboxImageList: [],
      lightboxImageTarget: null,
      lightboxCommentPrompt: null,
      /** 设置预览及可选输出槽位；旧调用仍按图片列表工作，关闭时清除来源上下文。 */
      setLightboxImageId: (lightboxImageId, list, commentPrompt = null, target = null) => {
        if (lightboxImageId) dismissAllTooltips()
        set({
          lightboxImageId,
          lightboxImageList: list ?? (lightboxImageId ? [lightboxImageId] : []),
          lightboxCommentPrompt: lightboxImageId ? commentPrompt : null,
          lightboxImageTarget: lightboxImageId && target?.imageId === lightboxImageId ? target : null,
        })
      },
      sketchBoard: null,
      setSketchBoard: (sketchBoard) => {
        if (sketchBoard) dismissAllTooltips()
        set({ sketchBoard })
      },
      imageRegeneration: null,
      /** 更新独立重生成草稿；关闭时不清空其他工作区的输入内容。 */
      setImageRegeneration: (imageRegeneration) => set({ imageRegeneration }),
      showSettings: false,
      settingsTabRequest: null,
      /** 从当前工作区打开对应配置页，显式指定的页签优先。 */
      setShowSettings: (showSettings, settingsTabRequest) => {
        if (showSettings) dismissAllTooltips()
        set({
          showSettings,
          ...(showSettings ? { settingsTabRequest: settingsTabRequest ?? (get().appMode === 'agent' ? 'agent' : 'api') } : {}),
          ...(!showSettings ? { settingsTabRequest: null } : {}),
        })
      },
      supportPromptOpen: false,
      supportPromptDismissed: false,
      supportPromptSkippedForImportedData: false,
      setSupportPromptOpen: (supportPromptOpen) => set({ supportPromptOpen }),
      dismissSupportPrompt: () => set({ supportPromptOpen: false, supportPromptDismissed: true }),

      // Toast
      toast: null,
      showToast: (message, type = 'info') => {
        const toastMessage = getToastMessage(message, type)
        const toast = { message: toastMessage, type }
        set({ toast })
        setTimeout(() => {
          set((s) => (s.toast === toast ? { toast: null } : s))
        }, 3000)
      },

      // Confirm
      confirmDialog: null,
      setConfirmDialog: (confirmDialog) => {
        if (confirmDialog) dismissAllTooltips()
        set({ confirmDialog })
      },
    }),
    {
      name: 'gpt-image-playground',
      // 与 zustand 默认存储（window.localStorage）一致；客户端改用预加载到内存的 SQLite kv
      storage: createJSONStorage(() => isTauri ? tauriStorage : window.localStorage),
      version: 2,
      migrate: migratePersistedState,
      partialize: getPersistedState,
      merge: mergePersistedState,
    },
  ),
)

let lastStoredAgentConversations = useStore.getState().agentConversations
let agentConversationWrite: Promise<void> | null = null

/** 顺序写入本页实际编辑的记录；失败保留基准以供重试，后台连续生成的变更合并到下一次事务。 */
async function flushAgentConversationsToIndexedDB(): Promise<void> {
  if (agentConversationWrite) {
    await agentConversationWrite
    if (lastStoredAgentConversations !== useStore.getState().agentConversations) await flushAgentConversationsToIndexedDB()
    return
  }
  if (lastStoredAgentConversations === useStore.getState().agentConversations) return
  /** 同一批只持有一个写入事务，将写盘过程中收到的后续编辑接续提交。 */
  const save = async () => {
    while (lastStoredAgentConversations !== useStore.getState().agentConversations) {
      const previous = lastStoredAgentConversations
      const next = useStore.getState().agentConversations
      const changes = getAgentConversationChanges(previous, next)
      if (changes.length) await applyAgentConversationChanges(getPersistableConversationChanges(changes))
      // 读取和导入可以在写盘期间收到新的数据库基准。
      if (lastStoredAgentConversations === previous) lastStoredAgentConversations = next
    }
  }
  const write = save()
  agentConversationWrite = write
  try {
    await write
  } finally {
    if (agentConversationWrite === write) agentConversationWrite = null
  }
}

useStore.subscribe((state, previous) => {
  if (!agentConversationPersistenceReady || state.agentConversations === previous.agentConversations || state.agentConversations === lastStoredAgentConversations) return
  void flushAgentConversationsToIndexedDB().catch((err) => console.warn('保存 Agent 会话失败', err))
})

// ===== Actions =====

/** 用共享数据库中正在观察的记录刷新本页；不发送生成请求、不写回外页快照，也不替换输入草稿。 */
export async function refreshObservedGenerations() {
  const before = useStore.getState()
  if (isTauri || !agentConversationPersistenceReady || lastStoredAgentConversations !== before.agentConversations) return
  const { rounds, taskIds } = getObservedGenerationIds(before.tasks, before.agentConversations)
  if (!rounds.size && !taskIds.size) return
  // 先查锁再读盘：原页收尾释放锁后，优先采用它已提交的最终结果。
  const owners = await getLiveGenerationOwners()
  const stored = await readObservedGenerations(rounds, taskIds)
  const current = useStore.getState()
  if (current.agentConversations !== before.agentConversations || current.tasks !== before.tasks) return

  const conversations = before.agentConversations.flatMap((conversation) => {
    if (!rounds.has(conversation.id)) return [conversation]
    const latest = stored.conversations.get(conversation.id)
    if (!latest) return []
    const normalized = normalizeAgentConversations([latest], owners)[0]
    return JSON.stringify(conversation) === JSON.stringify(normalized) ? [conversation] : [normalized]
  })
  const updates = [...stored.tasks.values()]
  const liveTaskIds = await getLiveGalleryTaskIds(updates, owners)
  const restored = markInterruptedOpenAIRunningTasks(updates, Date.now(), liveTaskIds).tasks
  if (useStore.getState().agentConversations !== before.agentConversations || useStore.getState().tasks !== before.tasks) return
  const previousTasks = new Map(before.tasks.map((task) => [task.id, task]))
  const byId = new Map(restored.map((task) => {
    const previous = previousTasks.get(task.id)
    return [task.id, previous && JSON.stringify(previous) === JSON.stringify(task) ? previous : task]
  }))
  const tasks = replaceGenerationSnapshots(before.tasks, taskIds, byId)
  if (conversations.length === before.agentConversations.length && conversations.every((row, i) => row === before.agentConversations[i])
    && tasks.length === before.tasks.length && tasks.every((row, i) => row === before.tasks[i])) return
  lastStoredAgentConversations = conversations
  useStore.setState({ agentConversations: conversations, tasks })
}

/** 保存整理信息；浏览器写入失败时恢复内存归属并向界面报错，不触碰任务或原图。 */
function saveGalleryGroups(galleryGroups: GalleryGroup[]) {
  const previous = useStore.getState().galleryGroups
  try {
    useStore.setState({ galleryGroups })
  } catch (err) {
    // Zustand 在持久化前先更新内存；即使第二次持久化仍失败，内存也已恢复。
    try { useStore.setState({ galleryGroups: previous }) } catch { /* 内存已恢复，继续向调用方报告保存失败 */ }
    console.warn('保存画廊分组失败：', err)
    throw new Error('分组保存失败，请检查本地存储空间后重试')
  }
}

/** 校验用户填写的分组名，拒绝空名、超长及重名，不影响已有分组。 */
function validateGalleryGroupName(name: string, exceptId?: string) {
  const normalized = name.trim()
  if (!normalized || normalized.length > 60) throw new Error('分组名称请填写 1～60 个字符')
  if (useStore.getState().galleryGroups.some((group) => group.id !== exceptId && group.name === normalized)) throw new Error('已存在同名分组')
  return normalized
}

/** 新建空分组，返回稳定 ID；不会自动移动历史任务。 */
export function createGalleryGroup(name: string) {
  const group = { id: genId(), name: validateGalleryGroupName(name), taskIds: [] }
  saveGalleryGroups([...useStore.getState().galleryGroups, group])
  return group.id
}

/** 修改分组名称，任务归属和图片保持原样。 */
export function renameGalleryGroup(id: string, name: string) {
  const groups = useStore.getState().galleryGroups
  if (!groups.some((group) => group.id === id)) throw new Error('分组不存在')
  const normalized = validateGalleryGroupName(name, id)
  saveGalleryGroups(groups.map((group) => group.id === id ? { ...group, name: normalized } : group))
}

/** 删除分组只移除整理信息，原任务自动显示在未分组，不调用图片删除入口。 */
export function deleteGalleryGroup(id: string) {
  const state = useStore.getState()
  saveGalleryGroups(state.galleryGroups.filter((group) => group.id !== id))
  if (state.activeGalleryGroupId === id) state.setActiveGalleryGroupId(UNGROUPED_GALLERY_ID)
}

/** 将仍存在的任务移入一个分组；null 表示移回未分组，保存成功后取消选择。 */
export function moveTasksToGalleryGroup(taskIds: string[], targetId: string | null) {
  const state = useStore.getState()
  const existing = new Set(state.tasks.map((task) => task.id))
  saveGalleryGroups(moveGalleryGroupTasks(state.galleryGroups, taskIds.filter((id) => existing.has(id)), targetId))
  state.clearSelection()
}

let uid = 0
function genId(): string {
  return Date.now().toString(36) + (++uid).toString(36) + Math.random().toString(36).slice(2, 6)
}

/** 持久化前修复旧供应商引用、清理原始载荷与页面队列状态；刷新不恢复自动请求。 */
function getPersistableTask(task: TaskRecord): TaskRecord {
  const migratedTask = migrateLegacyGrokTask(task, useStore.getState().settings)
  const rawResponsePayload = getPersistableRawResponsePayload(migratedTask.rawResponsePayload)
  return rawResponsePayload === migratedTask.rawResponsePayload && !migratedTask.generationProgress
    ? migratedTask
    : { ...migratedTask, rawResponsePayload, generationProgress: undefined }
}

function putTask(task: TaskRecord): Promise<IDBValidKey> {
  return dbPutTask(getPersistableTask(task))
}

export function getCodexCliPromptKey(settings: AppSettings): string {
  const profile = getActiveApiProfile(settings)
  return `${profile.baseUrl}\n${profile.apiKey}`
}

function isRunningOpenAITask(task: TaskRecord) {
  return task.status === 'running' && (task.apiProvider ?? 'openai') !== 'fal'
}

function isAsyncCustomProviderTask(settings: AppSettings, provider: string, hasInputImages: boolean) {
  const customProvider = getCustomProviderDefinition(settings, provider)
  if (!customProvider?.poll) return false
  const submitMapping = hasInputImages && customProvider.editSubmit ? customProvider.editSubmit : customProvider.submit
  return Boolean(submitMapping.taskIdPath)
}

function clearOpenAIWatchdogTimer(taskId: string) {
  const timer = openAIWatchdogTimers.get(taskId)
  if (timer) clearTimeout(timer)
  openAIWatchdogTimers.delete(taskId)
}

function failOpenAITaskIfStillRunning(taskId: string, error: string, now = Date.now()) {
  const task = useStore.getState().tasks.find((item) => item.id === taskId)
  if (!task || !isRunningOpenAITask(task)) return false

  updateTaskInStore(taskId, {
    ...createTaskErrorPatch(task, error, now),
    falRecoverable: false,
    elapsed: Math.max(0, now - (task.startedAt ?? task.createdAt)),
  })
  showTaskFailureNotification(task)
  return true
}

function scheduleOpenAIWatchdog(taskId: string, timeoutSeconds: number, profile?: TimeoutStreamingHintProfile | null) {
  clearOpenAIWatchdogTimer(taskId)
  const task = useStore.getState().tasks.find((item) => item.id === taskId)
  if (!task || !isRunningOpenAITask(task)) return

  const timeoutMs = Math.max(0, timeoutSeconds * 1000)
  const remainingMs = Math.max(0, timeoutMs - (Date.now() - (task.startedAt ?? task.createdAt)))
  const timer = setTimeout(() => {
    openAIWatchdogTimers.delete(taskId)
    const failed = failOpenAITaskIfStillRunning(taskId, createOpenAITimeoutError(timeoutSeconds, profile))
    if (failed) useStore.getState().showToast('OpenAI 任务请求超时', 'error')
  }, remainingMs)
  openAIWatchdogTimers.set(taskId, timer)
}

/** 判断多图是否拆为独立请求，让本站 Images 等拆分任务沿用每个请求自身的超时处理。 */
function usesConcurrentImageRequests(settings: AppSettings, profile: ApiProfile, params: TaskParams, hasInputImages: boolean) {
  const n = params.n > 0 ? params.n : 1
  if (n <= 1) return false
  if (profile.provider === 'grok') return true
  if (profile.provider === 'openai') {
    if (profile.apiMode === 'responses') return true
    return profile.apiMode === 'images' && (IS_SITE_MODE || profile.codexCli || profile.streamImages)
  }
  return profile.provider !== 'fal' && profile.codexCli && !isAsyncCustomProviderTask(settings, profile.provider, hasInputImages)
}

export function taskHasOutputErrors(task: Pick<TaskRecord, 'outputErrors'>) {
  return Boolean(task.outputErrors?.length)
}

export function taskMatchesFilterStatus(task: TaskRecord, filterStatus: AppState['filterStatus']) {
  if (filterStatus === 'all') return true
  if (filterStatus === 'error') return task.status === 'error' || taskHasOutputErrors(task)
  return task.status === filterStatus
}

export function taskMatchesSearchQuery(task: TaskRecord, query: string) {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const prompt = getTaskPromptText(task.prompt || '', task.inputImageIds.length).toLowerCase()
  const paramStr = JSON.stringify(task.params).toLowerCase()
  const errorStr = [task.error, ...(task.outputErrors ?? []).map((item) => item.error)].filter(Boolean).join('\n').toLowerCase()
  return prompt.includes(q) || paramStr.includes(q) || errorStr.includes(q)
}

/** 为可能需要 CLI 的配置提示兼容模式；已识别为官方图片组时保持原生参数。 */
export function showCodexCliPrompt(force = false, reason = '接口返回的提示词已被改写') {
  const state = useStore.getState()
  const settings = state.settings
  if (isSiteOfficialImageProfile(getActiveApiProfile(settings))) return
  const promptKey = getCodexCliPromptKey(settings)
  if (!force && (settings.codexCli || state.dismissedCodexCliPrompts.includes(promptKey))) return
  const promptRewriteGuardMessage = settings.allowPromptRewrite
    ? '当前已允许模型改写优化提示词，因此不会额外加入不改写要求。'
    : '同时，提示词文本开头会加入简短的不改写要求，避免模型重写提示词，偏离原意。'

  state.setConfirmDialog({
    title: '检测到 Codex CLI API',
    message: `${reason}，当前 API 来源很可能是 Codex CLI。\n\n是否开启 Codex CLI 兼容模式？开启后会禁用在此处无效的质量参数，并在 Images API 多图生成时使用并发请求，解决该 API 数量参数无效的问题。${promptRewriteGuardMessage}`,
    confirmText: '开启',
    action: () => {
      const state = useStore.getState()
      state.dismissCodexCliPrompt(promptKey)
      state.setSettings({ codexCli: true })
    },
    cancelAction: () => useStore.getState().dismissCodexCliPrompt(promptKey),
  })
}

function getFalRecoveryProfile(settings: AppSettings, task: TaskRecord) {
  const taskProfile = getTaskApiProfile(settings, task)
  if (taskProfile?.provider === 'fal' && task.apiProvider === 'fal') return taskProfile
  return null
}

function getCustomRecoveryProfile(settings: AppSettings, task: TaskRecord) {
  const taskProfile = getTaskApiProfile(settings, task)
  if (taskProfile && taskProfile.provider === task.apiProvider && taskProfile.provider !== 'openai' && taskProfile.provider !== 'fal') return taskProfile
  return null
}

/** 按任务工作区解析原配置；提交时禁止模型、API 路径或已记录的图片工具模型变化，恢复查询兼容旧记录。 */
export function getTaskApiProfile(settings: AppSettings, task: TaskRecord, requireModel = false): ApiProfile | null {
  const normalized = normalizeSettings(settings)
  if (!task.apiProfileId) return null
  const scope = getTaskApiConfigScope(task)
  const profile = (scope === 'agent' ? normalized.agentProfiles : normalized.profiles).find((item) => item.id === task.apiProfileId)
  // 任务记录的模型仍在配置的模型列表中时，沿用任务提交时的模型
  if (!profile || requireModel && (!task.apiModel || !splitModelList(profile.model).includes(task.apiModel))) return null
  if (IS_SITE_MODE && !isSiteApiProfile(profile) || isPresetConfigOnlyEnabled() && !isPresetProfile(profile.id)) return null
  if (requireModel && (task.apiMode !== undefined && task.apiMode !== profile.apiMode
    || task.apiImageModel !== undefined && task.apiImageModel !== (profile.imageGenerationModel?.trim() ?? ''))) return null
  return task.apiModel ? { ...profile, model: task.apiModel } : resolveApiProfileModel(profile)
}

/** 为单次请求创建配置快照；Agent 配置可临时放入请求池，不写回图片设置。 */
function createSettingsForApiProfile(settings: AppSettings, profile: ApiProfile): AppSettings {
  const normalized = normalizeSettings(settings)
  return normalizeSettings({
    ...normalized,
    baseUrl: profile.baseUrl,
    apiKey: profile.apiKey,
    model: profile.model,
    timeout: profile.timeout,
    apiMode: profile.apiMode,
    codexCli: profile.codexCli,
    apiProxy: profile.apiProxy,
    profiles: [...normalized.profiles.filter((item) => item.id !== profile.id), profile],
    activeProfileId: profile.id,
  })
}

/** 校验 Agent 专用对话配置及混合生图配置，返回用户可处理的缺失原因。 */
function getAgentProfileValidationError(settings: AppSettings): { profile: ApiProfile | null; message: string } | null {
  const normalized = normalizeSettings(settings)
  const textProfile = getAgentTextApiProfile(normalized)
  if (!textProfile || textProfile.provider !== 'openai' || textProfile.apiMode !== 'responses') {
    return { profile: textProfile, message: 'Agent 模式需要使用支持 Responses API 的 OpenAI 兼容文本模型配置。' }
  }
  const textProfileError = validateApiProfile(textProfile)
  if (textProfileError) return { profile: textProfile, message: `文本模型 API 配置不完整：${textProfileError}` }

  if (normalized.agentApiConfigMode === 'hybrid') {
    const imageProfile = getAgentImageApiProfile(normalized)
    if (!imageProfile) return { profile: null, message: '图像模型 API 配置不存在，请在 Agent 配置页选择可用的图像模型配置。' }
    const imageProfileError = validateApiProfile(imageProfile)
    if (imageProfileError) return { profile: imageProfile, message: `图像模型 API 配置不完整：${imageProfileError}` }
  }

  return null
}

/** 从指定工作区读取临时复用配置，配置缺失时由提交入口提示确认。 */
function getReusedTaskApiProfile(settings: AppSettings, profileId: string | null, model: string | null, scope: AppMode): ApiProfile | null {
  if (!profileId) return null
  const normalized = normalizeSettings(settings)
  const profile = (scope === 'agent' ? normalized.agentProfiles : normalized.profiles).find((item) => item.id === profileId)
  if (!profile || model && !splitModelList(profile.model).includes(model)) return null
  return resolveApiProfileModel(profile, model ?? undefined)
}

function getTaskApiProfileName(task: TaskRecord) {
  return task.apiProfileName || task.apiModel || '未知配置'
}

function isNetworkRecoverableError(err: unknown) {
  if (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError') return true
  if (err instanceof FetchConnectError) return true
  const message = err instanceof Error ? err.message : String(err)
  return /abort|network|failed to fetch|fetch failed|load failed|timeout|连接|断开|中断/i.test(message)
}

function isApiRequestNetworkError(err: unknown): boolean {
  if (err instanceof FetchConnectError) return true
  if (err instanceof TypeError) {
    const message = err.message.toLowerCase()
    return /failed to fetch|fetch failed|load failed|networkerror|network request failed/i.test(message)
  }
  return false
}

function getApiModeApiName(apiMode: ApiMode) {
  return apiMode === 'responses' ? 'Responses API' : 'Image API'
}

function getApiRequestNetworkErrorHint(
  err: unknown,
  createdAt: number,
  usesApiProxy: boolean,
  profile?: Pick<ApiProfile, 'provider' | 'apiMode' | 'streamImages' | 'streamPartialImages'> | null,
): string | null {
  if (!isApiRequestNetworkError(err)) return null

  const elapsedSeconds = Math.max(0, (Date.now() - createdAt) / 1000)

  // 客户端的连接错误已由 Rust 侧给出具体原因，只有兜底的“无法连接到服务器”仍追加通用提示；
  // 超时、域名解析等发生在建立连接时，与网关超时无关，只有连接被重置或未响应就关闭才可能是等待较久后被网关断开
  if (err instanceof FetchConnectError && !err.message.startsWith('无法连接到服务器')) {
    if (elapsedSeconds <= 15 || !/^(连接被服务器重置|服务器未返回响应就关闭了连接)/.test(err.message)) return null
  }

  if (elapsedSeconds <= 15) {
    // 客户端忽略已保存的代理设置
    if (usesApiProxy && !isTauri) {
      return '提示：请求立即失败，请检查 API 代理服务是否正常运行。'
    }
    const unsupportedApiHint = profile?.provider === 'openai'
      ? `\n· API 不支持 ${getApiModeApiName(profile.apiMode)}`
      : ''
    // 客户端不受跨域限制，不提示跨域原因
    const corsHint = isTauri ? '' : '\n· 接口不支持浏览器跨域请求，可使用 Docker 部署版或本地运行版并配置 API 代理解决'
    return `提示：请求立即失败，可能原因：\n· API 服务器不可达或地址有误，请检查 API URL 是否正确、服务是否正常运行${unsupportedApiHint}${corsHint}`
  }

  if (elapsedSeconds >= 55 && elapsedSeconds <= 75) {
    return `提示：请求等待约 60 秒后被断开，这通常是 Nginx 等反向代理的默认超时，而非接口本身报错。可调大代理的超时时间（如 proxy_read_timeout），或降低图片尺寸/质量后重试。${getTimeoutStreamingHint(profile)}`
  }

  if (elapsedSeconds >= 110 && elapsedSeconds <= 140) {
    return `提示：请求等待约 120 秒后被断开，这通常是 Cloudflare 等 CDN/网关的超时限制，而非接口本身报错。如果使用 Cloudflare，可考虑升级套餐或使用不经过 CDN 的直连地址。${getTimeoutStreamingHint(profile)}`
  }

  return `提示：请求等待较长时间后被断开，通常是反向代理或网关的超时限制，而非接口本身报错。可检查代理超时设置，或降低图片尺寸/质量后重试。${getTimeoutStreamingHint(profile)}`
}

function getRawErrorPayload(err: unknown): Pick<Partial<TaskRecord>, 'rawImageUrls' | 'rawResponsePayload'> {
  if (!(err instanceof Error)) return {}

  const rawImageUrls = 'rawImageUrls' in err ? (err as { rawImageUrls?: unknown }).rawImageUrls : undefined
  const rawResponsePayload = 'rawResponsePayload' in err ? (err as { rawResponsePayload?: unknown }).rawResponsePayload : undefined
  return {
    rawImageUrls: Array.isArray(rawImageUrls) && rawImageUrls.length ? rawImageUrls.filter((url): url is string => typeof url === 'string') : undefined,
    rawResponsePayload: typeof rawResponsePayload === 'string' ? rawResponsePayload : undefined,
  }
}

function clearFalRecoveryTimer(taskId: string) {
  const timer = falRecoveryTimers.get(taskId)
  if (timer) clearTimeout(timer)
  falRecoveryTimers.delete(taskId)
}

function scheduleFalRecovery(taskId: string, delayMs = FAL_RECOVERY_POLL_MS) {
  if (falRecoveryTimers.has(taskId)) return
  if (!useStore.getState().tasks.some((task) => task.id === taskId)) return
  const timer = setTimeout(() => {
    falRecoveryTimers.delete(taskId)
    recoverFalTask(taskId)
  }, delayMs)
  falRecoveryTimers.set(taskId, timer)
}

function clearCustomRecoveryTimer(taskId: string) {
  const timer = customRecoveryTimers.get(taskId)
  if (timer) clearTimeout(timer)
  customRecoveryTimers.delete(taskId)
}

function scheduleCustomRecovery(taskId: string, delayMs = CUSTOM_RECOVERY_POLL_MS) {
  if (customRecoveryTimers.has(taskId)) return
  if (!useStore.getState().tasks.some((task) => task.id === taskId)) return
  const timer = setTimeout(() => {
    customRecoveryTimers.delete(taskId)
    recoverCustomTask(taskId)
  }, delayMs)
  customRecoveryTimers.set(taskId, timer)
}

/** 优先使用存储时实测的像素，缺少尺寸才解码原图；加载失败或超时返回未验证。 */
async function readImageDimensions(dataUrl: string, stored?: { width?: number; height?: number }): Promise<{ width: number; height: number } | undefined> {
  if (stored?.width && stored.height) return { width: stored.width, height: stored.height }
  if (typeof Image === 'undefined') return undefined

  return new Promise((resolve) => {
    let settled = false
    const image = new Image()
    const finish = (size: { width: number; height: number } | undefined) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(size)
    }
    const timer = setTimeout(() => finish(undefined), 2000)
    image.onload = () => {
      if (image.naturalWidth > 0 && image.naturalHeight > 0) {
        finish({ width: image.naturalWidth, height: image.naturalHeight })
      } else {
        finish(undefined)
      }
    }
    image.onerror = () => finish(undefined)
    image.src = dataUrl
    if (image.complete && image.naturalWidth > 0 && image.naturalHeight > 0) {
      finish({ width: image.naturalWidth, height: image.naturalHeight })
    }
  })
}

/** 逐图合并接口回显与原图宽高；仅在存储未能测量时重新解码，失败则保留未验证状态。 */
async function resolveImageSizeParamsList(
  images: string[],
  preferred?: Array<Partial<TaskParams> | undefined>,
  sizes?: Array<{ width?: number; height?: number } | undefined>,
): Promise<Array<Partial<TaskParams> | undefined>> {
  return Promise.all(images.map(async (dataUrl, index) => {
    const size = await readImageDimensions(dataUrl, sizes?.[index])
    return addImageSizeParam(preferred?.[index], size)
  }))
}

async function completeRecoveredFalTask(task: TaskRecord, result: Awaited<ReturnType<typeof getFalQueuedImageResult>>) {
  const latest = useStore.getState().tasks.find((item) => item.id === task.id)
  if (!latest || latest.status === 'done' || latest.error === AGENT_STOPPED_MESSAGE) return
  if (latest.status !== 'running' && !latest.falRecoverable) return

  const { outputIds, outputDataUrls, outputImageSizes, transparentOriginalImageIds } = await storeTaskOutputImages(task, result.images)
  const actualParamsList = await resolveImageSizeParamsList(outputDataUrls, result.actualParamsList, outputImageSizes)
  const latestBeforeUpdate = useStore.getState().tasks.find((item) => item.id === task.id)
  if (!latestBeforeUpdate || latestBeforeUpdate.status === 'done' || latestBeforeUpdate.error === AGENT_STOPPED_MESSAGE || (latestBeforeUpdate.status !== 'running' && !latestBeforeUpdate.falRecoverable)) {
    await deleteUnreferencedImageIds([...outputIds, ...(transparentOriginalImageIds ?? [])])
    return
  }

  updateTaskInStore(task.id, {
    outputImages: outputIds,
    transparentOriginalImages: transparentOriginalImageIds,
    actualParams: firstActualParams(actualParamsList),
    actualParamsByImage: mapActualParamsByImage(outputIds, actualParamsList),
    revisedPromptByImage: undefined,
    ...createTaskDonePatch(task, Date.now()),
    falRecoverable: false,
  })
  useStore.getState().showToast(`fal.ai 任务已恢复，共 ${outputIds.length} 张图片`, 'success')
  if (!isAgentTask(task)) showTaskCompletionNotification('图像生成完成', `fal.ai 任务已恢复，共 ${outputIds.length} 张图片。`)
  else void continueRecoveredAgentRound(task.id)
}

async function recoverFalTask(taskId: string) {
  const { settings, tasks } = useStore.getState()
  const task = tasks.find((item) => item.id === taskId)
  if (!task || task.apiProvider !== 'fal' || !task.falRequestId || !task.falEndpoint || task.status === 'done') return

  const profile = getFalRecoveryProfile(settings, task)
  if (!profile) {
    scheduleFalRecovery(taskId)
    return
  }

  try {
    const result = await getFalQueuedImageResult(profile, task.falEndpoint, task.falRequestId, task.params)
    clearFalRecoveryTimer(taskId)
    await completeRecoveredFalTask(task, result)
    return
  } catch (err) {
    if (!useStore.getState().tasks.some((item) => item.id === taskId)) return
    if (isNetworkRecoverableError(err)) {
      scheduleFalRecovery(taskId)
      return
    }

    clearFalRecoveryTimer(taskId)
    const error = getFalErrorMessage(err) ?? (err instanceof Error ? err.message : String(err))
    updateTaskInStore(taskId, {
      ...createTaskErrorPatch(task, error, Date.now()),
      ...getRawErrorPayload(err),
      falRecoverable: false,
    })
    showTaskFailureNotification(task)
    if (isAgentTask(task)) void continueRecoveredAgentRound(taskId)
  }
}

/** 恢复任务、会话和草稿并补全缩略图；网页刷新期间保留其他标签可能仍在关联的图片。 */
export async function initStore() {
  const initialConversations = useStore.getState().agentConversations
  const migrateLegacy = agentConversationMigrationPending
  if (migrateLegacy && initialConversations.length) {
    await mergeAgentConversationBackups(getPersistableAgentConversations(initialConversations))
  }
  await flushAgentConversationsToIndexedDB()
  // 启动仅枚举图片编号，桌面端也只清理开始读取任务前就存在的候选。
  const imageIds = await getAllImageIds().catch(() => {
    console.warn('无法列出本地图片，跳过本次启动图片维护')
    return []
  })
  let storedTasks = await getAllTasks()
  let storedConversations = await getAllAgentConversations()
  const liveOwners = await getLiveGenerationOwners()
  // 枚举后到查询锁前原页可能刚完成并关闭；按编号重新读取失主记录，不能用旧 running 覆盖最终图片与回复。
  const { taskIds: staleTasks, rounds: staleRounds } = getObservedGenerationIds(storedTasks, storedConversations, liveOwners)
  if (!isTauri && (staleTasks.size || staleRounds.size)) {
    const latest = await readObservedGenerations(staleRounds, staleTasks)
    storedTasks = replaceGenerationSnapshots(storedTasks, staleTasks, latest.tasks)
    storedConversations = replaceGenerationSnapshots(storedConversations, new Set(staleRounds.keys()), latest.conversations)
    // 若该记录已被新页面重试，以新所有者当前是否仍持锁作为恢复依据。
    for (const name of await getLiveGenerationOwners()) liveOwners.add(name)
  }
  const storedAgentConversations = normalizeAgentConversations(storedConversations, liveOwners)
  storedAgentConversations.sort((a, b) => a.createdAt - b.createdAt)
  const loadedAgentConversations = restoreAgentConversationChanges(storedAgentConversations, initialConversations, useStore.getState().agentConversations)
  lastStoredAgentConversations = storedAgentConversations
  const activeAgentConversationId = useStore.getState().activeAgentConversationId && loadedAgentConversations.some((conversation) => conversation.id === useStore.getState().activeAgentConversationId)
    ? useStore.getState().activeAgentConversationId
    : loadedAgentConversations[0]?.id ?? null
  if (loadedAgentConversations.length || initialConversations.length) {
    useStore.setState((state) => {
      const agentInputDrafts = cleanStaleAgentInputDrafts(
        normalizeAgentInputDrafts(state.agentInputDrafts, loadedAgentConversations),
        activeAgentConversationId,
      )
      return {
        agentConversations: loadedAgentConversations,
        agentConversationsLoaded: true,
        activeAgentConversationId,
        agentInputDrafts,
        ...(state.appMode === 'agent' ? restoreAgentInputDraftState(agentInputDrafts, activeAgentConversationId) : {}),
      }
    })
  } else {
    useStore.setState({ agentConversations: loadedAgentConversations, agentConversationsLoaded: true })
  }
  const shouldRewritePersistedLocalState = agentConversationMigrationPending
  agentConversationPersistenceReady = true
  agentConversationMigrationPending = false
  await flushAgentConversationsToIndexedDB()
  if (shouldRewritePersistedLocalState) {
    useStore.setState({})
  }
  const liveTaskIds = await getLiveGalleryTaskIds(storedTasks, liveOwners)
  const { tasks: markedTasks, interruptedTasks } = markInterruptedOpenAIRunningTasks(storedTasks, Date.now(), liveTaskIds)
  const interruptedTaskIds = new Set(interruptedTasks.map((task) => task.id))
  const favoriteState = useStore.getState()
  const normalizedFavorites = normalizeLoadedFavoriteState(markedTasks.map(getPersistableTask), favoriteState.favoriteCollections, favoriteState.defaultFavoriteCollectionId)
  const tasks = normalizedFavorites.tasks
  if (normalizedFavorites.collections !== favoriteState.favoriteCollections) {
    favoriteState.setFavoriteCollections(normalizedFavorites.collections)
  }
  if (normalizedFavorites.defaultFavoriteCollectionId !== favoriteState.defaultFavoriteCollectionId) {
    useStore.getState().setDefaultFavoriteCollectionId(normalizedFavorites.defaultFavoriteCollectionId)
  }
  await Promise.all(tasks
    .filter((task, index) => !liveTaskIds.has(task.id) && (task !== markedTasks[index] || interruptedTaskIds.has(task.id)))
    .map((task) => putTask(task)))
  useStore.getState().setTasks(tasks)
  showSupportPromptForExistingLocalData(tasks)
  // 客户端关闭确认用同样的判断跳过这些任务，它们重启后会继续查询结果
  for (const task of tasks) {
    if (liveTaskIds.has(task.id)) continue
    if (isFalRecoverableTask(task)) scheduleFalRecovery(task.id, 0)
    if (isCustomRecoverableTask(task)) scheduleCustomRecovery(task.id, 0)
  }

  const isReferenced = createImageReferenceCheck(useStore.getState)
  const referencedImageIds: string[] = []
  for (const id of imageIds) {
    // 网页共用 IndexedDB，另一标签可能刚存图、尚未写入任务。真正的孤图留到用户清空数据时释放。
    if (isTauri && !isReferenced(id)) await deleteStoredImageIfUnreferenced(id, isReferenced)
    if (isReferenced(id)) referencedImageIds.push(id)
  }
  void scheduleMissingThumbnailBackfill(referencedImageIds)
  // 网页版旧数据的原图和缩略图以 dataUrl 字符串保存，首屏加载后在后台逐条转成 Blob
  if (!isTauri) setTimeout(() => void migrateImagesToBlob(), 2_000)

  const state = useStore.getState()
  const persistedInputImages = state.inputImages
  const galleryInputDraft = state.galleryInputDraft
  const agentInputDrafts = state.agentInputDrafts
  const restoredInputImages: InputImage[] = []
  for (const img of persistedInputImages) {
    if (img.dataUrl) {
      restoredInputImages.push(img)
      cacheImage(img.id, img.dataUrl)
      continue
    }
    const storedImage = await getImage(img.id)
    if (storedImage?.dataUrl) {
      restoredInputImages.push({ ...img, dataUrl: storedImage.dataUrl })
      cacheImage(img.id, storedImage.dataUrl)
    }
  }
  if (restoredInputImages.length !== persistedInputImages.length || restoredInputImages.some((img, index) => img.dataUrl !== persistedInputImages[index]?.dataUrl)) {
    useStore.getState().setInputImages(restoredInputImages)
  }

  if (galleryInputDraft) {
    const restoredGalleryImages: InputImage[] = []
    for (const img of galleryInputDraft.inputImages) {
      if (img.dataUrl) {
        restoredGalleryImages.push(img)
        cacheImage(img.id, img.dataUrl)
        continue
      }
      const storedImage = await getImage(img.id)
      if (storedImage?.dataUrl) {
        restoredGalleryImages.push({ ...img, dataUrl: storedImage.dataUrl })
        cacheImage(img.id, storedImage.dataUrl)
      }
    }
    const restoredGalleryDraft: AgentInputDraft = {
      ...galleryInputDraft,
      ...updateInputDraftImages(galleryInputDraft, restoredGalleryImages),
    }
    const shouldClearMask = galleryInputDraft.maskDraft !== restoredGalleryDraft.maskDraft
    const galleryDraftsChanged =
      restoredGalleryImages.length !== galleryInputDraft.inputImages.length ||
      restoredGalleryImages.some((img, index) => img.dataUrl !== galleryInputDraft.inputImages[index]?.dataUrl) ||
      shouldClearMask
    if (galleryDraftsChanged) {
      const latestState = useStore.getState()
      const nextGalleryInputDraft = isEmptyAgentInputDraft(restoredGalleryDraft) ? null : restoredGalleryDraft
      useStore.setState({
        galleryInputDraft: nextGalleryInputDraft,
        ...(latestState.appMode === 'gallery'
          ? restoreGalleryInputDraftState(nextGalleryInputDraft)
          : {}),
      })
    }
  }

  const restoredAgentInputDrafts: Record<string, AgentInputDraft> = {}
  let agentDraftsChanged = false
  for (const [conversationId, draft] of Object.entries(agentInputDrafts)) {
    const restoredDraftImages: InputImage[] = []
    for (const img of draft.inputImages) {
      if (img.dataUrl) {
        restoredDraftImages.push(img)
        cacheImage(img.id, img.dataUrl)
        continue
      }
      const storedImage = await getImage(img.id)
      if (storedImage?.dataUrl) {
        restoredDraftImages.push({ ...img, dataUrl: storedImage.dataUrl })
        cacheImage(img.id, storedImage.dataUrl)
      }
    }

    const restoredDraft: AgentInputDraft = {
      ...draft,
      ...updateInputDraftImages(draft, restoredDraftImages),
    }
    const shouldClearMask = draft.maskDraft !== restoredDraft.maskDraft
    if (!isEmptyAgentInputDraft(restoredDraft)) restoredAgentInputDrafts[conversationId] = restoredDraft
    if (
      restoredDraftImages.length !== draft.inputImages.length ||
      restoredDraftImages.some((img, index) => img.dataUrl !== draft.inputImages[index]?.dataUrl) ||
      shouldClearMask
    ) {
      agentDraftsChanged = true
    }
  }
  if (agentDraftsChanged) {
    const latestState = useStore.getState()
    useStore.setState({
      agentInputDrafts: restoredAgentInputDrafts,
      ...(latestState.appMode === 'agent'
        ? restoreAgentInputDraftState(restoredAgentInputDrafts, latestState.activeAgentConversationId)
        : {}),
    })
  }
}

/** 按提交时的草稿和配置保存画廊任务，写盘成功后发送；草稿已改变或无法保存时保留输入。 */
export async function submitTask(options: { allowFullMask?: boolean; useCurrentApiProfileWhenReusedMissing?: boolean } = {}, submissionState = useStore.getState()) {
  const { settings, prompt, inputImages, maskDraft, params, reusedTaskApiProfileId, reusedTaskApiProfileScope, reusedTaskApiProfileName, reusedTaskApiProfileMissing, reusedTaskApiModel, showToast, setConfirmDialog } =
    submissionState

  const normalizedSettings = normalizeSettings(settings)
  let activeProfile = getActiveApiProfile(settings)
  let requestSettings = createSettingsForApiProfile(normalizedSettings, activeProfile)
  let requestScope: AppMode = 'gallery'
  if (normalizedSettings.reuseTaskApiProfileTemporarily && (reusedTaskApiProfileId || reusedTaskApiProfileMissing)) {
    const reusedProfile = getReusedTaskApiProfile(normalizedSettings, reusedTaskApiProfileId, reusedTaskApiModel, reusedTaskApiProfileScope)
    if (!reusedProfile) {
      if (!options.useCurrentApiProfileWhenReusedMissing) {
        setConfirmDialog({
          title: '找不到 API 配置',
          message: `找不到复用任务所使用的 API 配置「${reusedTaskApiProfileName || '未知配置'}」，要使用当前的 API 配置「${activeProfile.name}」提交任务吗？`,
          confirmText: '使用当前配置提交',
          cancelText: '放弃提交',
          action: () => {
            void submitTask({ ...options, useCurrentApiProfileWhenReusedMissing: true }, submissionState)
          },
        })
        return
      }
    } else {
      activeProfile = reusedProfile
      requestScope = reusedTaskApiProfileScope
      requestSettings = createSettingsForApiProfile(normalizedSettings, reusedProfile)
    }
  }

  if (validateApiProfile(activeProfile)) {
    showToast(`请先完善请求 API 配置：${validateApiProfile(activeProfile)}`, 'error')
    useStore.getState().setShowSettings(true)
    return
  }

  const grokInputError = getGrokImageInputError(activeProfile, inputImages.length, Boolean(maskDraft))
  if (grokInputError) {
    showToast(grokInputError, 'error')
    return
  }

  if (!prompt.trim()) {
    showToast('请输入提示词', 'error')
    return
  }

  const batchPrompts = normalizedSettings.showBatchPrompt && normalizedSettings.batchPromptEnabled ? splitBatchPrompts(prompt) : []
  const galleryTextToImage = !inputImages.length && !maskDraft
  const submissionError = getImageSubmissionError(params, requestSettings, batchPrompts.length || 1, galleryTextToImage)
  if (submissionError) { showToast(submissionError, 'error'); return }
  if (useStore.getState().batchProgress) {
    showToast('批量任务进行中，请等待完成或停止后再提交', 'error')
    return
  }
  // 检查通过后立即占位，避免后续 await 期间重复提交启动第二批
  const batchId = batchPrompts.length ? beginBatch(batchPrompts.length) : 0

  let orderedInputImages = inputImages
  let maskImageId: string | null = null
  let maskTargetImageId: string | null = null

  if (maskDraft) {
    try {
      orderedInputImages = orderInputImagesForMask(inputImages, maskDraft.targetImageId)
      const coverage = await validateMaskMatchesImage(maskDraft.maskDataUrl, orderedInputImages[0].dataUrl)
      if (coverage === 'full' && !options.allowFullMask) {
        setConfirmDialog({
          title: '确认编辑整张图片？',
          message: `当前遮罩覆盖了整张图片，将使用「${activeProfile.name}」提交，可能会重绘全部内容。是否继续？`,
          confirmText: '继续提交',
          tone: 'warning',
          action: () => {
            void submitTask({ ...options, allowFullMask: true }, submissionState)
          },
        })
        endBatch(batchId)
        return
      }
      maskImageId = await storeImage(maskDraft.maskDataUrl, 'mask')
      cacheImage(maskImageId, maskDraft.maskDataUrl)
      maskTargetImageId = maskDraft.targetImageId
    } catch (err) {
      if (useStore.getState().maskDraft === maskDraft && !inputImages.some((img) => img.id === maskDraft.targetImageId)) {
        useStore.getState().clearMaskDraft()
      }
      showToast(err instanceof Error ? err.message : String(err), 'error')
      endBatch(batchId)
      return
    }
  }

  // 持久化输入图片到 IndexedDB（此前只在内存缓存中）
  try {
    for (const img of orderedInputImages) {
      await storeImage(img.dataUrl)
    }
  } catch (err) {
    console.error('保存参考图失败', err)
    endBatch(batchId)
    showToast(`保存参考图失败：${err instanceof Error ? err.message : String(err)}`, 'error')
    return
  }

  const normalizedParams = normalizeParamsForSettings(params, requestSettings, { hasInputImages: orderedInputImages.length > 0, galleryTextToImage })
  const shouldUseTransparentOutput = (normalizedParams.output_format === 'png' || normalizedParams.output_format === 'webp') && normalizedParams.transparent_output
  const taskParams = shouldUseTransparentOutput
    ? getTransparentRequestParams(normalizedParams)
    : { ...normalizedParams, transparent_output: false }
  const normalizedParamPatch = getChangedParams(params, taskParams)
  let draftParams = params
  // Grok 只使用原生比例，保留草稿中 GPT 的尺寸；异步准备不能改写用户的新草稿。
  if (activeProfile.provider === 'grok') delete normalizedParamPatch.size
  if (Object.keys(normalizedParamPatch).length && useStore.getState().params === params && useStore.getState().settings === settings) {
    useStore.getState().setParams(normalizedParamPatch)
    draftParams = useStore.getState().params
  }

  let accepted = false
  /** 保存任务后再发起请求；写盘失败撤回新卡片，首个成功任务只清理仍属于本次提交的草稿。 */
  const startTask = async (taskPrompt: string) => {
    const transparentMeta = taskParams.transparent_output && activeProfile.transparentBackgroundMethod === 'local'
      ? createTransparentOutputMeta(taskPrompt)
      : null
    const task: TaskRecord = {
      id: genId(),
      prompt: taskPrompt,
      params: taskParams,
      apiProvider: activeProfile.provider,
      apiProfileId: activeProfile.id,
      apiConfigScope: requestScope,
      apiProfileName: activeProfile.name,
      apiMode: activeProfile.apiMode,
      apiModel: activeProfile.model,
      apiImageModel: activeProfile.apiMode === 'responses' ? activeProfile.imageGenerationModel?.trim() ?? '' : undefined,
      imageParameterMode: getImageParameterMode(activeProfile),
      inputImageIds: orderedInputImages.map((i) => i.id),
      maskTargetImageId,
      maskImageId,
      transparentOutput: transparentMeta?.transparentOutput,
      transparentPrompt: transparentMeta?.effectivePrompt,
      outputImages: [],
      status: 'running',
      error: null,
      createdAt: Date.now(),
      finishedAt: null,
      elapsed: null,
    }

    const owner = getGalleryTaskOwner()
    if (owner) task.galleryOwnerId = await owner
    useStore.getState().setTasks([task, ...useStore.getState().tasks])
    try {
      await putTask(task)
    } catch (err) {
      const current = useStore.getState()
      const staged = current.tasks.find((item) => item.id === task.id)
      current.setTasks(current.tasks.filter((item) => item.id !== task.id))
      // 收藏等操作可在首次写盘期间保存卡片，撤销这类并发写入，避免刷新后出现未发送的任务。
      if (staged && staged !== task) await dbDeleteTask(task.id)
      throw new Error(`保存任务失败：${err instanceof Error ? err.message : String(err)}`)
    }
    if (!accepted) {
      accepted = true
      const current = useStore.getState()
      const sameDraft = current.appMode === submissionState.appMode && current.prompt === prompt
        && current.params === draftParams
        && current.inputImages === inputImages && current.maskDraft === maskDraft && current.maskEditorImageId === submissionState.maskEditorImageId
        && current.reusedTaskApiProfileId === reusedTaskApiProfileId && current.reusedTaskApiProfileScope === reusedTaskApiProfileScope
        && current.reusedTaskApiProfileName === reusedTaskApiProfileName && current.reusedTaskApiProfileMissing === reusedTaskApiProfileMissing
        && current.reusedTaskApiModel === reusedTaskApiModel
      if (sameDraft) {
        if (settings.clearInputAfterSubmit) {
          current.setPrompt('')
          current.clearInputImages()
        }
        current.setReusedTaskApiProfile(null)
      }
    }
    if (batchId) batchTaskIds.add(task.id)
    // 异步调用 API
    executeTask(task.id)
    return task.id
  }

  if (batchPrompts.length) {
    useStore.getState().showToast(`已开始批量提交 ${batchPrompts.length} 条提示词`, 'success')
  } else {
    try {
      await startTask(prompt.trim())
      showToast('任务已提交', 'success')
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  if (batchPrompts.length) {
    const limit = normalizedSettings.batchPromptMode === 'queue'
      ? 1
      : normalizedSettings.batchPromptConcurrencyLimited ? normalizedSettings.batchPromptConcurrency : batchPrompts.length
    await runBatchPrompts(batchId, batchPrompts, limit, startTask)
  }
}

// 当前批量的标识，停止或结束时递增使旧批量失效；批量任务不单独弹出完成提示和失败详情
let activeBatchId = 0
const batchTaskIds = new Set<string>()

function beginBatch(total: number) {
  activeBatchId += 1
  useStore.getState().setBatchProgress({ total, started: 0, finished: 0 })
  return activeBatchId
}

function endBatch(batchId: number) {
  if (!batchId || batchId !== activeBatchId) return
  activeBatchId += 1
  // 停止后仍在运行的任务恢复单独的完成提示和失败详情
  batchTaskIds.clear()
  useStore.getState().setBatchProgress(null)
}

/** 等待任务结束（完成、失败或被删除）或批量被停止；断线待恢复的任务也视为结束，避免卡住队列 */
function waitForTaskSettled(taskId: string, isCancelled: () => boolean) {
  const isSettled = (tasks: TaskRecord[]) => isCancelled() || tasks.find((item) => item.id === taskId)?.status !== 'running'
  return new Promise<void>((resolve) => {
    if (isSettled(useStore.getState().tasks)) {
      resolve()
      return
    }
    const unsubscribe = useStore.subscribe((state) => {
      if (!isSettled(state.tasks)) return
      unsubscribe()
      resolve()
    })
  })
}

async function runBatchPrompts(batchId: number, prompts: string[], limit: number, startTask: (taskPrompt: string) => Promise<string>) {
  const isStopped = () => batchId !== activeBatchId
  const total = prompts.length
  let started = 0
  let finished = 0
  let failed = 0
  await runWithConcurrency(prompts, limit, async (taskPrompt) => {
    started += 1
    useStore.getState().setBatchProgress({ total, started, finished })
    try {
      const taskId = await startTask(taskPrompt)
      await waitForTaskSettled(taskId, isStopped)
      if (useStore.getState().tasks.find((item) => item.id === taskId)?.status === 'error') failed += 1
    } catch (err) {
      failed += 1
      console.error('批量提交任务失败', err)
    }
    finished += 1
    if (!isStopped()) useStore.getState().setBatchProgress({ total, started, finished })
  }, isStopped)
  if (isStopped()) return

  endBatch(batchId)
  const message = failed > 0 ? `批量生成完成：成功 ${total - failed} 条，失败 ${failed} 条` : `批量生成完成，共 ${total} 条`
  useStore.getState().showToast(message, failed > 0 ? 'error' : 'success')
  showTaskCompletionNotification('批量生成完成', `${message}。`)
}

/** 停止批量提交：立即结束批量状态，不再启动剩余提示词，已开始的任务继续执行 */
export function stopBatchPrompts() {
  const progress = useStore.getState().batchProgress
  if (!progress) return
  endBatch(activeBatchId)
  useStore.getState().showToast(`已停止批量提交，共提交 ${progress.started} / ${progress.total} 条，已开始的任务会继续完成`, 'info')
}

function getActiveAgentConversation(): AgentConversation {
  const state = useStore.getState()
  const existing = state.agentConversations.find((conversation) => conversation.id === state.activeAgentConversationId)
  if (existing) return existing

  const id = state.createAgentConversation()
  return useStore.getState().agentConversations.find((conversation) => conversation.id === id)!
}

function updateAgentConversation(conversationId: string, updater: (conversation: AgentConversation) => AgentConversation) {
  useStore.setState((state) => ({
    agentConversations: state.agentConversations.map((conversation) =>
      conversation.id === conversationId ? updater(conversation) : conversation,
    ),
  }))
}

function getAgentRoundControllerKey(conversationId: string, roundId: string) {
  return `${conversationId}:${roundId}`
}

function getDeletedActiveAgentTasks(conversationId: string, roundId: string, controller: AbortController) {
  return Array.from(deletedActiveAgentTasks.values())
    .filter((entry) => entry.controller === controller && entry.task.agentConversationId === conversationId && entry.task.agentRoundId === roundId)
    .map((entry) => entry.task)
}

function createAgentAbortError() {
  return new DOMException('Agent 请求已停止', 'AbortError')
}

function createAgentRecoveryPauseError() {
  const err = new Error('Agent recovery paused')
  err.name = AGENT_RECOVERY_PAUSE_ERROR
  return err
}

function isAgentRecoveryPauseError(err: unknown) {
  return err instanceof Error && err.name === AGENT_RECOVERY_PAUSE_ERROR
}

function appendAgentStoppedMessage(content: string) {
  const trimmed = content.trimEnd()
  if (!trimmed) return AGENT_STOPPED_MESSAGE
  if (trimmed.endsWith(AGENT_STOPPED_MESSAGE)) return trimmed
  return `${trimmed}\n\n${AGENT_STOPPED_MESSAGE}`
}

function markAgentRoundTasksStopped(conversationId: string, roundId: string, now = Date.now()) {
  const runningTasks = useStore.getState().tasks.filter((task) =>
    (task.status === 'running' || task.falRecoverable || task.customRecoverable) &&
    task.agentConversationId === conversationId &&
    task.agentRoundId === roundId,
  )

  for (const task of runningTasks) {
    clearFalRecoveryTimer(task.id)
    clearCustomRecoveryTimer(task.id)
    updateTaskInStore(task.id, {
      ...createTaskErrorPatch(task, AGENT_STOPPED_MESSAGE, now),
      falRecoverable: false,
      customRecoverable: false,
      elapsed: Math.max(0, now - (task.startedAt ?? task.createdAt)),
    })
  }
  return runningTasks.length > 0
}

function markAgentRoundTasksFailed(
  conversationId: string,
  roundId: string,
  error: string,
  rawResponsePayload?: string,
  shouldFailTask: (task: TaskRecord) => boolean = () => true,
  now = Date.now(),
) {
  const runningTasks = useStore.getState().tasks.filter((task) =>
    task.status === 'running' &&
    task.agentConversationId === conversationId &&
    task.agentRoundId === roundId &&
    shouldFailTask(task),
  )

  for (const task of runningTasks) {
    useStore.getState().setTaskStreamPreview(task.id)
    updateTaskInStore(task.id, {
      ...createTaskErrorPatch(task, error, now),
      ...(rawResponsePayload ? { rawResponsePayload } : {}),
      falRecoverable: false,
      customRecoverable: false,
      elapsed: Math.max(0, now - (task.startedAt ?? task.createdAt)),
    })
  }
  return runningTasks.length > 0
}

function markAgentRoundStopped(conversationId: string, roundId: string) {
  const now = Date.now()
  const stoppedTasks = markAgentRoundTasksStopped(conversationId, roundId, now)
  let stoppedRound = false
  updateAgentConversation(conversationId, (current) => {
    const round = current.rounds.find((item) => item.id === roundId)
    if (!round || round.status !== 'running') return current

    stoppedRound = true
    const existingAssistantMessage = current.messages.find((message) => message.roundId === roundId && message.role === 'assistant')
    const assistantMessageId = existingAssistantMessage?.id ?? genId()
    return {
      ...current,
      updatedAt: now,
      rounds: current.rounds.map((item) =>
        item.id === roundId
          ? {
              ...item,
              ...(assistantMessageId ? { assistantMessageId } : {}),
              status: 'error',
              error: AGENT_STOPPED_MESSAGE,
              finishedAt: now,
            }
          : item,
      ),
      messages: existingAssistantMessage
        ? current.messages.map((message) =>
            message.id === existingAssistantMessage.id
              ? { ...message, content: appendAgentStoppedMessage(message.content) }
              : message,
          )
        : [
            ...current.messages,
            {
              id: assistantMessageId,
              role: 'assistant',
              content: AGENT_STOPPED_MESSAGE,
              roundId,
              createdAt: now,
            },
          ],
    }
  })
  return stoppedRound || stoppedTasks
}

function appendAgentAssistantMessageContent(conversationId: string, messageId: string, delta: string) {
  if (!delta) return
  updateAgentConversation(conversationId, (current) => ({
    ...current,
    updatedAt: Date.now(),
    messages: current.messages.map((message) =>
      message.id === messageId
        ? { ...message, content: `${message.content}${delta}` }
        : message,
    ),
  }))
}

async function generateAgentConversationTitle(
  conversationId: string,
  prompt: string,
  inputImageIds: string[],
  requestSettings: AppSettings,
  activeProfile: ApiProfile,
  fallbackTitle: string,
) {
  useStore.setState((state) => {
    const next = { ...state.agentGeneratingTitleIds, [conversationId]: true as const }
    return { agentGeneratingTitleIds: next }
  })
  try {
    const imageDataUrls = await readAgentImageDataUrls(inputImageIds)
    const title = await callAgentConversationTitleApi({
      settings: requestSettings,
      profile: activeProfile,
      prompt,
      imageDataUrls,
    })
    if (!title || title === fallbackTitle) return

    updateAgentConversation(conversationId, (current) => {
      const firstRound = current.rounds[0]
      if (!firstRound || stripImageMentionMarkers(firstRound.prompt) !== prompt || current.title !== fallbackTitle) return current
      return { ...current, title, updatedAt: Date.now() }
    })
  } catch {
    // Title generation is best-effort; keep the local fallback title on failure.
  } finally {
    useStore.setState((state) => {
      const next = { ...state.agentGeneratingTitleIds }
      delete next[conversationId]
      return { agentGeneratingTitleIds: next }
    })
  }
}

/** 停止本页执行的 Agent 轮次；观察页提示用户到生成所在页面操作。 */
export function stopAgentResponse(conversationId = useStore.getState().activeAgentConversationId) {
  if (!conversationId) return
  const conversation = useStore.getState().agentConversations.find((item) => item.id === conversationId)
  if (!conversation) return
  const activeRunningRound = [...getActiveAgentRounds(conversation)].reverse().find((round) => round.status === 'running')
  const runningRound = activeRunningRound ?? conversation.rounds.find((round) => round.status === 'running')
  if (!runningRound) return
  if (runningRound.generationOwnerId && !isCurrentGenerationOwner(runningRound.generationOwnerId)) {
    useStore.getState().showToast('此轮正在其他页面生成，请在原页面停止', 'info')
    return
  }

  const controller = agentRoundControllers.get(getAgentRoundControllerKey(conversationId, runningRound.id))
  if (controller) {
    controller.abort()
    if (markAgentRoundStopped(conversationId, runningRound.id)) {
      useStore.getState().showToast('已停止生成', 'info')
    }
    return
  }

  markAgentRoundStopped(conversationId, runningRound.id)
  useStore.getState().showToast('已停止生成', 'info')
}

/** 保存画廊或恢复任务的最终原图，逐张验证可解码性；失败时清理此次尚未引用的图片。 */
async function storeTaskOutputImages(task: TaskRecord, images: string[]) {
  const outputIds: string[] = []
  const outputDataUrls: string[] = []
  const outputImageSizes: Array<{ width?: number; height?: number }> = []
  const transparentOriginalImageIds: string[] = []
  const storedImageIds: string[] = []

  try {
    for (const dataUrl of images) {
      let outputDataUrl = dataUrl
      if (task.transparentOutput) {
        const original = await storeImageWithSize(dataUrl, 'generated', true)
        storedImageIds.push(original.id)
        cacheImage(original.id, dataUrl)

        try {
          outputDataUrl = task.params.output_format === 'webp'
            ? await removeKeyedBackgroundFromDataUrl(dataUrl, undefined, 'webp', task.params.output_compression)
            : await removeKeyedBackgroundFromDataUrl(dataUrl)
          transparentOriginalImageIds.push(original.id)
        } catch (err) {
          console.warn('透明背景后处理失败，已回退为原始输出', err)
          outputIds.push(original.id)
          outputDataUrls.push(dataUrl)
          outputImageSizes.push(original)
          transparentOriginalImageIds.push('')
          continue
        }
      }

      const stored = await storeImageWithSize(outputDataUrl, 'generated', true)
      storedImageIds.push(stored.id)
      cacheImage(stored.id, outputDataUrl)
      outputIds.push(stored.id)
      outputDataUrls.push(outputDataUrl)
      outputImageSizes.push(stored)
    }

    return {
      outputIds,
      outputDataUrls,
      outputImageSizes,
      transparentOriginalImageIds: transparentOriginalImageIds.length ? transparentOriginalImageIds : undefined,
    }
  } catch (err) {
    await deleteUnreferencedImageIds(storedImageIds)
    throw err
  }
}

/** 只检查本次产生的候选图片，保留被任意现存任务、会话或草稿引用的原图和缩略图。 */
async function deleteUnreferencedImageIds(imageIds: Iterable<string>) {
  const isReferenced = createImageReferenceCheck(useStore.getState)
  for (const id of new Set(imageIds)) {
    if (id) await deleteStoredImageIfUnreferenced(id, isReferenced)
  }
}

async function persistTaskStreamPartialImage(taskId: string, dataUrl: string, execution?: symbol) {
  try {
    const imgId = await storeImage(dataUrl, 'generated')
    cacheImage(imgId, dataUrl)

    const latestTask = useStore.getState().tasks.find((task) => task.id === taskId)
    if (!latestTask || latestTask.status === 'done' || (execution && taskExecutions.get(taskId) !== execution)) {
      await deleteUnreferencedImageIds([imgId])
      return
    }

    const currentIds = latestTask.streamPartialImageIds || []
    if (currentIds.includes(imgId)) return
    updateTaskInStore(taskId, { streamPartialImageIds: [...currentIds, imgId] })
  } catch (err) {
    console.error(err)
  }
}

async function readAgentImageDataUrls(ids: string[]) {
  const dataUrls: string[] = []
  for (const id of ids) {
    const dataUrl = await ensureImageCached(id)
    if (dataUrl) dataUrls.push(dataUrl)
  }
  return dataUrls
}

/** 清理响应中已删除的图片并保留会话的前后差异，便于与任务删除在同一事务提交。 */
function scrubAgentOutputPayloadsForDeletedTasks(deletedTasks: TaskRecord[]) {
  const deletedByRound = new Map<string, TaskRecord[]>()
  const affectedConversationIds = new Set<string>()
  for (const task of deletedTasks) {
    if (task.sourceMode !== 'agent' || !task.agentConversationId || !task.agentRoundId) continue
    const key = getAgentRoundControllerKey(task.agentConversationId, task.agentRoundId)
    deletedByRound.set(key, [...(deletedByRound.get(key) ?? []), task])
    affectedConversationIds.add(task.agentConversationId)
  }
  if (deletedByRound.size === 0) return { updatedTasks: [], conversationChanges: [] }

  const updatedTasks: TaskRecord[] = []
  const conversationChanges: AgentConversationChange[] = []
  useStore.setState((state) => {
    const tasksByRound = new Map<string, TaskRecord[]>()
    for (const task of [...state.tasks, ...deletedTasks]) {
      if (!task.agentConversationId || !task.agentRoundId) continue
      const key = getAgentRoundControllerKey(task.agentConversationId, task.agentRoundId)
      if (!deletedByRound.has(key)) continue
      tasksByRound.set(key, [...(tasksByRound.get(key) ?? []), task])
    }
    const roundsByKey = new Map<string, AgentRound>()
    let conversationsChanged = false
    const agentConversations = state.agentConversations.map((conversation) => {
      if (!affectedConversationIds.has(conversation.id)) return conversation
      let changed = false
      const rounds = conversation.rounds.map((round) => {
        const key = getAgentRoundControllerKey(conversation.id, round.id)
        const roundDeletedTasks = deletedByRound.get(key)
        if (!roundDeletedTasks) return round
        roundsByKey.set(key, round)
        if (!round.responseOutput?.length) return round
        const responseOutput = scrubResponseOutputForDeletedAgentTasks(round, round.responseOutput, roundDeletedTasks, tasksByRound.get(key) ?? roundDeletedTasks)
        if (responseOutput === round.responseOutput) return round
        changed = true
        return { ...round, responseOutput }
      })
      if (!changed) return conversation
      conversationsChanged = true
      const updated = { ...conversation, rounds }
      conversationChanges.push({ previous: conversation, next: updated })
      return updated
    })
    const tasks = state.tasks.map((task) => {
      if (!task.agentConversationId || !task.agentRoundId) return task
      const key = getAgentRoundControllerKey(task.agentConversationId, task.agentRoundId)
      const roundDeletedTasks = deletedByRound.get(key)
      if (!roundDeletedTasks) return task
      const round = roundsByKey.get(key)
      if (!round) return task
      const scrubbed = scrubTaskRawResponsePayloadForDeletedTasks(task, round, roundDeletedTasks, tasksByRound.get(key) ?? roundDeletedTasks)
      if (scrubbed.rawResponsePayload === task.rawResponsePayload) return task
      updatedTasks.push(scrubbed)
      return scrubbed
    })
    if (!conversationsChanged && updatedTasks.length === 0) return state
    return {
      ...(conversationsChanged ? { agentConversations } : {}),
      ...(updatedTasks.length > 0 ? { tasks } : {}),
    }
  })
  return { updatedTasks, conversationChanges }
}

/** 原子提交任务删除与本页会话改动；事务失败时逐项降级，仍按差异写入会话。 */
async function persistTaskDeletionCleanup(deletedTaskIds: string[], cleanup: ReturnType<typeof scrubAgentOutputPayloadsForDeletedTasks>) {
  const tasks = cleanup.updatedTasks.map(getPersistableTask)
  const conversations = getPersistableConversationChanges(cleanup.conversationChanges)
  try {
    await commitTaskDeletion(deletedTaskIds, tasks, conversations)
  } catch (err) {
    console.warn('原子清理任务关联数据失败，改用逐项持久化', err)
    await Promise.all([
      ...deletedTaskIds.map((taskId) => dbDeleteTask(taskId)),
      ...tasks.map((task) => dbPutTask(task)),
      ...(conversations.length ? [applyAgentConversationChanges(conversations)] : []),
    ])
  }
}

function appendAgentRecoveredToolOutputs(conversationId: string, roundId: string, additions: ResponsesOutputItem[]) {
  updateAgentConversation(conversationId, (current) => ({
    ...current,
    updatedAt: Date.now(),
    rounds: current.rounds.map((round) => {
      if (round.id !== roundId) return round
      const output = round.responseOutput ?? []
      const existingOutputCallIds = getAgentFunctionOutputCallIds(output)
      const nextAdditions = additions.filter((item) => item.call_id && !existingOutputCallIds.has(item.call_id))
      return nextAdditions.length > 0
        ? { ...round, responseOutput: [...output, ...nextAdditions] }
        : round
    }),
  }))
}

/** 在恢复异步图片后接续原轮次；由接续页面取得锁后再标为运行中。 */
async function continueRecoveredAgentRound(taskId: string) {
  const state = useStore.getState()
  const task = state.tasks.find((item) => item.id === taskId)
  if (!task?.agentConversationId || !task.agentRoundId) return

  const key = getAgentRoundControllerKey(task.agentConversationId, task.agentRoundId)
  if (agentRoundControllers.has(key) || agentRecoveryContinuations.has(key)) return

  agentRecoveryContinuations.add(key)
  try {
    const owner = getGalleryTaskOwner()
    const generationOwnerId = owner ? await owner : undefined
    const latestState = useStore.getState()
    const conversation = latestState.agentConversations.find((item) => item.id === task.agentConversationId)
    const round = conversation?.rounds.find((item) => item.id === task.agentRoundId)
    if (!conversation || !round || round.status === 'done' || round.error === AGENT_STOPPED_MESSAGE) return

    const failRound = (error: string) => {
      updateAgentConversation(conversation.id, (current) => ({
        ...current,
        updatedAt: Date.now(),
        rounds: current.rounds.map((currentRound) =>
          currentRound.id === round.id
            ? { ...currentRound, status: 'error', error, finishedAt: Date.now() }
            : currentRound,
        ),
      }))
      showTaskCompletionNotification('Agent 回复失败', '请回到应用查看详情。', 'task-failure')
    }

    const recovered = createReadyAgentRecoveredToolState(round, latestState.tasks)
    if (!recovered) return

    appendAgentRecoveredToolOutputs(conversation.id, round.id, recovered.additions)
    const updatedState = useStore.getState()
    const updatedConversation = updatedState.agentConversations.find((item) => item.id === conversation.id)
    const updatedRound = updatedConversation?.rounds.find((item) => item.id === round.id)
    if (!updatedConversation || !updatedRound) return

    if (!recovered.allSuccessful) {
      failRound(getAgentRecoveredFailureError(updatedRound, updatedState.tasks))
      return
    }

    const normalizedSettings = normalizeSettings(updatedState.settings)
    const agentValidationError = getAgentProfileValidationError(normalizedSettings)
    if (agentValidationError) {
      failRound(`无法继续恢复任务：${agentValidationError.message}`)
      return
    }
    const activeProfile = getAgentTextApiProfile(normalizedSettings)
    const imageProfile = getAgentImageApiProfile(normalizedSettings)
    if (!activeProfile || !imageProfile) {
      failRound('Agent API 配置不存在，无法继续恢复任务。')
      return
    }
    const roundTasks = updatedState.tasks.filter((item) => item.agentRoundId === round.id)
    const resumeParams = roundTasks.find((item) => item.params)?.params
      ?? normalizeParamsForSettings(updatedState.params, createSettingsForApiProfile(normalizedSettings, imageProfile), { hasInputImages: round.inputImageIds.length > 0 })
    const maxToolCalls = Number.isFinite(normalizedSettings.agentMaxToolRounds)
      ? Math.max(1, Math.trunc(normalizedSettings.agentMaxToolRounds))
      : DEFAULT_AGENT_MAX_TOOL_ROUNDS
    const toolCallsUsed = getAgentRecoveredToolCallCount(updatedRound.responseOutput ?? [], roundTasks)

    updateAgentConversation(conversation.id, (current) => ({
      ...current,
      updatedAt: Date.now(),
      rounds: current.rounds.map((currentRound) =>
        currentRound.id === round.id
          ? { ...currentRound, generationOwnerId, status: 'running', error: null, finishedAt: null }
          : currentRound,
      ),
    }))

    void executeAgentRound(
      conversation.id,
      round.id,
      resumeParams,
      createSettingsForApiProfile(normalizedSettings, activeProfile),
      activeProfile,
      imageProfile,
      {
        responseOutput: updatedRound.responseOutput ?? [],
        recoveredTaskIds: recovered.recoveredTaskIds,
        toolCallsUsed,
      },
    )
  } finally {
    agentRecoveryContinuations.delete(key)
  }
}

/** 按生图配置校验参数并提交 Agent 消息；同一会话准备图片期间只接受一次提交，保存失败时保留草稿。 */
export async function submitAgentMessage() {
  const state = useStore.getState()
  const { settings, prompt, inputImages, maskDraft, params, showToast } = state
  if (state.batchProgress) {
    showToast('画廊批量任务进行中，请等待完成或回到画廊停止后再提交', 'error')
    return
  }
  const normalizedSettings = normalizeSettings(settings)

  const agentValidationError = getAgentProfileValidationError(normalizedSettings)
  if (agentValidationError) {
    showToast(`请先完善 Agent API 配置：${agentValidationError.message}`, 'error')
    state.setShowSettings(true, 'agent')
    return
  }

  const activeProfile = getAgentTextApiProfile(normalizedSettings)!
  const imageProfile = getAgentImageApiProfile(normalizedSettings)!
  const sizeError = getSitePixelSizeError(params, imageProfile)
  if (sizeError) { showToast(sizeError, 'error'); return }
  const grokInputError = getGrokImageInputError(imageProfile, inputImages.length, Boolean(maskDraft))
  if (grokInputError) {
    showToast(grokInputError, 'error')
    return
  }

  const trimmedPrompt = prompt.trim()
  if (!trimmedPrompt) {
    showToast('请输入消息', 'error')
    return
  }

  const imageRequestSettings = createSettingsForApiProfile(normalizedSettings, imageProfile)
  const imageParams = getAgentImageParams(params, imageProfile)
  const parameterError = getImageSubmissionError(imageParams, imageRequestSettings)
  if (parameterError) {
    showToast(parameterError, 'error')
    return
  }
  const conversation = getActiveAgentConversation()
  if (preparingAgentConversations.has(conversation.id) || conversation.rounds.some((round) => round.status === 'running')) {
    showToast('请等待生成完成，或先停止生成', 'info')
    return
  }

  let orderedInputImages = inputImages
  let maskImageId: string | null = null
  let maskTargetImageId: string | null = null

  preparingAgentConversations.add(conversation.id)
  let generationOwnerId: string | undefined
  try {
    const owner = getGalleryTaskOwner()
    if (owner) generationOwnerId = await owner
    if (maskDraft) {
      orderedInputImages = orderInputImagesForMask(inputImages, maskDraft.targetImageId)
      await validateMaskMatchesImage(maskDraft.maskDataUrl, orderedInputImages[0].dataUrl)
      maskImageId = await storeImage(maskDraft.maskDataUrl, 'mask')
      cacheImage(maskImageId, maskDraft.maskDataUrl)
      maskTargetImageId = maskDraft.targetImageId
    }
    for (const image of orderedInputImages) {
      await storeImage(image.dataUrl)
    }
  } catch (err) {
    if (maskDraft && !inputImages.some((img) => img.id === maskDraft.targetImageId) && useStore.getState().activeAgentConversationId === conversation.id) {
      state.clearMaskDraft()
    }
    showToast(err instanceof Error ? err.message : String(err), 'error')
    return
  } finally {
    preparingAgentConversations.delete(conversation.id)
  }

  const inputImageIds = uniqueIds(orderedInputImages.map((image) => image.id))

  const requestSettings = createSettingsForApiProfile(normalizedSettings, activeProfile)
  const now = Date.now()
  const editingRound = state.agentEditingRoundId
    ? conversation.rounds.find((item) => item.id === state.agentEditingRoundId) ?? null
    : null
  const editingRoundAssistantMessage = editingRound?.assistantMessageId
    ? conversation.messages.find((message) => message.id === editingRound.assistantMessageId) ?? null
    : conversation.messages.find((message) => message.roundId === editingRound?.id && message.role === 'assistant') ?? null
  const editingRoundHasAssistantMessage = Boolean(editingRoundAssistantMessage)
  const editingRoundHasErrorAssistantMessage = Boolean(
    editingRound?.status === 'error' && editingRoundAssistantMessage?.content.startsWith('请求失败：'),
  )
  const editingRoundHasChildren = editingRound
    ? conversation.rounds.some((round) => (round.parentRoundId ?? null) === editingRound.id)
    : false
  // 部分失败也可能已经保存图片。编辑这类轮次时创建分支，保留原回复的图片引用。
  const editingRoundHasSavedImages = editingRound && hasSavedAgentRoundImages(editingRound, state.tasks)
  const shouldAppendToEditingRound = Boolean(
    editingRound && !editingRoundHasChildren && !editingRoundHasSavedImages && (!editingRoundHasAssistantMessage || editingRoundHasErrorAssistantMessage),
  )
  const roundId = shouldAppendToEditingRound && editingRound ? editingRound.id : genId()
  const userMessageId = shouldAppendToEditingRound && editingRound ? editingRound.userMessageId : genId()
  const activeRounds = getActiveAgentRounds(conversation)
  const activeLeafId = activeRounds[activeRounds.length - 1]?.id ?? null
  const parentRoundId = editingRound ? editingRound.parentRoundId ?? null : activeLeafId
  const parentPath = parentRoundId ? getAgentRoundPath(conversation, parentRoundId) : []
  const normalizedParams = normalizeParamsForSettings(imageParams, imageRequestSettings, { hasInputImages: inputImageIds.length > 0 })
  const round: AgentRound = {
    id: roundId,
    generationOwnerId,
    index: shouldAppendToEditingRound && editingRound ? editingRound.index : parentPath.length + 1,
    parentRoundId,
    ...(editingRoundHasErrorAssistantMessage && editingRoundAssistantMessage ? { assistantMessageId: editingRoundAssistantMessage.id } : {}),
    userMessageId,
    prompt: trimmedPrompt,
    inputImageIds,
    maskTargetImageId,
    maskImageId,
    outputTaskIds: [],
    status: 'running',
    error: null,
    createdAt: now,
    finishedAt: null,
  }
  const userMessage: AgentMessage = {
    id: userMessageId,
    role: 'user',
    content: trimmedPrompt,
    roundId,
    inputImageIds,
    maskTargetImageId,
    maskImageId,
    createdAt: now,
  }

  let fallbackTitle: string | null = null
  updateAgentConversation(conversation.id, (current) => {
    const nextTitle = current.rounds.length === 0 ? createAgentConversationTitle(stripImageMentionMarkers(trimmedPrompt), current.title) : current.title
    if (current.rounds.length === 0) fallbackTitle = nextTitle
    const messages = shouldAppendToEditingRound
      ? current.messages.some((message) => message.id === userMessageId)
        ? current.messages.map((message) => {
            if (message.id === userMessageId) return userMessage
            if (editingRoundHasErrorAssistantMessage && message.id === editingRoundAssistantMessage?.id) {
              return { ...message, content: '', outputTaskIds: [] }
            }
            return message
          })
        : [...current.messages, userMessage]
      : [...current.messages, userMessage]

    return {
      ...current,
      title: nextTitle,
      activeRoundId: roundId,
      updatedAt: now,
      rounds: shouldAppendToEditingRound
        ? current.rounds.map((item) => item.id === roundId ? round : item)
        : [...current.rounds, round],
      messages,
    }
  })

  state.setPrompt('')
  state.clearInputImages()
  state.clearMaskDraft()
  state.setAgentEditingRoundId(null)

  if (fallbackTitle) {
    void generateAgentConversationTitle(conversation.id, stripImageMentionMarkers(trimmedPrompt), inputImageIds, requestSettings, activeProfile, fallbackTitle)
  }

  void executeAgentRound(conversation.id, roundId, normalizedParams, requestSettings, activeProfile, imageProfile)
}

/** 按当前生图配置校验并重新生成指定轮次，保留已保存原图；未知图片经用户再次确认才重发。 */
export async function regenerateAgentAssistantMessage(conversationId: string, roundId: string, confirmUnknown = false) {
  const owner = getGalleryTaskOwner()
  const generationOwnerId = owner ? await owner : undefined
  const state = useStore.getState()
  const { settings, params, showToast } = state
  const normalizedSettings = normalizeSettings(settings)

  const agentValidationError = getAgentProfileValidationError(normalizedSettings)
  if (agentValidationError) {
    showToast(`请先完善 Agent API 配置：${agentValidationError.message}`, 'error')
    state.setShowSettings(true, 'agent')
    return
  }

  const activeProfile = getAgentTextApiProfile(normalizedSettings)!
  const imageProfile = getAgentImageApiProfile(normalizedSettings)!
  const sizeError = getSitePixelSizeError(params, imageProfile)
  if (sizeError) { showToast(sizeError, 'error'); return }

  const conversation = state.agentConversations.find((item) => item.id === conversationId)
  const sourceRound = conversation?.rounds.find((item) => item.id === roundId) ?? null
  const sourceUserMessage = sourceRound
    ? conversation?.messages.find((message) => message.id === sourceRound.userMessageId) ?? null
    : null
  if (!conversation || !sourceRound || !sourceUserMessage) {
    showToast('找不到要重新生成的 Agent 消息', 'error')
    return
  }

  if (preparingAgentConversations.has(conversationId) || conversation.rounds.some((round) => round.status === 'running')) {
    showToast('请等待生成完成，或先停止生成', 'info')
    return
  }

  if (!confirmUnknown && state.tasks.some((task) =>
    (sourceRound.outputTaskIds.includes(task.id) || (task.agentConversationId === conversationId && task.agentRoundId === roundId)) &&
    getTaskOutputSlots(task).some((slot) => isTaskOutputResultUnknown(task, slot)),
  )) {
    state.setConfirmDialog({
      title: '确认重新生成本轮？',
      message: '本轮有图片请求已经发送，最终结果待确认。重新生成可能再次计费，已保存的图片会保留。',
      confirmText: '确认重新生成', cancelText: '暂不重试',
      action: () => { void regenerateAgentAssistantMessage(conversationId, roundId, true) },
    })
    return
  }
  const inputImageIds = uniqueIds(sourceRound.inputImageIds)
  const requestSettings = createSettingsForApiProfile(normalizedSettings, activeProfile)
  const imageRequestSettings = createSettingsForApiProfile(normalizedSettings, imageProfile)
  const imageParams = getAgentImageParams(params, imageProfile)
  const parameterError = getImageSubmissionError(imageParams, imageRequestSettings)
  if (parameterError) {
    showToast(parameterError, 'error')
    return
  }
  const normalizedParams = normalizeParamsForSettings(imageParams, imageRequestSettings, { hasInputImages: inputImageIds.length > 0 })
  const now = Date.now()
  if (sourceRound.status === 'error' && !hasSavedAgentRoundImages(sourceRound, state.tasks)) {
    const assistantMessageId = sourceRound.assistantMessageId
      ?? conversation.messages.find((message) => message.roundId === sourceRound.id && message.role === 'assistant')?.id
    updateAgentConversation(conversationId, (current) => ({
      ...current,
      activeRoundId: sourceRound.id,
      updatedAt: now,
      rounds: current.rounds.map((round) =>
        round.id === sourceRound.id
          ? {
              ...round,
              outputTaskIds: [],
              generationOwnerId,
              responseId: undefined,
              responseOutput: undefined,
              status: 'running',
              error: null,
              finishedAt: null,
            }
          : round,
      ),
      messages: assistantMessageId
        ? current.messages.map((message) =>
            message.id === assistantMessageId ? { ...message, content: '', outputTaskIds: [] } : message,
          )
        : current.messages,
    }))
    state.setAgentEditingRoundId(null)
    void executeAgentRound(conversationId, sourceRound.id, normalizedParams, requestSettings, activeProfile, imageProfile)
    return
  }

  const newRoundId = genId()
  const newUserMessageId = genId()
  const newRound: AgentRound = {
    id: newRoundId,
    generationOwnerId,
    index: sourceRound.index,
    parentRoundId: sourceRound.parentRoundId ?? null,
    userMessageId: newUserMessageId,
    prompt: sourceRound.prompt || sourceUserMessage.content.trim(),
    inputImageIds,
    maskTargetImageId: sourceRound.maskTargetImageId ?? sourceUserMessage.maskTargetImageId ?? null,
    maskImageId: sourceRound.maskImageId ?? sourceUserMessage.maskImageId ?? null,
    outputTaskIds: [],
    status: 'running',
    error: null,
    createdAt: now,
    finishedAt: null,
  }
  const newUserMessage: AgentMessage = {
    id: newUserMessageId,
    role: 'user',
    content: sourceUserMessage.content,
    roundId: newRoundId,
    inputImageIds,
    maskTargetImageId: sourceRound.maskTargetImageId ?? sourceUserMessage.maskTargetImageId ?? null,
    maskImageId: sourceRound.maskImageId ?? sourceUserMessage.maskImageId ?? null,
    createdAt: now,
  }

  updateAgentConversation(conversationId, (current) => ({
    ...current,
    activeRoundId: newRoundId,
    updatedAt: now,
    rounds: [...current.rounds, newRound],
    messages: [...current.messages, newUserMessage],
  }))
  state.setAgentEditingRoundId(null)
  void executeAgentRound(conversationId, newRoundId, normalizedParams, requestSettings, activeProfile, imageProfile)
}

/** 执行 Agent 轮次并保存图片；按本轮任务去重重放事件，取消后的旧请求不能覆盖重试中的轮次。 */
async function executeAgentRound(
  conversationId: string,
  roundId: string,
  params: TaskParams,
  requestSettings: AppSettings,
  activeProfile: ApiProfile,
  imageProfile: ApiProfile,
  resume?: { responseOutput: ResponsesOutputItem[]; recoveredTaskIds: string[]; toolCallsUsed: number },
) {
  const startedAt = Date.now()
  const controller = new AbortController()
  const controllerKey = getAgentRoundControllerKey(conversationId, roundId)
  agentRoundControllers.set(controllerKey, controller)
  let accumulatedText = ''
  try {
    const latestState = useStore.getState()
    const conversation = latestState.agentConversations.find((item) => item.id === conversationId)
    if (!conversation) return
    const round = conversation.rounds.find((item) => item.id === roundId)
    const userMessage = round ? conversation.messages.find((message) => message.id === round.userMessageId) : null
    if (!round || !userMessage) return
    const maskDataUrl = round.maskImageId ? await ensureImageCached(round.maskImageId) : undefined
    if (round.maskImageId && !maskDataUrl) throw new Error('遮罩图片已不存在')

    const apiInput = await buildAgentApiInput({
      conversation,
      currentRound: round,
      tasks: latestState.tasks,
      loadImage: ensureImageCached,
    })
    if (controller.signal.aborted) throw createAgentAbortError()
    const existingAssistantMessage = round.assistantMessageId
      ? conversation.messages.find((message) => message.id === round.assistantMessageId) ?? null
      : conversation.messages.find((message) => message.roundId === roundId && message.role === 'assistant') ?? null
    const assistantMessageId = existingAssistantMessage?.id ?? genId()
    const resumedAssistantContent = resume ? existingAssistantMessage?.content.trim() ?? '' : ''
    const shouldStreamAssistantMessage = activeProfile.streamImages === true
    const imageRequestSettings = createSettingsForApiProfile(requestSettings, imageProfile)
    const imageParams = normalizeParamsForSettings(params, imageRequestSettings, { hasInputImages: round.inputImageIds.length > 0 })
    const streamingTaskIds: string[] = resume ? [...round.outputTaskIds] : []
    const taskIdByToolCallId = new Map<string, string>()
    const taskByToolCallId = new Map<string, TaskRecord>()
    // 断线恢复只接续本轮已关联的任务，兼容缺少归属字段的旧记录。
    if (resume) {
      const attached = new Set(round.outputTaskIds)
      for (const task of latestState.tasks) {
        if (!task.agentToolCallId || !attached.has(task.id)) continue
        if (task.agentConversationId && task.agentConversationId !== conversationId) continue
        if (task.agentRoundId && task.agentRoundId !== roundId) continue
        taskIdByToolCallId.set(task.agentToolCallId, task.id)
        taskByToolCallId.set(task.agentToolCallId, task)
      }
    }

    const getDeletedAgentTasks = () => {
      const deletedTasks = getDeletedActiveAgentTasks(conversationId, roundId, controller)
      const deletedTaskIds = new Set(deletedTasks.map((task) => task.id))
      const currentTaskIds = new Set(useStore.getState().tasks.map((task) => task.id))
      for (const [toolCallId, taskId] of taskIdByToolCallId) {
        const task = taskByToolCallId.get(toolCallId)
        if (task && !currentTaskIds.has(taskId) && !deletedTaskIds.has(taskId)) deletedTasks.push(task)
      }
      return deletedTasks
    }
    const getLatestRound = () => useStore.getState().agentConversations
      .find((item) => item.id === conversationId)
      ?.rounds.find((item) => item.id === roundId)

    const attachTaskToAgentRound = (taskId: string) => {
      if (streamingTaskIds.includes(taskId)) return
      streamingTaskIds.push(taskId)
      updateAgentConversation(conversationId, (current) => ({
        ...current,
        updatedAt: Date.now(),
        rounds: current.rounds.map((item) =>
          item.id === roundId
            ? { ...item, outputTaskIds: item.outputTaskIds.includes(taskId) ? item.outputTaskIds : [...item.outputTaskIds, taskId] }
            : item,
        ),
        messages: current.messages.map((message) =>
          message.id === assistantMessageId
            ? { ...message, outputTaskIds: [...new Set([...(message.outputTaskIds ?? []), taskId])] }
            : message,
        ),
      }))
    }

    /** 用本轮工具编号创建或复用图片卡片并保存参数，不同会话及轮次可独立使用相同编号。 */
    const ensureStreamingAgentTask = async (
      toolCallId: string,
      taskPrompt = '',
      inputImageIds = round.inputImageIds ?? [],
      options: { createdAt?: number; agentBatchCallId?: string; agentBatchItemId?: string; maskTargetImageId?: string | null; maskImageId?: string | null; taskParams?: TaskParams } = {},
    ) => {
      if (controller.signal.aborted) throw createAgentAbortError()
      const existingTaskId = taskIdByToolCallId.get(toolCallId)
      if (existingTaskId) return existingTaskId

      const task: TaskRecord = {
        id: genId(),
        prompt: taskPrompt,
        params: options.taskParams ?? { ...imageParams, n: 1 },
        apiProvider: imageProfile.provider,
        apiProfileId: imageProfile.id,
        apiConfigScope: 'agent',
        apiProfileName: imageProfile.name,
        apiMode: imageProfile.apiMode,
        apiModel: imageProfile.model,
        apiImageModel: imageProfile.apiMode === 'responses' ? imageProfile.imageGenerationModel?.trim() ?? '' : undefined,
        imageParameterMode: getImageParameterMode(imageProfile),
        inputImageIds,
        maskTargetImageId: options.maskTargetImageId !== undefined ? options.maskTargetImageId : round.maskTargetImageId ?? null,
        maskImageId: options.maskImageId !== undefined ? options.maskImageId : round.maskImageId ?? null,
        outputImages: [],
        status: 'running',
        error: null,
        createdAt: options.createdAt ?? Date.now(),
        finishedAt: null,
        elapsed: null,
        sourceMode: 'agent',
        galleryOwnerId: round.generationOwnerId,
        agentConversationId: conversationId,
        agentRoundId: roundId,
        agentMessageId: assistantMessageId,
        agentToolCallId: toolCallId,
        ...(options.agentBatchCallId ? { agentBatchCallId: options.agentBatchCallId } : {}),
        ...(options.agentBatchItemId ? { agentBatchItemId: options.agentBatchItemId } : {}),
        ...(options.agentBatchItemId && IS_SITE_MODE && imageProfile.provider === 'openai'
          ? { imageRequests: [{ state: 'queued', queuedAt: options.createdAt ?? Date.now() }] }
          : {}),
      }

      taskIdByToolCallId.set(toolCallId, task.id)
      taskByToolCallId.set(toolCallId, task)
      useStore.getState().setTasks([task, ...useStore.getState().tasks])
      attachTaskToAgentRound(task.id)
      await putTask(task)
      return task.id
    }

    /** 验证原图并等待任务引用写入，再发布完成状态；删除时清理孤图，存储失败保留可恢复的原图。 */
    const completeAgentImageTask = async (image: AgentApiResultImage, rawResponsePayload?: string) => {
      const toolCallId = image.toolCallId ?? genId()
      const taskId = await ensureStreamingAgentTask(toolCallId)
      const latestTask = useStore.getState().tasks.find((task) => task.id === taskId)
      if (latestTask?.status === 'done' && latestTask.outputImages.length > 0) return { taskId, committed: true }
      if (latestTask?.status !== 'running') return { taskId, committed: false }

      const stored = await storeImageWithSize(image.dataUrl, 'generated', true)
      cacheImage(stored.id, image.dataUrl)
      const size = await readImageDimensions(image.dataUrl, stored)
      const actualParams = deriveAgentImageActualParams(image.actualParams, size)
      const imagePatch = {
        outputImages: [stored.id],
        actualParams,
        actualParamsByImage: { [stored.id]: actualParams },
        revisedPromptByImage: image.revisedPrompt ? { [stored.id]: image.revisedPrompt } : undefined,
        rawResponsePayload,
        agentToolAction: image.action,
      }
      let current = useStore.getState().tasks.find((task) => task.id === taskId)
      while (current?.status === 'running' && !controller.signal.aborted) {
        const now = Date.now()
        const slot = current.imageRequests?.[0]
        const done: TaskRecord = {
          ...current, ...imagePatch, ...createTaskDonePatch(current, now),
          prompt: image.revisedPrompt ?? current.prompt,
          ...(slot ? { imageRequests: [{ ...slot, state: 'saved', savedAt: now }] } : {}),
        }
        try {
          await putTask(done)
        } catch {
          const error = '图片已返回，但本地任务记录保存失败；请检查存储空间，勿直接重新生成以免重复计费'
          const latest = useStore.getState().tasks.find((task) => task.id === taskId)
          if (latest?.status === 'running' && !controller.signal.aborted) {
            // 仍让用户能从卡片取回完整原图；保存故障不触发新的生成请求。
            await updateTaskInStore(taskId, { ...imagePatch, ...createTaskErrorPatch(latest, error, now),
              ...(slot ? { imageRequests: [{ ...slot, state: 'unknown' }] } : {}),
            }).catch(() => {})
            throw new Error(error)
          }
          current = latest
          break
        }
        const state = useStore.getState()
        const latest = state.tasks.find((task) => task.id === taskId)
        // 写盘期间的收藏、预览等变更需合入最终任务；删除或停止后不得复活。
        if (latest !== current || controller.signal.aborted) {
          current = latest
          continue
        }
        const tasks = state.tasks.map((task) => task.id === taskId ? done : task)
        state.setTasks(tasks)
        maybeOpenSupportPrompt(state.tasks, tasks, taskId)
        state.setTaskStreamPreview(taskId)
        return { taskId, committed: true }
      }
      await deleteUnreferencedImageIds([stored.id])
      if (controller.signal.aborted) throw createAgentAbortError()
      return { taskId, committed: current?.status === 'done' && current.outputImages.includes(stored.id) }
    }

    /** 结束失败图片卡片；已尝试发送却因传输中断而缺少终态时，记录结果待确认。 */
    const failAgentImageTask = (toolCallId: string, error: string, rawResponsePayload?: string, resultUnknown = false) => {
      const taskId = taskIdByToolCallId.get(toolCallId)
      if (!taskId) return
      const latestTask = useStore.getState().tasks.find((task) => task.id === taskId)
      if (!latestTask || latestTask.status !== 'running') return
      const slot = latestTask.imageRequests?.[0]
      const unknown = resultUnknown && slot?.state === 'running'

      useStore.getState().setTaskStreamPreview(taskId)
      updateTaskInStore(taskId, {
        ...createTaskErrorPatch(latestTask, unknown ? `图片请求已发送，结果待确认。${error}` : error, Date.now()),
        ...(slot ? { imageRequests: [{ ...slot, state: unknown ? 'unknown' : 'failed' }] } : {}),
        rawResponsePayload,
        falRecoverable: false,
        customRecoverable: false,
      })
    }

    /** 保存可恢复任务的断线状态；同批其他图片仍在运行时，延后启动轮询以免提前续跑轮次。 */
    const pauseAgentImageTaskForRecovery = (toolCallId: string, err: unknown, startPolling = true) => {
      const taskId = taskIdByToolCallId.get(toolCallId)
      if (!taskId || !isNetworkRecoverableError(err)) return false
      const latestTask = useStore.getState().tasks.find((task) => task.id === taskId)
      if (!latestTask || latestTask.status !== 'running') return false

      if (latestTask.apiProvider === 'fal' && latestTask.falRequestId && latestTask.falEndpoint) {
        useStore.getState().setTaskStreamPreview(taskId)
        updateTaskInStore(taskId, {
          ...createTaskErrorPatch(latestTask, '与 fal.ai 的连接已断开，之后会继续查询任务结果。', Date.now()),
          falRecoverable: true,
        })
        if (startPolling) scheduleFalRecovery(taskId)
        return true
      }

      if (latestTask.customTaskId) {
        useStore.getState().setTaskStreamPreview(taskId)
        updateTaskInStore(taskId, {
          ...createTaskErrorPatch(latestTask, '与自定义异步任务的连接已断开，之后会继续查询任务结果。', Date.now()),
          customRecoverable: true,
        })
        if (startPolling) scheduleCustomRecovery(taskId)
        return true
      }

      return false
    }

    // 同步接口也可能先交付工具调用；有助手消息才能在请求继续时展示它的图片卡片。
    updateAgentConversation(conversationId, (current) => ({
      ...current,
      updatedAt: Date.now(),
      rounds: current.rounds.map((item) =>
        item.id === roundId ? { ...item, assistantMessageId } : item,
      ),
      messages: current.messages.some((message) => message.id === assistantMessageId)
        ? current.messages.map((message) => message.id === assistantMessageId
          ? resume
            ? { ...message, outputTaskIds: [...new Set([...(message.outputTaskIds ?? []), ...round.outputTaskIds])] }
            : { ...message, createdAt: startedAt, content: '', outputTaskIds: [] }
          : message)
        : [
            ...current.messages,
            {
              id: assistantMessageId,
              role: 'assistant',
              content: '',
              roundId,
              createdAt: startedAt,
            },
          ],
    }))
    const maxToolCalls = Number.isFinite(requestSettings.agentMaxToolRounds)
      ? Math.max(1, Math.trunc(requestSettings.agentMaxToolRounds))
      : DEFAULT_AGENT_MAX_TOOL_ROUNDS
    let accumulatedOutputItems: ResponsesOutputItem[] = resume?.responseOutput ?? []
    const handledImageCallIds = getAgentFunctionOutputCallIds(accumulatedOutputItems)
    accumulatedText = resumedAssistantContent
    const textSegments: string[] = resumedAssistantContent ? [resumedAssistantContent] : []
    let lastResponseId: string | undefined = round.responseId
    let toolCallsUsed = resume?.toolCallsUsed ?? 0
    let apiInputForTurn = apiInput
    if (resume) {
      const resumeState = useStore.getState()
      apiInputForTurn = await buildAgentContinuationInput({
        baseInput: apiInput,
        currentRound: round,
        tasks: resumeState.tasks,
        currentRoundOutput: accumulatedOutputItems,
        batchTaskIds: resume.recoveredTaskIds,
        toolCallsUsed,
        maxToolCalls,
        loadImage: ensureImageCached,
      })
    }
    let reachedToolLimit = resume ? toolCallsUsed >= maxToolCalls : false
    let pendingToolTextSeparator = false

    const roundPath = getAgentRoundPath(conversation, roundId)
    const userReferenceIds = uniqueIds(extractAgentReferenceIds(replaceAgentPromptImageReferencesForApi(userMessage.content, round, roundPath, latestState.tasks)))
    const maskTargetIndex = round.maskTargetImageId ? round.inputImageIds.indexOf(round.maskTargetImageId) : -1
    const maskReferenceIds = maskDataUrl && maskTargetIndex >= 0 ? [getAgentCurrentReferenceId(round, maskTargetIndex)] : []
    const requestedReferenceIds = userReferenceIds.length
      ? userReferenceIds
      : round.inputImageIds.map((_, index) => getAgentCurrentReferenceId(round, index))
    const selectedReferenceIds = uniqueIds([...maskReferenceIds, ...requestedReferenceIds])

    /** 核对当前分支中的引用与本地图片，保持编号、文件与任务记录顺序一致；缺失项返回给工具单独报错。 */
    const resolveReferenceImages = async (referenceIds: string[]) => {
      const matched: Array<{ refId: string; imageId: string; dataUrl: string }> = []
      const missing: string[] = []
      const current = useStore.getState()
      const latest = current.agentConversations.find((item) => item.id === conversationId)
      const imageByRef = new Map<string, string>()
      for (const source of latest ? getAgentRoundPath(latest, roundId) : []) {
        source.inputImageIds.forEach((id, index) => imageByRef.set(getAgentCurrentReferenceId(source, index), id))
        collectAgentRoundOutputImageSlots(source, current.tasks).forEach((id, index) => {
          if (id) imageByRef.set(getAgentGeneratedImageReferenceId(source, index), id)
        })
      }
      for (const refId of referenceIds) {
        const imageId = imageByRef.get(refId)
        const dataUrl = imageId ? await ensureImageCached(imageId) : null
        if (!imageId || !dataUrl) {
          missing.push(refId)
          continue
        }
        matched.push({ refId, imageId, dataUrl })
      }
      // 遮罩只作用于对应主图，文件、工具引用编号和任务历史必须同步调到首位。
      const target = maskDataUrl ? matched.findIndex((entry) => entry.imageId === round.maskTargetImageId) : -1
      if (target > 0) matched.unshift(...matched.splice(target, 1))
      return {
        dataUrls: matched.map((entry) => entry.dataUrl), imageIds: matched.map((entry) => entry.imageId),
        referenceIds: matched.map((entry) => entry.refId), maskDataUrl: target >= 0 ? maskDataUrl : undefined, missing,
      }
    }

    /** 优先采用工具逐项指定的引用；缺省时按调用方允许的范围回填，保留用户提及或上传的顺序。 */
    const getToolReferenceIds = (prompt: string, fallbackIds: string[]) => {
      const itemRefs = uniqueIds(extractAgentReferenceIds(replaceAgentPromptImageReferencesForApi(prompt, round, roundPath, useStore.getState().tasks)))
      return itemRefs.length ? itemRefs : fallbackIds
    }

    const parseSingleImageCallArguments = (args: string): { id: string; prompt: string } | null => {
      try {
        const parsed = JSON.parse(args) as Record<string, unknown>
        const prompt = typeof parsed.prompt === 'string' ? parsed.prompt.trim() : ''
        if (!prompt) return null
        const id = typeof parsed.id === 'string' && parsed.id.trim() ? parsed.id.trim() : 'image'
        return { id, prompt }
      } catch {
        return null
      }
    }

    /** 同步 Agent 单图队列状态；已入队卡片只有在网关明确拒收并退回队列后，才能从运行恢复为未发送。 */
    const updateAgentImageQueueState = (taskId: string, state: 'queued' | 'running' | 'finished', position: number) => {
      if (controller.signal.aborted) return
      const task = useStore.getState().tasks.find((task) => task.id === taskId)
      if (task?.status !== 'running') return
      const slot = task.imageRequests?.[0]
      const requeued = state === 'queued' && slot?.state === 'running'
      updateTaskInStore(taskId, {
        generationProgress: state === 'finished' ? undefined : { state, requestIndex: 0, queuePosition: position },
        ...(state === 'running' ? { startedAt: Date.now() } : {}),
        ...(requeued ? { imageRequests: [{ state: 'queued', queuedAt: Date.now() }] } : {}),
      })
    }

    /** 调用混合模式单图接口；批次项使用对应的并发额度，出队前检查卡片是否仍存在。 */
    const callHybridImageApiSingle = async (opts: {
      taskId: string
      agentBatch?: boolean
      accountQuota?: ImageQueueQuota
      commitImage?: (image: AgentApiResultImage, rawResponsePayload?: string) => Promise<boolean>
      beforeStart?: () => Promise<void>
      prompt: string
      referenceImageDataUrls: string[]
      maskDataUrl?: string
      taskParams: TaskParams
      signal: AbortSignal
      onPartialImage?: (event: { image: string; partialImageIndex?: number }) => void | Promise<void>
    }) => {
      /** 为逐项和整包结果保留相同的成图参数与不含图片内容的响应摘要。 */
      const getBatchResult = (result: CallApiResult) => {
        const dataUrl = result.images[0]
        return {
          image: dataUrl ? {
            dataUrl,
            actualParams: result.actualParamsList?.[0] ?? result.actualParams,
            revisedPrompt: result.revisedPrompts?.[0] ?? opts.prompt,
          } satisfies AgentApiResultImage : null,
          error: result.failedRequests?.[0]?.error ?? (dataUrl ? null : '接口未返回图片数据'),
          rawResponsePayload: JSON.stringify({
            imageCount: result.images.length,
            actualParams: result.actualParams,
            actualParamsList: result.actualParamsList,
            revisedPrompts: result.revisedPrompts,
            rawImageUrls: result.rawImageUrls,
            failedRequests: result.failedRequests,
          }, null, 2),
        }
      }
      const commitImage = opts.commitImage
      const result = await callImageApi({
        settings: imageRequestSettings,
        agentBatch: opts.agentBatch,
        accountQuota: opts.accountQuota,
        commitBatchResult: commitImage && imageProfile.provider === 'openai' ? async (result) => {
          const { image, rawResponsePayload } = getBatchResult(result)
          return image ? commitImage(image, rawResponsePayload) : false
        } : undefined,
        beforeStart: opts.beforeStart,
        signal: opts.signal,
        isCancelled: () => opts.signal.aborted || !useStore.getState().tasks.some((task) => task.id === opts.taskId),
        onRequestState: (event) => updateAgentImageQueueState(opts.taskId, event.state, event.position),
        prompt: replaceImageMentionsForApi(opts.prompt, opts.referenceImageDataUrls.length),
        params: opts.taskParams,
        inputImageDataUrls: opts.referenceImageDataUrls,
        maskDataUrl: opts.maskDataUrl,
        skipCodexCliSizePrompt: true,
        onPartialImage: opts.onPartialImage
          ? (partial) => {
              void opts.onPartialImage?.({ image: partial.image, partialImageIndex: partial.partialImageIndex ?? partial.requestIndex })
            }
          : undefined,
        onFalRequestEnqueued: (request) => {
          updateTaskInStore(opts.taskId, {
            falRequestId: request.requestId,
            falEndpoint: request.endpoint,
            falRecoverable: false,
          })
        },
        onCustomTaskEnqueued: (request) => {
          updateTaskInStore(opts.taskId, {
            customTaskId: request.taskId,
            customRecoverable: false,
          })
        },
      })
      if (opts.signal.aborted) throw createAgentAbortError()
      return getBatchResult(result)
    }

    /** 执行混合模式单图工具；已删除卡片的取消结果不写入模型的工具输出。 */
    const executeSingleImageFunctionCall = async (functionCallItem: ResponsesOutputItem, useSelectedReference: boolean): Promise<string | null> => {
      const callId = functionCallItem.call_id ?? ''
      const item = parseSingleImageCallArguments(functionCallItem.arguments ?? '')
      if (!item) return JSON.stringify({ error: 'Invalid or empty image arguments' })

      const referenceIds = getToolReferenceIds(item.prompt, useSelectedReference ? selectedReferenceIds : [])
      const references = await resolveReferenceImages(referenceIds)
      const toolCallId = callId || genId()
      const taskParams = {
        ...normalizeParamsForSettings(imageParams, imageRequestSettings, { hasInputImages: references.dataUrls.length > 0 }),
        n: 1,
      }

      const taskId = await ensureStreamingAgentTask(toolCallId, item.prompt, references.imageIds, {
        createdAt: Date.now(),
        taskParams,
        maskTargetImageId: references.maskDataUrl ? round.maskTargetImageId : null,
        maskImageId: references.maskDataUrl ? round.maskImageId : null,
      })

      try {
        if (references.missing.length) throw new Error(`参考图不可用：${references.missing.join('、')}，请重新选择原图。`)
        const result = await callHybridImageApiSingle({
          taskId,
          prompt: item.prompt,
          referenceImageDataUrls: references.dataUrls,
          maskDataUrl: references.maskDataUrl,
          taskParams,
          signal: controller.signal,
          onPartialImage: async ({ image, partialImageIndex }) => {
            if (controller.signal.aborted) return
            const taskId = taskIdByToolCallId.get(toolCallId)
            if (taskId) {
              useStore.getState().setTaskStreamPreview(taskId, image, partialImageIndex)
              if (partialImageIndex === 0 || partialImageIndex == null) void persistTaskStreamPartialImage(taskId, image)
            }
          },
        })

        if (controller.signal.aborted) throw createAgentAbortError()
        if (result.image) {
          const completed = await completeAgentImageTask({ ...result.image, toolCallId }, result.rawResponsePayload)
          if (completed.committed) {
            toolCallsUsed += 1
            return JSON.stringify({ id: item.id, status: 'done' })
          }
          return null
        }

        failAgentImageTask(toolCallId, result.error!, result.rawResponsePayload)
        return JSON.stringify({ id: item.id, status: 'error', error: result.error })
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err)
        if (controller.signal.aborted) throw createAgentAbortError()
        if (!useStore.getState().tasks.some((task) => task.id === taskId)) return null
        if (pauseAgentImageTaskForRecovery(toolCallId, err)) throw createAgentRecoveryPauseError()
        failAgentImageTask(toolCallId, error)
        return JSON.stringify({ id: item.id, status: 'error', error })
      }
    }

    /** 创建批量图片卡片并逐项发布结果。全部结算后按原顺序返回工具输出，排除已删除的卡片。 */
    const executeBatchFunctionCall = async (functionCallItem: ResponsesOutputItem, useSelectedReference: boolean): Promise<string> => {
      const callId = functionCallItem.call_id ?? ''
      const args = functionCallItem.arguments ?? ''
      const batchItems = parseBatchImageCallArguments(args)

      if (!batchItems || batchItems.length === 0) {
        return JSON.stringify({ error: 'Invalid or empty batch arguments' })
      }

      // Create task cards in model-provided order before starting network calls.
      const batchExecutionItems = []
      // 多项批次分别指定参考图；只共享用户明确绘制的遮罩主图。
      const batchFallbackIds = batchItems.length === 1 ? selectedReferenceIds : maskReferenceIds
      for (const item of batchItems) {
        const referenceIds = getToolReferenceIds(item.prompt, useSelectedReference ? batchFallbackIds : [])
        const references = await resolveReferenceImages(referenceIds)
        const batchToolCallId = genId()
        const taskParams = requestSettings.agentApiConfigMode === 'hybrid'
          ? {
              ...normalizeParamsForSettings(imageParams, imageRequestSettings, { hasInputImages: references.dataUrls.length > 0 }),
              n: 1,
            }
          : { ...imageParams, n: 1 }
        const taskId = await ensureStreamingAgentTask(batchToolCallId, item.prompt, references.imageIds, {
          createdAt: Date.now(),
          taskParams,
          maskTargetImageId: references.maskDataUrl ? round.maskTargetImageId : null,
          maskImageId: references.maskDataUrl ? round.maskImageId : null,
          ...(callId ? { agentBatchCallId: callId } : {}),
          agentBatchItemId: item.id,
        })
        batchExecutionItems.push({ item, taskId, batchToolCallId, references, taskParams })
      }

      // 同一工具批次只验证一次图片密钥的归属，所有卡片共用已核实的账号额度。
      const accountQuota = IS_SITE_MODE && imageProfile.provider === 'openai'
        ? await prepareSiteImageQuota(imageProfile, controller.signal)
        : undefined
      if (controller.signal.aborted) throw createAgentAbortError()

      // 各卡片独立结算，按模型提供的顺序汇总；较慢的请求不会延迟其他卡片的失败提示。
      const batchResults = await Promise.all(batchExecutionItems.map(async ({ item, taskId, batchToolCallId, references, taskParams }) => {
        /** 发出每次请求前先落盘；页面随后中断时应提示核对结果，避免误判为未发送。 */
        const beforeStart = async () => {
          const task = useStore.getState().tasks.find((task) => task.id === taskId)
          if (controller.signal.aborted || task?.status !== 'running') throw createAgentAbortError()
          const slot = task.imageRequests?.[0]
          if (slot) {
            const now = Date.now()
            await updateTaskInStore(taskId, { startedAt: now, imageRequests: [{ ...slot, state: 'running', startedAt: now }] })
          }
        }
        /** 发布本项流式预览并暂存首张；取消或删除后的迟到事件直接丢弃。 */
        const onPartialImage = ({ image, partialImageIndex }: { image: string; partialImageIndex?: number }) => {
          if (controller.signal.aborted || !useStore.getState().tasks.some((task) => task.id === taskId)) return
          useStore.getState().setTaskStreamPreview(taskId, image, partialImageIndex)
          if (partialImageIndex === 0 || partialImageIndex == null) void persistTaskStreamPartialImage(taskId, image)
        }
        try {
          if (references.missing.length) throw new Error(`参考图不可用：${references.missing.join('、')}，请重新选择原图。`)
          let committed = false
          /** 将本批次项的最终图关联到原卡片，只在图片和任务均已持久化后确认。 */
          const commitBatchImage = async (image: AgentApiResultImage, rawResponsePayload?: string) => {
            committed = (await completeAgentImageTask({ ...image, toolCallId: batchToolCallId }, rawResponsePayload)).committed
            return committed
          }
          const batchResult = requestSettings.agentApiConfigMode === 'hybrid'
            ? await callHybridImageApiSingle({
                taskId,
                agentBatch: true,
                accountQuota,
                commitImage: commitBatchImage,
                beforeStart,
                prompt: item.prompt,
                referenceImageDataUrls: references.dataUrls,
                maskDataUrl: references.maskDataUrl,
                taskParams,
                signal: controller.signal,
                onPartialImage,
              })
            : await callBatchImageSingle({
                profile: imageProfile,
                accountQuota,
                params: taskParams,
                batchItemId: item.id,
                prompt: item.prompt,
                referenceImageDataUrls: references.dataUrls,
                maskDataUrl: references.maskDataUrl,
                referenceIds: references.referenceIds,
                allowPromptRewrite: requestSettings.allowPromptRewrite,
                signal: controller.signal,
                isCancelled: () => !useStore.getState().tasks.some((task) => task.id === taskId),
                beforeStart,
                onRequestState: (state, position) => updateAgentImageQueueState(taskId, state, position),
                onPartialImage: shouldStreamAssistantMessage ? onPartialImage : undefined,
                onImageToolCompleted: commitBatchImage,
              })

          if (controller.signal.aborted) throw createAgentAbortError()
          // 兼容仅在最终响应返回成图的接口；流式回调已经保存的图片不再处理。
          if (batchResult.image && !committed) {
            committed = (await completeAgentImageTask({ ...batchResult.image, toolCallId: batchToolCallId }, batchResult.rawResponsePayload)).committed
          }
          if (!batchResult.image) {
            const error = batchResult.error || '接口未返回图片数据'
            failAgentImageTask(batchToolCallId, error, batchResult.rawResponsePayload, 'resultUnknown' in batchResult && batchResult.resultUnknown === true)
            return { taskId, id: item.id, status: 'error', error }
          }
          return committed ? { taskId, id: item.id, status: 'done' } : null
        } catch (err) {
          if (controller.signal.aborted) throw createAgentAbortError()
          if (isAgentRecoveryPauseError(err) || pauseAgentImageTaskForRecovery(batchToolCallId, err, false)) {
            return { taskId, id: item.id, status: 'recovering' }
          }
          const error = err instanceof Error ? err.message : String(err)
          failAgentImageTask(batchToolCallId, error, undefined, err instanceof ImageRequestOutcomeUnknownError)
          return { taskId, id: item.id, status: 'error', error }
        }
      }))
      if (controller.signal.aborted) throw createAgentAbortError()

      const batchTasks = new Map(useStore.getState().tasks.map((task) => [task.id, task]))
      const outputImages: Array<{ id: string; status: string; error?: string }> = []
      let pausedForRecovery = false
      for (const result of batchResults) {
        if (!result) continue
        const task = batchTasks.get(result.taskId)
        if (!task) continue
        if (result.status === 'recovering') {
          pausedForRecovery = true
          if (task.falRecoverable) scheduleFalRecovery(task.id)
          if (task.customRecoverable) scheduleCustomRecovery(task.id)
          continue
        }
        outputImages.push({ id: result.id, status: result.status, ...(result.error ? { error: result.error } : {}) })
      }
      if (pausedForRecovery) throw createAgentRecoveryPauseError()

      const successCount = outputImages.filter((img) => img.status === 'done').length
      toolCallsUsed += successCount

      return JSON.stringify({ images: outputImages })
    }

    while (true) {
      if (controller.signal.aborted) throw createAgentAbortError()
      if (reachedToolLimit) break
      const usedBeforeResponse = toolCallsUsed
      const textBeforeResponse = accumulatedText
      const imageErrors = new Map<string, string>()
      // 无编号的流式图片按内容和出现顺序与终态快照配对。
      const unnamedStreamIds = new Map<string, string[]>()

      /** 将原生图片关联到本轮卡片；单张写入失败时记录错误，让同一响应的其他图片继续保存。 */
      const saveNativeImage = async (image: AgentApiResultImage, toolCallId: string, rawResponsePayload?: string) => {
        const taskId = await ensureStreamingAgentTask(toolCallId, image.revisedPrompt ?? round.prompt, round.inputImageIds, {
          createdAt: startedAt, taskParams: imageParams,
        })
        try {
          const completed = await completeAgentImageTask({ ...image, toolCallId }, rawResponsePayload)
          imageErrors.delete(toolCallId)
          return completed.committed ? taskId : null
        } catch (err) {
          if (controller.signal.aborted) throw createAgentAbortError()
          const error = err instanceof Error ? err.message : String(err)
          failAgentImageTask(toolCallId, error, rawResponsePayload)
          imageErrors.set(toolCallId, error)
          return null
        }
      }

      let currentResponseOutputItems: ResponsesOutputItem[] = []
      const result = await callAgentResponsesApi({
        settings: requestSettings,
        profile: activeProfile,
        imageProfile,
        params: imageParams,
        input: apiInputForTurn,
        maskDataUrl,
        signal: controller.signal,
        onTextDelta: shouldStreamAssistantMessage
          ? (delta) => {
              if (controller.signal.aborted) return
              if (pendingToolTextSeparator && delta && accumulatedText.trim()) {
                accumulatedText += '\n\n'
                appendAgentAssistantMessageContent(conversationId, assistantMessageId, '\n\n')
              }
              pendingToolTextSeparator = false
              accumulatedText += delta
              appendAgentAssistantMessageContent(conversationId, assistantMessageId, delta)
            }
          : undefined,
        onOutputItems: shouldStreamAssistantMessage
          ? (outputItems) => {
              if (controller.signal.aborted) return
              currentResponseOutputItems = canonicalizeBatchFunctionCallArguments(outputItems)
              updateAgentConversation(conversationId, (current) => ({
                ...current,
                rounds: current.rounds.map((item) => item.id === roundId ? { ...item, responseOutput: mergeResponseOutputItems(accumulatedOutputItems, currentResponseOutputItems) } : item),
              }))
            }
          : undefined,
        onImageToolStarted: shouldStreamAssistantMessage
          ? async ({ toolCallId }) => {
              if (controller.signal.aborted) return
              await ensureStreamingAgentTask(toolCallId)
            }
          : undefined,
        onImagePartialImage: shouldStreamAssistantMessage
          ? async ({ toolCallId, image, partialImageIndex }) => {
              if (controller.signal.aborted) return
              const taskId = await ensureStreamingAgentTask(toolCallId)
              if (controller.signal.aborted) return
              useStore.getState().setTaskStreamPreview(taskId, image, partialImageIndex)
              if (partialImageIndex === 0 || partialImageIndex == null) {
                void persistTaskStreamPartialImage(taskId, image)
              }
            }
          : undefined,
        onImageToolCompleted: shouldStreamAssistantMessage
          ? async (image) => {
              if (controller.signal.aborted) return
              const toolCallId = image.toolCallId || genId()
              if (!image.toolCallId) {
                const ids = unnamedStreamIds.get(image.dataUrl) ?? []
                ids.push(toolCallId)
                unnamedStreamIds.set(image.dataUrl, ids)
              }
              await saveNativeImage(image, toolCallId)
            }
          : undefined,
        onImageToolFailed: shouldStreamAssistantMessage
          ? async ({ toolCallId, error }) => {
              if (controller.signal.aborted) return
              await ensureStreamingAgentTask(toolCallId)
              if (controller.signal.aborted) return
              failAgentImageTask(toolCallId, error)
            }
          : undefined,
      })
      if (controller.signal.aborted) throw createAgentAbortError()

      lastResponseId = result.responseId ?? lastResponseId
      currentResponseOutputItems = canonicalizeBatchFunctionCallArguments(
        currentResponseOutputItems.length ? currentResponseOutputItems : result.outputItems ?? [],
      ).filter((item) => {
        if (item.type !== 'function_call' || !item.call_id) return true
        if (item.name !== 'generate_image_batch' && item.name !== 'generate_image') return true
        // 同一回合的网关重放可能更换输出项 id，计费的图片请求以稳定的 call_id 为准。
        if (handledImageCallIds.has(item.call_id)) return false
        handledImageCallIds.add(item.call_id)
        return true
      })
      const deletedTasks = getDeletedAgentTasks()
      const currentRound = getLatestRound()
      if (currentRound) {
        currentResponseOutputItems = scrubResponseOutputForDeletedAgentTasks(
          currentRound,
          currentResponseOutputItems,
          deletedTasks,
          [...useStore.getState().tasks, ...deletedTasks],
        )
      }
      accumulatedOutputItems = mergeResponseOutputItems(accumulatedOutputItems, currentResponseOutputItems)
      updateAgentConversation(conversationId, (current) => ({
        ...current,
        updatedAt: Date.now(),
        rounds: current.rounds.map((item) => item.id === roundId ? { ...item, responseId: lastResponseId, responseOutput: accumulatedOutputItems } : item),
      }))

      const responseText = result.text.trim()
      if (responseText && accumulatedText === textBeforeResponse) {
        const textToAppend = accumulatedText ? `\n\n${responseText}` : responseText
        accumulatedText += textToAppend
        appendAgentAssistantMessageContent(conversationId, assistantMessageId, textToAppend)
      }
      const newTextInThisResponse = accumulatedText.slice(textBeforeResponse.length).trim()
      if (newTextInThisResponse) textSegments.push(newTextInThisResponse)

      // 终态结果与已流式交付的图片共用卡片，随后补上改写提示词中引用的原图。
      for (const image of result.images) {
        const toolCallId = image.toolCallId || unnamedStreamIds.get(image.dataUrl)?.shift() || genId()
        const taskId = await saveNativeImage(image, toolCallId, result.rawResponsePayload)
        const promptRefIds = uniqueIds(extractAgentReferenceIds(image.revisedPrompt ?? ''))
        if (!taskId || !promptRefIds.length) continue
        const promptRefs = await resolveReferenceImages(promptRefIds)
        const task = useStore.getState().tasks.find((item) => item.id === taskId)
        if (task && !controller.signal.aborted) {
          const inputImageIds = uniqueIds([...task.inputImageIds, ...promptRefs.imageIds])
          if (inputImageIds.length !== task.inputImageIds.length) updateTaskInStore(taskId, { inputImageIds })
        }
      }

      if (result.rawResponsePayload && streamingTaskIds.length > 0) {
        for (const taskId of streamingTaskIds) {
          const latestTask = useStore.getState().tasks.find((task) => task.id === taskId)
          if (latestTask && !latestTask.rawResponsePayload) updateTaskInStore(taskId, { rawResponsePayload: result.rawResponsePayload })
        }
      }

      // 同一响应可同时包含成功图片和终态错误；先保存图片，再终止后续工具调用。
      if (result.responseError) throw new Error(result.responseError)
      if (imageErrors.size) throw new Error([...new Set(imageErrors.values())].join('；'))

      // Check for function calls that require continuation
      const imageFunctionCalls = currentResponseOutputItems.filter(
        (item) => item.type === 'function_call' && item.name === 'generate_image',
      )
      const batchFunctionCalls = currentResponseOutputItems.filter(
        (item) => item.type === 'function_call' && item.name === 'generate_image_batch',
      )
      const continueFunctionCalls = currentResponseOutputItems.filter(
        (item) => item.type === 'function_call' && item.name === 'continue_generation',
      )

      // Count built-in tool calls (image_generation, web_search) for budget tracking
      const responseToolCalls = countResponseToolCalls(currentResponseOutputItems)
      toolCallsUsed += responseToolCalls

      // Collect function_call_output items for all function calls that need responses
      const functionCallOutputs: ResponsesOutputItem[] = []

      const useSelectedReference = usedBeforeResponse === 0 && responseToolCalls + imageFunctionCalls.length + batchFunctionCalls.length === 1
      if (imageFunctionCalls.length > 0) {
        for (const fc of imageFunctionCalls) {
          const output = await executeSingleImageFunctionCall(fc, useSelectedReference)
          if (output == null) continue
          functionCallOutputs.push({
            type: 'function_call_output',
            call_id: fc.call_id,
            output,
          })
        }
      }

      if (batchFunctionCalls.length > 0) {
        for (const fc of batchFunctionCalls) {
          const output = await executeBatchFunctionCall(fc, useSelectedReference)
          functionCallOutputs.push({
            type: 'function_call_output',
            call_id: fc.call_id,
            output,
          })
        }
      }

      for (const fc of continueFunctionCalls) {
        functionCallOutputs.push({
          type: 'function_call_output',
          call_id: fc.call_id,
          output: JSON.stringify({ status: 'continued' }),
        })
      }

      // 工具返回和持久化都可能跨越一次停止与重试，此后只允许当前执行写回轮次。
      if (controller.signal.aborted) throw createAgentAbortError()
      const latestDeletedTasks = getDeletedAgentTasks()
      const cleanedConversation = useStore.getState().agentConversations.find((item) => item.id === conversationId)
      const latestRoundForCleanup = cleanedConversation?.rounds.find((item) => item.id === roundId)
      const outputBeforeFunctionResults = latestRoundForCleanup?.responseOutput ?? accumulatedOutputItems
      const mergedOutputItems = mergeResponseOutputItems(outputBeforeFunctionResults, functionCallOutputs)
      const accumulatedOutputItemsWithFunctionOutputs = latestRoundForCleanup
        ? scrubResponseOutputForDeletedAgentTasks(
            latestRoundForCleanup,
            mergedOutputItems,
            latestDeletedTasks,
            [...useStore.getState().tasks, ...latestDeletedTasks],
          )
        : mergedOutputItems
      const generatedOutputCallIds = new Set(functionCallOutputs.map((item) => item.call_id).filter(Boolean))
      const effectiveFunctionCallOutputs = accumulatedOutputItemsWithFunctionOutputs.filter(
        (item) => item.type === 'function_call_output' && item.call_id && generatedOutputCallIds.has(item.call_id),
      )

      // If no function calls need output → model decided the task is done → break
      if (effectiveFunctionCallOutputs.length === 0) {
        accumulatedOutputItems = accumulatedOutputItemsWithFunctionOutputs
        updateAgentConversation(conversationId, (current) => ({
          ...current,
          updatedAt: Date.now(),
          rounds: current.rounds.map((item) => item.id === roundId ? { ...item, responseId: lastResponseId, responseOutput: accumulatedOutputItems } : item),
        }))
        break
      }

      updateAgentConversation(conversationId, (current) => ({
        ...current,
        updatedAt: Date.now(),
        rounds: current.rounds.map((item) => item.id === roundId ? { ...item, responseId: lastResponseId, responseOutput: accumulatedOutputItemsWithFunctionOutputs } : item),
      }))

      // 图片接口已给出明确失败，保存工具结果并交给用户决定是否重试，避免模型反复提交同一批任务。
      accumulatedOutputItems = accumulatedOutputItemsWithFunctionOutputs
      if (useStore.getState().tasks.some((task) => task.status === 'error' && streamingTaskIds.includes(task.id))) break
      // 纯续跑或参数无效也会消耗一轮，避免没有成功图片时绕过连续工具调用上限。
      if (toolCallsUsed === usedBeforeResponse) toolCallsUsed += 1
      if (toolCallsUsed >= maxToolCalls) {
        reachedToolLimit = true
        break
      }

      // Build continuation input with function call outputs and available refs
      const continuationState = useStore.getState()
      const latestConversation = continuationState.agentConversations.find((item) => item.id === conversationId)
      const latestRound = latestConversation?.rounds.find((item) => item.id === roundId)
      if (!latestRound) break

      apiInputForTurn = await buildAgentContinuationInput({
        baseInput: apiInput,
        currentRound: latestRound,
        tasks: continuationState.tasks,
        currentRoundOutput: accumulatedOutputItemsWithFunctionOutputs,
        functionCallOutputs: effectiveFunctionCallOutputs,
        batchTaskIds: streamingTaskIds,
        toolCallsUsed,
        maxToolCalls,
        loadImage: ensureImageCached,
      })
      pendingToolTextSeparator = true
    }

    markAgentRoundTasksFailed(
      conversationId,
      roundId,
      requestSettings.agentApiConfigMode === 'hybrid' ? '自定义图像生成工具未返回图片' : '内置 image_generation 工具未返回图片',
      undefined,
      (task) => Boolean(task.agentToolCallId && !task.agentBatchCallId),
    )

    const latestTasks = useStore.getState().tasks
    const tasksById = new Map(latestTasks.map((task) => [task.id, task]))
    const roundTasks = streamingTaskIds.map((id) => tasksById.get(id)).filter((task): task is TaskRecord => Boolean(task))
    const taskIds = roundTasks.map((task) => task.id)
    const outputIds = roundTasks.flatMap((task) => task.outputImages)
    const failedTasks = roundTasks.filter((task) => task.status === 'error')
    const failureReason = failedTasks[0]?.error || '图像生成失败'
    const imageError = failedTasks.length === 0 ? null : outputIds.length > 0
      ? `已保存 ${outputIds.length} 张图片，${failedTasks.length} 个任务失败。${failureReason}`
      : failureReason
    const latestConversation = useStore.getState().agentConversations.find((item) => item.id === conversationId)
    const latestRound = latestConversation?.rounds.find((item) => item.id === roundId)
    const deletedTasks = getDeletedAgentTasks()
    const responseOutput = latestRound
      ? scrubResponseOutputForDeletedAgentTasks(latestRound, accumulatedOutputItems, deletedTasks, [...latestTasks, ...deletedTasks])
      : accumulatedOutputItems
    const limitNotice = reachedToolLimit ? `已达到最大工具调用次数（${maxToolCalls}），已停止自动续跑。` : ''
    const joinedText = textSegments.join('\n\n').trim()
    const finalContent = [joinedText, limitNotice]
      .filter(Boolean)
      .join(joinedText ? '\n\n' : '')
      || (imageError ? `请求失败：${imageError}` : outputIds.length > 0 ? '图像已生成。' : '')

    const assistantMessage: AgentMessage = {
      id: assistantMessageId,
      role: 'assistant',
      content: finalContent,
      roundId,
      outputTaskIds: taskIds,
      createdAt: Date.now(),
    }

    updateAgentConversation(conversationId, (current) => ({
      ...current,
      updatedAt: Date.now(),
      rounds: current.rounds.map((round) =>
        round.id === roundId
          ? {
              ...round,
              assistantMessageId,
              outputTaskIds: taskIds,
              responseId: lastResponseId,
              responseOutput,
              status: imageError ? 'error' : 'done',
              error: imageError,
              finishedAt: Date.now(),
            }
          : round,
      ),
      messages: current.messages.some((message) => message.id === assistantMessageId)
        ? current.messages.map((message) => message.id === assistantMessageId ? assistantMessage : message)
        : [...current.messages, assistantMessage],
    }))

    if (imageError) {
      useStore.getState().showToast(imageError, 'error')
      showTaskCompletionNotification('Agent 回复失败', '请回到应用查看详情。', 'task-failure')
      return
    }
    useStore.getState().showToast(outputIds.length > 0 ? 'Agent 已生成图片' : 'Agent 已回复', 'success')
    showTaskCompletionNotification(
      outputIds.length > 0 ? 'Agent 已生成图片' : 'Agent 已回复',
      outputIds.length > 0 ? `Agent 回复已结束，共生成 ${outputIds.length} 张图片。` : 'Agent 回复已结束。',
    )
  } catch (err) {
    if (controller.signal.aborted) {
      if (agentRoundControllers.get(controllerKey) === controller && markAgentRoundStopped(conversationId, roundId)) {
        useStore.getState().showToast('已停止生成', 'info')
      }
      return
    }

    if (isAgentRecoveryPauseError(err)) return

    let message = err instanceof Error ? err.message : String(err)
    const usesApiProxy = activeProfile.apiProxy ?? requestSettings.apiProxy
    const networkErrorHint = getApiRequestNetworkErrorHint(err, startedAt, usesApiProxy, activeProfile)
    if (networkErrorHint && !message.includes(IMAGE_FETCH_CORS_HINT)) {
      message += `\n${networkErrorHint}`
    }

    markAgentRoundTasksFailed(conversationId, roundId, message, getRawErrorPayload(err).rawResponsePayload)

    const savedCount = useStore.getState().tasks
      .filter((task) => task.agentConversationId === conversationId && task.agentRoundId === roundId && task.status === 'done')
      .reduce((count, task) => count + task.outputImages.length, 0)
    if (savedCount > 0) message = `已保存 ${savedCount} 张图片，Agent 回复未完成。${message}`

    updateAgentConversation(conversationId, (current) => {
      const failedRound = current.rounds.find((round) => round.id === roundId)
      const existingAssistantMessage = failedRound?.assistantMessageId
        ? current.messages.find((item) => item.id === failedRound.assistantMessageId)
        : current.messages.find((item) => item.roundId === roundId && item.role === 'assistant')
      const errorContent = accumulatedText.trim() || `请求失败：${message}`
      const assistantId = existingAssistantMessage?.id ?? genId()

      return {
        ...current,
        title: !savedCount && current.rounds.length === 1 && current.rounds[0].id === roundId ? '新对话' : current.title,
        updatedAt: Date.now(),
        rounds: current.rounds.map((round) =>
          round.id === roundId
            ? {
                ...round,
                assistantMessageId: assistantId,
                status: 'error',
                error: message,
                finishedAt: Date.now(),
              }
            : round,
        ),
        messages: existingAssistantMessage
          ? current.messages.map((item) => item.id === assistantId ? { ...item, content: item.content.trim() || errorContent } : item)
          : [
              ...current.messages,
              {
                id: assistantId,
                role: 'assistant',
                content: errorContent,
                outputTaskIds: failedRound?.outputTaskIds ?? [],
                roundId,
                createdAt: Date.now(),
              },
            ],
      }
    })
    useStore.getState().showToast(`Agent 请求失败：${message}`, 'error')
    showTaskCompletionNotification('Agent 回复失败', '请回到应用查看详情。', 'task-failure')
  } finally {
    if (agentRoundControllers.get(controllerKey) === controller) {
      agentRoundControllers.delete(controllerKey)
    }
    const deletedTasks = getDeletedActiveAgentTasks(conversationId, roundId, controller)
    try {
      const cleanup = scrubAgentOutputPayloadsForDeletedTasks(deletedTasks)
      if (cleanup.updatedTasks.length > 0 || cleanup.conversationChanges.length > 0) {
        await persistTaskDeletionCleanup([], cleanup)
      }
    } catch (err) {
      console.warn('清理已删除 Agent 任务的响应失败', err)
    } finally {
      for (const task of deletedTasks) {
        if (deletedActiveAgentTasks.get(task.id)?.controller === controller) deletedActiveAgentTasks.delete(task.id)
      }
    }
  }
}

/** 执行任务并保存原图与逐图参数，网络超时只覆盖等待结果；历史核对基准不随当前配置变化。 */
async function executeTask(taskId: string, retryIndices?: number[]) {
  const { settings } = useStore.getState()
  const task = useStore.getState().tasks.find((t) => t.id === taskId)
  if (!task) return
  const execution = Symbol(taskId)
  taskExecutions.set(taskId, execution)
  const taskProfile = getTaskApiProfile(settings, task, true)
  if (!taskProfile) {
    const error = '找不到此任务所使用的 API 配置。'
    updateTaskInStore(taskId, {
      ...createTaskErrorPatch(task, error, Date.now()),
      falRecoverable: false,
      customRecoverable: false,
    })
    showTaskFailureNotification(task)
    taskExecutions.delete(taskId)
    return
  }
  const activeProfile = taskProfile ?? getActiveApiProfile(settings)
  const queueController = new AbortController()
  taskQueueControllers.set(taskId, queueController)
  const requestSettings = createSettingsForApiProfile(settings, activeProfile)
  let requestStarted = false
  let incrementalResults = false
  let resultWrites = Promise.resolve()
  const taskProvider = taskProfile?.provider ?? task.apiProvider ?? activeProfile.provider
  let falRequestInfo: { requestId: string; endpoint: string } | null = task.falRequestId && task.falEndpoint
        ? { requestId: task.falRequestId, endpoint: task.falEndpoint }
    : null
  let customTaskInfo: { taskId: string } | null = task.customTaskId
    ? { taskId: task.customTaskId }
    : null

  if (
    taskProvider !== 'fal' &&
    !isAsyncCustomProviderTask(requestSettings, taskProvider, task.inputImageIds.length > 0) &&
    !(IS_SITE_MODE && activeProfile.provider === 'openai') &&
    !usesConcurrentImageRequests(requestSettings, activeProfile, task.params, task.inputImageIds.length > 0)
  ) {
    scheduleOpenAIWatchdog(taskId, activeProfile.timeout, activeProfile)
  }

  try {
    // 获取输入图片 data URLs
    const inputDataUrls: string[] = []
    for (const imgId of task.inputImageIds) {
      const dataUrl = await ensureImageCached(imgId)
      if (!dataUrl) throw new Error('输入图片已不存在')
      inputDataUrls.push(dataUrl)
    }
    let maskDataUrl: string | undefined
    if (task.maskImageId) {
      maskDataUrl = await ensureImageCached(task.maskImageId)
      if (!maskDataUrl) throw new Error('遮罩图片已不存在')
    }

    const requestPrompt = task.transparentOutput && task.transparentPrompt
      ? task.transparentPrompt
      : task.prompt

    // 旧任务若保存了比例快照，重试仍按创建时的方式发送。
    const galleryTextToImage = task.sourceMode !== 'agent' && !inputDataUrls.length && !maskDataUrl && (task.params.sitePixelSize === true || task.params.size === 'auto' && task.params.imageAspectRatio === undefined)
    const result = await callImageApi({
      galleryTextToImage,
      settings: requestSettings,
      prompt: replaceImageMentionsForApi(requestPrompt, inputDataUrls.length),
      params: retryIndices ? { ...task.params, n: retryIndices.length } : task.params,
      nativeTransparentBackground: task.params.transparent_output && !task.transparentOutput,
      inputImageDataUrls: inputDataUrls,
      maskDataUrl,
      skipCodexCliSizePrompt: task.sourceMode === 'agent',
      isCancelled: () => taskExecutions.get(taskId) !== execution,
      signal: queueController.signal,
      onImageItemCompleted: () => {
        if (taskExecutions.get(taskId) === execution) clearOpenAIWatchdogTimer(taskId)
      },
      onImageResult: (event) => {
        if (taskExecutions.get(taskId) !== execution) return Promise.resolve()
        // 单请求已获得最终结果；本地图片解码和写盘可能较慢，不再计入请求超时。
        clearOpenAIWatchdogTimer(taskId)
        const receivedAt = Date.now()
        // 同任务并发结果按到达顺序串行落盘，防止互相覆盖已保存的槽位。
        const write = resultWrites.then(async () => {
          if (taskExecutions.get(taskId) !== execution) return
          const before = useStore.getState().tasks.find((item) => item.id === taskId)
          if (!before || before.status !== 'running') return
          const requestIndex = retryIndices?.[event.requestIndex] ?? event.requestIndex
          if (!event.result.images.length || event.requestIndex + event.result.images.length > (retryIndices?.length ?? task.params.n)) throw new Error('接口返回图片数量不符合本次请求')
          if (before.imageRequests?.[requestIndex]?.state === 'saved') return
          const stored = await storeTaskOutputImages(task, event.result.images)
          let latest = useStore.getState().tasks.find((item) => item.id === taskId)
          if (!latest || latest.status !== 'running' || taskExecutions.get(taskId) !== execution) {
            await deleteUnreferencedImageIds([...stored.outputIds, ...(stored.transparentOriginalImageIds ?? [])])
            return
          }
          const actual = await resolveImageSizeParamsList(stored.outputDataUrls, event.result.actualParamsList, stored.outputImageSizes)
          latest = useStore.getState().tasks.find((item) => item.id === taskId)
          if (taskExecutions.get(taskId) !== execution || !latest || latest.status !== 'running') {
            await deleteUnreferencedImageIds([...stored.outputIds, ...(stored.transparentOriginalImageIds ?? [])])
            return
          }
          const requests = latest.imageRequests ?? Array.from({ length: task.params.n }, () => ({ state: 'queued' as const, queuedAt: task.startedAt ?? task.createdAt }))
          const base = incrementalResults || retryIndices ? latest : {
            ...latest, outputImages: [], outputErrors: Array.from({ length: task.params.n }, (_, index) => ({ requestIndex: index, error: '尚未完成；中断后请确认结果再补图' })),
          }
          const indices = stored.outputIds.map((_, index) => retryIndices?.[event.requestIndex + index] ?? requestIndex + index)
          const outputPatch = mergeRetriedTaskOutputs(base, indices, {
            outputImages: stored.outputIds, actualParamsByImage: mapActualParamsByImage(stored.outputIds, actual),
            revisedPromptByImage: mapRevisedPromptsByImage(stored.outputIds, event.result.revisedPrompts),
            transparentOriginalImages: stored.transparentOriginalImageIds, rawImageUrls: event.result.rawImageUrls,
          })
          incrementalResults = true
          try {
            await updateTaskInStore(taskId, { ...outputPatch, imageRequests: requests.map((item, index) => indices.includes(index) ? { ...item, state: 'saving', receivedAt } : item) })
          } catch {
            queueController.abort()
            const current = useStore.getState().tasks.find((item) => item.id === taskId)
            if (current && taskExecutions.get(taskId) === execution) useStore.getState().setTasks(useStore.getState().tasks.map((item) => item.id === taskId ? { ...current, ...base, imageRequests: requests.map((entry, index) => indices.includes(index) ? { ...entry, state: 'unknown' } : entry) } : item))
            throw new Error('图片已返回，但本地任务记录保存失败；请检查存储空间，勿直接重新生成以免重复计费')
          }
          if (taskExecutions.get(taskId) !== execution) return
          const saved = useStore.getState().tasks.find((item) => item.id === taskId)
          if (!saved) return
          await updateTaskInStore(taskId, { imageRequests: saved.imageRequests?.map((item, index) => indices.includes(index) ? { ...item, state: 'saved', savedAt: Date.now() } : item) })
        })
        resultWrites = write.catch(() => {})
        return write
      },
      onRequestState: (event) => {
        if (taskExecutions.get(taskId) !== execution) return
        const latest = useStore.getState().tasks.find((item) => item.id === taskId)
        if (!latest || latest.status !== 'running') return
        const slotIndex = retryIndices?.[event.requestIndex] ?? event.requestIndex
        const requests = latest.imageRequests ?? Array.from({ length: task.params.n }, () => ({ state: 'queued' as const, queuedAt: task.startedAt ?? task.createdAt }))
        if (event.state !== 'finished') void updateTaskInStore(taskId, { imageRequests: requests.map((item, index) => index === slotIndex ? { ...item, state: event.state === 'running' ? 'running' : 'queued', ...(event.state === 'running' ? { startedAt: Date.now() } : {}) } : item) })
        if (event.state === 'finished') {
          updateTaskInStore(taskId, { generationProgress: undefined })
          return
        }
        // 多张同时入队时，后续等待项不能覆盖当前正在执行的图片提示。
        if (event.state === 'queued' && latest.generationProgress?.state === 'running') return
        const requestIndex = retryIndices?.[event.requestIndex] ?? event.requestIndex
        if (event.state === 'queued' && latest.generationProgress?.state === 'queued' && latest.generationProgress.requestIndex < requestIndex) return
        const startedAt = event.state === 'running' && !requestStarted ? Date.now() : undefined
        if (startedAt) requestStarted = true
        updateTaskInStore(taskId, {
          ...(startedAt ? { startedAt } : {}),
          generationProgress: { state: event.state, requestIndex, queuePosition: event.position },
        })
      },
      onFalRequestEnqueued: (request) => {
        if (taskExecutions.get(taskId) !== execution) return
        falRequestInfo = request
        updateTaskInStore(taskId, {
          falRequestId: request.requestId,
          falEndpoint: request.endpoint,
          falRecoverable: false,
        })
      },
      onCustomTaskEnqueued: (request) => {
        if (taskExecutions.get(taskId) !== execution) return
        customTaskInfo = request
        updateTaskInStore(taskId, {
          customTaskId: request.taskId,
          customRecoverable: false,
        })
      },
      onPartialImage: (partial) => {
        if (taskExecutions.get(taskId) !== execution) return
        useStore.getState().setTaskStreamPreview(taskId, partial.image, retryIndices?.[partial.requestIndex ?? 0] ?? partial.requestIndex)
        void persistTaskStreamPartialImage(taskId, partial.image, execution)
      },
    })

    const latestBeforeSuccess = useStore.getState().tasks.find((t) => t.id === taskId)
    if (taskExecutions.get(taskId) !== execution) return
    if (!latestBeforeSuccess || latestBeforeSuccess.status !== 'running') {
      useStore.getState().setTaskStreamPreview(taskId)
      return
    }
    clearOpenAIWatchdogTimer(taskId)

    if (incrementalResults) {
      await resultWrites
      const latest = useStore.getState().tasks.find((item) => item.id === taskId)
      if (!latest || taskExecutions.get(taskId) !== execution) return
      const failed = new Map(result.failedRequests?.map((item) => [retryIndices?.[item.requestIndex] ?? item.requestIndex, item.error]))
      const outputErrors = latest.outputErrors?.map((item) => ({ ...item, error: failed.get(item.requestIndex) ?? item.error }))
      await updateTaskInStore(taskId, {
        ...createTaskDonePatch(latest, Date.now()), outputErrors,
        imageRequests: latest.imageRequests?.map((item, index) => item.state === 'saved' || item.state === 'queued' ? item : { ...item, state: failed.has(index) && !/断|超时|timeout|network|fetch|abort|5\d\d|存储|保存/i.test(failed.get(index)!) ? 'failed' : 'unknown' }),
        generationProgress: undefined, streamPartialImageIds: undefined, falRecoverable: false, customRecoverable: false,
      })
      void deleteUnreferencedImageIds(latest.streamPartialImageIds ?? [])
      useStore.getState().setTaskStreamPreview(taskId)
      const message = `生成完成：已保存 ${latest.outputImages.length}/${task.params.n} 张${outputErrors?.length ? `，未完成 ${outputErrors.length} 张` : ''}`
      if (!batchTaskIds.has(taskId)) {
        useStore.getState().showToast(message, outputErrors?.length ? 'error' : 'success')
        if (!isAgentTask(task)) showTaskCompletionNotification('图像生成完成', message)
      }
      const currentMask = useStore.getState().maskDraft
      if (maskDataUrl && currentMask?.maskDataUrl === maskDataUrl && currentMask.targetImageId === task.maskTargetImageId) useStore.getState().clearMaskDraft()
      return
    }

    // 存储输出图片
    const { outputIds, outputDataUrls, outputImageSizes, transparentOriginalImageIds } = await storeTaskOutputImages(task, result.images)
    const isAsyncCustomTask = taskProvider !== 'fal' && taskProvider !== 'openai' && Boolean(customTaskInfo)
    const actualParamsList = await resolveImageSizeParamsList(
      outputDataUrls,
      isAsyncCustomTask ? undefined : result.actualParamsList,
      outputImageSizes,
    )
    const actualParams = deriveGalleryActualParams(taskProvider, isAsyncCustomTask, result.actualParams, actualParamsList, outputIds.length)
    const shouldStoreRevisedPrompts = taskProvider !== 'fal' && !isAsyncCustomTask
    const actualParamsByImage = mapActualParamsByImage(outputIds, actualParamsList)
    // 只清理本次实际注入的尾注，用户原文及上游其他修改必须保留。
    const revisedPrompts = usesImageAspectRatio(activeProfile, galleryTextToImage)
      ? result.revisedPrompts?.map((prompt) => {
          if (prompt == null) return prompt
          const withoutAspect = stripInjectedImageAspectRatioPrompt(prompt, requestPrompt, task.params.size, getRequestedImageAspectRatio(task.params))
          const withoutLegacyAspect = usesCodexCli(activeProfile) ? stripInjectedImageAspectRatioPrompt(withoutAspect, requestPrompt, task.params.size) : withoutAspect
          return usesCodexCli(activeProfile) && task.sourceMode !== 'agent'
            ? stripInjectedCodexCliSizePrompt(withoutLegacyAspect, requestPrompt, task.params.size)
            : withoutLegacyAspect
        })
      : result.revisedPrompts
    const revisedPromptByImage = shouldStoreRevisedPrompts ? mapRevisedPromptsByImage(outputIds, revisedPrompts) : undefined
    const promptWasRevised = shouldStoreRevisedPrompts && revisedPrompts?.some(
      (revisedPrompt) => revisedPrompt?.trim() && revisedPrompt.trim() !== requestPrompt.trim(),
    )
    const hasRevisedPromptValue = shouldStoreRevisedPrompts && revisedPrompts?.some((revisedPrompt) => revisedPrompt?.trim())
    if (taskExecutions.get(taskId) === execution && taskProvider === 'openai' && activeProfile.apiMode === 'responses' &&
      !isSiteOfficialImageProfile(activeProfile) && !activeProfile.codexCli) {
      if (promptWasRevised) {
        showCodexCliPrompt()
      } else if (!hasRevisedPromptValue) {
        showCodexCliPrompt(false, '接口没有返回官方 API 会返回的部分信息')
      }
    }

    // 更新任务
    const latestBeforeUpdate = useStore.getState().tasks.find((t) => t.id === taskId)
    if (taskExecutions.get(taskId) !== execution || !latestBeforeUpdate || latestBeforeUpdate.status !== 'running') {
      if (taskExecutions.get(taskId) === execution) useStore.getState().setTaskStreamPreview(taskId)
      await deleteUnreferencedImageIds([...outputIds, ...(transparentOriginalImageIds ?? [])])
      return
    }
    const partialImageIdsToClean = latestBeforeUpdate.streamPartialImageIds || []
    useStore.getState().setTaskStreamPreview(taskId)
    const retryPatch = retryIndices ? mergeRetriedTaskOutputs(task, retryIndices, {
      outputImages: outputIds, outputErrors: result.failedRequests, actualParamsByImage, revisedPromptByImage,
      transparentOriginalImages: transparentOriginalImageIds, rawImageUrls: result.rawImageUrls,
    }) : undefined
    updateTaskInStore(taskId, {
      outputImages: outputIds,
      transparentOriginalImages: transparentOriginalImageIds,
      outputErrors: result.failedRequests?.length ? result.failedRequests : undefined,
      streamPartialImageIds: undefined,
      rawImageUrls: result.rawImageUrls?.length ? result.rawImageUrls : undefined,
      actualParams,
      actualParamsByImage,
      revisedPromptByImage,
      ...createTaskDonePatch(latestBeforeUpdate, Date.now()),
      ...retryPatch,
      generationProgress: undefined,
      falRecoverable: false,
      customRecoverable: false,
    })
    void deleteUnreferencedImageIds(partialImageIdsToClean)

    const failedCount = retryPatch ? retryPatch.outputErrors?.length ?? 0 : result.failedRequests?.length ?? 0
    const successCount = retryPatch?.outputImages.length ?? outputIds.length
    const completionMessage = failedCount > 0
      ? `生成完成：成功 ${successCount} 张，失败 ${failedCount} 张`
      : `生成完成，共 ${successCount} 张图片`
    // 批量任务只在整批结束时统一提示
    if (!batchTaskIds.has(taskId)) {
      useStore.getState().showToast(completionMessage, failedCount > 0 ? 'error' : 'success')
      if (!isAgentTask(task)) showTaskCompletionNotification('图像生成完成', `${completionMessage}。`)
    }
    const currentMask = useStore.getState().maskDraft
    if (
      maskDataUrl &&
      currentMask &&
      currentMask.targetImageId === task.maskTargetImageId &&
      currentMask.maskDataUrl === maskDataUrl
    ) {
      useStore.getState().clearMaskDraft()
    }
  } catch (err) {
    if (taskExecutions.get(taskId) !== execution) return
    clearOpenAIWatchdogTimer(taskId)
    const latestTask = useStore.getState().tasks.find((t) => t.id === taskId)
    if (!latestTask || latestTask.status !== 'running') return
    useStore.getState().setTaskStreamPreview(taskId)
    const latestFalRequestInfo = falRequestInfo ?? (latestTask.falRequestId && latestTask.falEndpoint
      ? { requestId: latestTask.falRequestId, endpoint: latestTask.falEndpoint }
      : null)
    const latestCustomTaskInfo = customTaskInfo ?? (latestTask.customTaskId ? { taskId: latestTask.customTaskId } : null)
    if (latestTask.apiProvider === 'fal' && latestFalRequestInfo && isNetworkRecoverableError(err)) {
      updateTaskInStore(taskId, {
        ...createTaskErrorPatch(task, '与 fal.ai 的连接已断开，之后会继续查询任务结果。', Date.now()),
        falRequestId: latestFalRequestInfo.requestId,
        falEndpoint: latestFalRequestInfo.endpoint,
        falRecoverable: true,
      })
      scheduleFalRecovery(taskId)
    } else if (latestCustomTaskInfo && isNetworkRecoverableError(err)) {
      updateTaskInStore(taskId, {
        ...createTaskErrorPatch(task, '与自定义异步任务的连接已断开，之后会继续查询任务结果。', Date.now()),
        customTaskId: latestCustomTaskInfo.taskId,
        customRecoverable: true,
      })
      scheduleCustomRecovery(taskId)
    } else {
      let errorMessage = err instanceof Error ? err.message : String(err)
      const settings = useStore.getState().settings
      const profile = getTaskApiProfile(settings, latestTask)
      const usesApiProxy = profile?.apiProxy ?? settings.apiProxy
      const activeProfile = getActiveApiProfile(settings)
      const hintProfile = profile ?? {
        provider: latestTask.apiProvider ?? activeProfile.provider,
        apiMode: settings.apiMode,
        streamImages: activeProfile.streamImages,
        streamPartialImages: activeProfile.streamPartialImages,
      }
      const networkErrorHint = getApiRequestNetworkErrorHint(err, latestTask.startedAt ?? latestTask.createdAt, usesApiProxy, hintProfile)
      if (networkErrorHint && !errorMessage.includes(IMAGE_FETCH_CORS_HINT)) {
        errorMessage += `\n${networkErrorHint}`
      }
      updateTaskInStore(taskId, {
        ...createTaskErrorPatch(latestTask, errorMessage, Date.now()),
        ...getRawErrorPayload(err),
        ...(latestTask.imageRequests ? { imageRequests: latestTask.imageRequests?.map((item) => item.state === 'saved' || item.state === 'queued' ? item : { ...item, state: 'unknown' as const }) } : {}),
        ...(retryIndices && !incrementalResults ? {
          ...mergeRetriedTaskOutputs(task, retryIndices, { outputImages: [], outputErrors: retryIndices.map((_, requestIndex) => ({ requestIndex, error: errorMessage })) }),
          status: 'done' as const,
          error: null,
        } : {}),
        generationProgress: undefined,
        falRecoverable: false,
        customRecoverable: false,
      })
      // 批量任务不自动打开失败详情，避免连续弹窗打断
      if (!batchTaskIds.has(taskId)) useStore.getState().setDetailTaskId(taskId)
      showTaskFailureNotification(task)
    }
  } finally {
    if (taskQueueControllers.get(taskId) === queueController) taskQueueControllers.delete(taskId)
    if (taskExecutions.get(taskId) === execution) taskExecutions.delete(taskId)
    // 释放输入图片的内存缓存（已持久化到 IndexedDB，后续按需从 DB 加载）
    if (!taskExecutions.has(taskId)) {
      for (const imgId of task.inputImageIds) deleteCachedImage(imgId)
    }
  }
}

/** 更新内存任务并返回持久化完成信号；最终图片保存必须等待该信号。 */
export function updateTaskInStore(taskId: string, patch: Partial<TaskRecord>) {
  const { tasks, setTasks, defaultFavoriteCollectionId } = useStore.getState()
  const updated = tasks.map((t) =>
    t.id === taskId ? { ...t, ...normalizeFavoritePatch(t, patch, defaultFavoriteCollectionId) } : t,
  )
  const task = updated.find((t) => t.id === taskId)
  setTasks(updated)
  maybeOpenSupportPrompt(tasks, updated, taskId)
  const write = task ? putTask(task) : Promise.resolve(undefined)
  void write.catch(() => console.warn('任务记录保存失败，请检查本地存储空间'))
  return write
}

export function createFavoriteCollection(name: string) {
  const normalizedName = normalizeFavoriteCollectionName(name)
  if (!normalizedName) return null
  if (Array.from(normalizedName).length > 60) {
    useStore.getState().showToast('收藏夹名称最多 60 个字符', 'error')
    return null
  }
  const state = useStore.getState()
  const existing = state.favoriteCollections.find((collection) => collection.name === normalizedName)
  if (existing) return existing
  const now = Date.now()
  const collection: FavoriteCollection = { id: genId(), name: normalizedName, createdAt: now, updatedAt: now }
  state.setFavoriteCollections([...state.favoriteCollections, collection])
  state.showToast(`已创建收藏夹「${normalizedName}」`, 'success')
  return collection
}

export function renameFavoriteCollection(collectionId: string, name: string) {
  const normalizedName = normalizeFavoriteCollectionName(name)
  if (!normalizedName || collectionId === ALL_FAVORITES_COLLECTION_ID) return
  if (Array.from(normalizedName).length > 60) {
    useStore.getState().showToast('收藏夹名称最多 60 个字符', 'error')
    return
  }
  const { favoriteCollections, setFavoriteCollections, showToast } = useStore.getState()
  setFavoriteCollections(favoriteCollections.map((collection) =>
    collection.id === collectionId ? { ...collection, name: normalizedName, updatedAt: Date.now() } : collection,
  ))
  showToast('收藏夹名称已更新', 'success')
}

export async function updateTasksFavoriteCollections(taskIds: string[], collectionIds: string[]) {
  const ids = normalizeFavoriteCollectionIds(collectionIds)
  const uniqueTaskIds = Array.from(new Set(taskIds)).filter(Boolean)
  if (!uniqueTaskIds.length) return
  const { tasks, setTasks, clearSelection, showToast, defaultFavoriteCollectionId } = useStore.getState()
  const idSet = new Set(uniqueTaskIds)
  const changedTaskIds = new Set<string>()
  const updated = tasks.map((task) => {
    if (!idSet.has(task.id)) return task
    if (sameFavoriteCollectionIds(getTaskFavoriteCollectionIds(task, defaultFavoriteCollectionId), ids)) return task
    changedTaskIds.add(task.id)
    return { ...task, favoriteCollectionIds: ids, isFavorite: ids.length > 0 }
  })
  if (!changedTaskIds.size) {
    clearSelection()
    return
  }
  setTasks(updated)
  await Promise.all(updated.filter((task) => changedTaskIds.has(task.id)).map((task) => putTask(task)))
  clearSelection()
  showToast(ids.length ? '收藏夹已更新' : '已取消收藏', 'success')
}

export async function deleteFavoriteCollection(collectionId: string, deleteTasks = false) {
  const state = useStore.getState()
  const collection = state.favoriteCollections.find((item) => item.id === collectionId)
  const result = deleteFavoriteCollectionState({
    collections: state.favoriteCollections,
    defaultFavoriteCollectionId: state.defaultFavoriteCollectionId,
    activeFavoriteCollectionId: state.activeFavoriteCollectionId,
    selectedFavoriteCollectionIds: state.selectedFavoriteCollectionIds,
    selectedTaskIds: state.selectedTaskIds,
    tasks: state.tasks,
    collectionId,
    deleteTasks,
  })
  if (!collection || !result) return

  useStore.setState({
    favoriteCollections: result.collections,
    defaultFavoriteCollectionId: result.defaultFavoriteCollectionId,
    activeFavoriteCollectionId: result.activeFavoriteCollectionId,
    selectedFavoriteCollectionIds: result.selectedFavoriteCollectionIds,
    selectedTaskIds: result.selectedTaskIds,
  })
  if (result.updatedTasks.length) {
    const patches = new Map(result.updatedTasks.map((task) => [task.id, task]))
    const updated = useStore.getState().tasks.map((task) => {
      const patch = patches.get(task.id)
      return patch ? { ...task, favoriteCollectionIds: patch.favoriteCollectionIds, isFavorite: patch.isFavorite } : task
    })
    useStore.getState().setTasks(updated)
    await Promise.all(updated.filter((task) => patches.has(task.id)).map((task) => putTask(task)))
  }
  if (result.taskIdsToDelete.length) await removeMultipleTasks(result.taskIdsToDelete)
  useStore.getState().showToast(`已删除收藏夹「${collection.name}」`, 'success')
}

/** 按原编号和原尺寸语义补图；发送状态未知时先确认，重试记录写盘失败时保留原任务。 */
export async function retryTask(task: TaskRecord, requestIndex?: number, confirmUnknown = false) {
  const owner = getGalleryTaskOwner()
  const galleryOwnerId = owner ? await owner : undefined
  const { settings, tasks } = useStore.getState()
  const storedSource = tasks.find((item) => item.id === task.id)
  if (!storedSource || storedSource.status === 'running' || storedSource.falRecoverable || storedSource.customRecoverable) return
  // 旧中断记录可能没有逐图错误；选定补图前补齐槽位映射，避免把单张结果当成整批结果。
  const missingSlots = getTaskOutputSlots(storedSource).filter((slot) => !slot.imageId)
  const useSlots = !isAgentTask(storedSource) && missingSlots.length > 0 && (requestIndex !== undefined || storedSource.outputImages.length > 0 || Boolean(storedSource.outputErrors?.length))
  const source = useSlots ? { ...storedSource, outputErrors: missingSlots.map((slot) => ({ requestIndex: slot.requestIndex, error: slot.error })) } : storedSource
  const retryIndices = useSlots
    ? missingSlots.filter((slot) => requestIndex === undefined || slot.requestIndex === requestIndex).map((slot) => slot.requestIndex)
    : undefined
  if (requestIndex !== undefined && !retryIndices?.length) return
  const hasUnknownRequest = missingSlots.some((slot) =>
    (!retryIndices || retryIndices.includes(slot.requestIndex)) && isTaskOutputResultUnknown(source, slot))
  if (!confirmUnknown && hasUnknownRequest) {
    useStore.getState().setConfirmDialog({
      title: '确认重新生成未知结果？',
      message: '部分请求已经发送，但未确认最终结果，可能已计费。请先核对服务方记录；继续补图可能再次计费，已保存图片将保留。',
      confirmText: '确认补图', cancelText: '暂不重试',
      action: () => { void retryTask(source, requestIndex, true) },
    })
    return
  }
  const activeProfile = getTaskApiProfile(settings, source, true)
  if (!activeProfile) {
    useStore.getState().showToast('原任务的配置已不存在，或 API 路径、模型已改变或无法确认，请恢复原配置，或明确复用参数创建新任务。', 'error')
    return
  }
  const preservesOutputs = Boolean(retryIndices?.length && source.outputImages.length)
  const imageParameterMode = getImageParameterMode(activeProfile)
  // 旧版 CLI 关闭时也可能以 native 保存比例任务；明确的比例快照不能当作官方精确像素重发。
  if (isSiteOfficialImageProfile(activeProfile) && (source.params.imageAspectRatio !== undefined || source.imageParameterMode === 'composition')) {
    useStore.getState().showToast('原任务使用比例构图，当前图片组使用官方原生尺寸。请恢复原通道后补图，或复用参数创建新任务。', 'error')
    return
  }
  if (preservesOutputs && (source.imageParameterMode && source.imageParameterMode !== imageParameterMode
    || source.apiProvider && source.apiProvider !== activeProfile.provider)) {
    useStore.getState().showToast('当前配置的参数模式或服务商已改变，请恢复原配置后补图，或复用参数创建新任务；已有图片保持不变。', 'error')
    return
  }
  const grokInputError = getGrokImageInputError(activeProfile, source.inputImageIds.length, Boolean(source.maskImageId))
  if (grokInputError) {
    useStore.getState().showToast(grokInputError, 'error')
    return
  }
  const retrySettings = createSettingsForApiProfile(settings, activeProfile)
  const galleryTextToImage = source.sourceMode !== 'agent' && !source.inputImageIds.length && !source.maskImageId && (source.params.sitePixelSize === true || source.params.size === 'auto' && source.params.imageAspectRatio === undefined)
  const parameterError = getImageSubmissionError(source.params, retrySettings, 1, galleryTextToImage)
  if (parameterError) {
    useStore.getState().showToast(parameterError, 'error')
    return
  }
  const normalizedParams = normalizeParamsForSettings(source.params, retrySettings, { hasInputImages: source.inputImageIds.length > 0, galleryTextToImage })
  const shouldUseTransparentOutput = (normalizedParams.output_format === 'png' || normalizedParams.output_format === 'webp') && normalizedParams.transparent_output
  const taskParams = shouldUseTransparentOutput
    ? getTransparentRequestParams(normalizedParams)
    : { ...normalizedParams, transparent_output: false }
  // 同一任务共用参数快照，不能因补一个槽位而改写已完成图片的核对基准。
  const changedParams = getChangedParams(source.params, taskParams)
  // 旧任务仅补齐由原尺寸推导的比例不改变基准；真实尺寸或其他参数变化仍阻止混入已有图片。
  if (source.params.imageAspectRatio === undefined && changedParams.imageAspectRatio === getRequestedImageAspectRatio(source.params)) delete changedParams.imageAspectRatio
  if (activeProfile.provider === 'grok') {
    // 只豁免已知的缺省值补齐；显式值被修改或其他字段变化仍须拦截。
    if (source.params.resolution === undefined && changedParams.resolution === '1k') delete changedParams.resolution
    if (source.params.aspect_ratio === undefined && changedParams.aspect_ratio === '1:1') delete changedParams.aspect_ratio
  }
  if (preservesOutputs && Object.keys(changedParams).length) {
    useStore.getState().showToast('当前配置会改变原任务参数，请恢复原配置后补图，或复用参数创建新任务；已有图片保持不变。', 'error')
    return
  }
  const transparentMeta = taskParams.transparent_output && activeProfile.transparentBackgroundMethod === 'local'
    ? createTransparentOutputMeta(source.prompt.trim())
    : null
  const overwrite = !isAgentTask(source) && (source.status === 'error' || Boolean(retryIndices?.length))
  const taskId = overwrite ? source.id : genId()
  const startedAt = Date.now()
  const newTask: TaskRecord = {
    ...(overwrite ? source : {}),
    id: taskId,
    prompt: source.prompt,
    galleryOwnerId,
    // 保留旧图的原始核对基准；callImageApi 会为补图请求单独规范化缺省参数。
    params: preservesOutputs ? source.params : taskParams,
    apiProvider: activeProfile.provider,
    apiProfileId: activeProfile.id,
    apiConfigScope: source.apiProfileId ? getTaskApiConfigScope(source) : 'gallery',
    apiProfileName: activeProfile.name,
    apiMode: activeProfile.apiMode,
    apiModel: activeProfile.model,
    // 保留旧图时不以当前工具模型追认旧结果；新一轮完整生成才建立快照。
    apiImageModel: preservesOutputs ? source.apiImageModel : activeProfile.apiMode === 'responses' ? activeProfile.imageGenerationModel?.trim() ?? '' : undefined,
    // 历史缺少模式时继续保留未知，不能用本次补图模式追认此前结果。
    imageParameterMode: preservesOutputs ? source.imageParameterMode : imageParameterMode,
    inputImageIds: [...source.inputImageIds],
    maskTargetImageId: source.maskTargetImageId ?? null,
    maskImageId: source.maskImageId ?? null,
    transparentOutput: transparentMeta?.transparentOutput,
    transparentPrompt: transparentMeta?.effectivePrompt,
    outputImages: retryIndices ? source.outputImages : [],
    outputErrors: retryIndices ? source.outputErrors : undefined,
    transparentOriginalImages: retryIndices ? source.transparentOriginalImages : undefined,
    actualParams: retryIndices ? source.actualParams : undefined,
    actualParamsByImage: retryIndices ? source.actualParamsByImage : undefined,
    revisedPromptByImage: retryIndices ? source.revisedPromptByImage : undefined,
    rawImageUrls: retryIndices ? source.rawImageUrls : undefined,
    imageRequests: retryIndices ? getTaskOutputSlots(source).map((slot) => retryIndices.includes(slot.requestIndex)
      ? { state: 'queued' as const, queuedAt: startedAt }
      : source.imageRequests?.[slot.requestIndex] ?? { state: slot.imageId ? 'saved' as const : source.error === '请求中断' ? 'unknown' as const : 'failed' as const, queuedAt: source.startedAt ?? source.createdAt }) : undefined,
    generationProgress: undefined,
    rawResponsePayload: undefined,
    streamPartialImageIds: undefined,
    falRequestId: undefined,
    falEndpoint: undefined,
    falRecoverable: false,
    customTaskId: undefined,
    customRecoverable: false,
    status: 'running',
    error: null,
    createdAt: overwrite ? source.createdAt : startedAt,
    startedAt,
    finishedAt: null,
    elapsed: null,
  }

  if (overwrite) {
    taskQueueControllers.get(taskId)?.abort()
    taskQueueControllers.delete(taskId)
    taskExecutions.delete(taskId)
    // 覆盖后不再属于原批量，完成时应正常提示
    batchTaskIds.delete(taskId)
    clearOpenAIWatchdogTimer(taskId)
    clearFalRecoveryTimer(taskId)
    clearCustomRecoveryTimer(taskId)
    useStore.getState().setTaskStreamPreview(taskId)
  }
  useStore.getState().setTasks(overwrite
    ? tasks.map((item) => item.id === taskId ? newTask : item)
    : [newTask, ...tasks])
  try {
    await putTask(newTask)
  } catch (err) {
    const current = useStore.getState()
    const staged = current.tasks.find((item) => item.id === taskId)
    if (staged?.status === 'running' && staged.startedAt === startedAt) {
      // 写盘期间的收藏操作也可能把暂存的“生成中”写入数据库；同时还原持久化记录。
      const restored = staged === newTask ? storedSource : { ...storedSource, isFavorite: staged.isFavorite, favoriteCollectionIds: staged.favoriteCollectionIds }
      current.setTasks(overwrite ? current.tasks.map((item) => item.id === taskId ? restored : item) : current.tasks.filter((item) => item.id !== taskId))
      if (staged !== newTask) {
        try {
          if (overwrite) await putTask(restored)
          else await dbDeleteTask(taskId)
        } catch {
          current.showToast('保存任务失败，本地记录还原失败，请检查存储空间', 'error')
          return
        }
      }
    }
    current.showToast(`保存任务失败：${err instanceof Error ? err.message : String(err)}`, 'error')
    return
  }
  if (overwrite && !retryIndices) {
    void deleteUnreferencedImageIds([
      ...source.outputImages,
      ...(source.transparentOriginalImages ?? []),
      ...(source.streamPartialImageIds ?? []),
    ])
  }

  executeTask(taskId, retryIndices)
}

let regenerationSubmitting = false

/** 打开两种操作共用的独立面板，修改仅用本次要求，重生成追加可选要求；不改原图及其他草稿。 */
export function openImageRegeneration(targets: ImageRegenerationTarget[], mode: ImageRegenerationDraft['mode'] = 'edit') {
  const state = useStore.getState()
  if (!targets.length) { state.showToast('请选择已生成的图片', 'error'); return }
  const source = state.tasks.find((task) => task.id === targets[0].taskId)
  if (!source) { state.showToast('来源任务已不存在', 'error'); return }
  state.setImageRegeneration({
    targets, mode, prompt: '', promptMode: mode === 'rerun' ? 'append' : 'replace', count: 1,
    ...(targets.length === 1 ? { params: { ...source.params, n: 1 } } : {}),
  })
  state.setLightboxImageId(null)
}

/** 校验整批来源与配置后复用现有持久化、请求执行及批量队列；不清空任何输入草稿，不覆盖历史图。 */
export async function submitImageRegeneration(draft: ImageRegenerationDraft): Promise<string[]> {
  if (regenerationSubmitting) throw new Error('重生成提交中，请勿重复提交')
  regenerationSubmitting = true
  let batchId = 0
  try {
    const state = useStore.getState()
    if (state.batchProgress) throw new Error('已有批量任务进行中，请完成或停止后再提交')
    if (!draft.targets.length) throw new Error('请选择来源图片')
    if (new Set(draft.targets.map((target) => `${target.taskId}:${target.requestIndex}`)).size !== draft.targets.length) throw new Error('请勿重复选择同一来源图片')
    const settings = normalizeSettings(state.settings)
    const jobs = draft.targets.map((target) => {
      const source = state.tasks.find((task) => task.id === target.taskId)
      if (!source) throw new Error('来源任务已不存在，请重新选择')
      const job = buildImageRegenerationJob(source, target, draft)
      const selected = draft.profile ? (draft.profile.scope === 'agent' ? settings.agentProfiles : settings.profiles).find((profile) => profile.id === draft.profile!.id) : null
      const profileSource = selected && draft.profile ? { ...source, apiProfileId: selected.id, apiConfigScope: draft.profile.scope, apiModel: draft.profile.model, apiMode: selected.apiMode, apiImageModel: selected.apiMode === 'responses' ? selected.imageGenerationModel?.trim() ?? '' : undefined } : source
      const profile = draft.profile && !selected ? null : getTaskApiProfile(settings, profileSource, true)
      if (!profile) throw new Error('原配置或模型已不可用，请在面板主动选择可用配置和模型')
      const profileError = validateApiProfile(profile)
      if (profileError) throw new Error(`请完善配置：${profileError}`)
      // 批量沿用参数也须逐图检查；不能仅依赖当前预览图的控件禁用态。
      const outputError = Object.values(getImageOutputIssues(job.params, profile))[0]
      if (outputError) throw new Error(outputError)
      const requestSettings = createSettingsForApiProfile(settings, profile)
      const galleryTextToImage = !job.inputImageIds.length && !job.maskImageId && job.params.imageAspectRatio === undefined
      const parameterError = getImageSubmissionError(job.params, requestSettings, draft.targets.length, galleryTextToImage)
      if (parameterError) throw new Error(parameterError)
      const inputError = getGrokImageInputError(profile, job.inputImageIds.length, Boolean(job.maskImageId))
      if (inputError) throw new Error(inputError)
      return { source, target, job, profile, requestSettings, galleryTextToImage, scope: draft.profile?.scope ?? getTaskApiConfigScope(source) }
    })
    // 所有图片在发送前检查可读性，避免半批已经计费才发现后半批参考图丢失。
    for (const entry of jobs) {
      for (const imageId of [...entry.job.inputImageIds, ...(entry.job.maskImageId ? [entry.job.maskImageId] : [])]) {
        if (draft.annotation?.image.id === imageId) continue
        if (!await ensureImageCached(imageId)) throw new Error('来源参考图或遮罩已不存在，请重新选择')
      }
    }
    if (draft.annotation) {
      const id = await storeImage(draft.annotation.image.dataUrl, 'upload')
      cacheImage(id, draft.annotation.image.dataUrl)
      for (const entry of jobs) entry.job.inputImageIds = [id]
    }
    const groupId = genId()
    const ids: string[] = []
    /** 持久化成功后才进入既有发送入口；创建期间来源删除则中止，避免发送已失效的选择。 */
    const startTask = async (index: string) => {
      const entry = jobs[Number(index)]
      const latestSource = useStore.getState().tasks.find((task) => task.id === entry.source.id)
      if (!latestSource) throw new Error('来源任务已被删除，停止提交')
      buildImageRegenerationJob(latestSource, entry.target, draft)
      const normalizedParams = normalizeParamsForSettings(entry.job.params, entry.requestSettings, { hasInputImages: entry.job.inputImageIds.length > 0, galleryTextToImage: entry.galleryTextToImage })
      const params = normalizedParams.transparent_output ? getTransparentRequestParams(normalizedParams) : normalizedParams
      const transparentMeta = params.transparent_output && entry.profile.transparentBackgroundMethod === 'local' ? createTransparentOutputMeta(entry.job.prompt) : null
      const createdAt = Date.now()
      const task: TaskRecord = {
        ...entry.job, params,
        id: genId(), regeneration: { ...entry.target, mode: draft.mode, groupId },
        apiProvider: entry.profile.provider, apiProfileId: entry.profile.id, apiConfigScope: entry.scope,
        apiProfileName: entry.profile.name, apiMode: entry.profile.apiMode, apiModel: entry.profile.model,
        apiImageModel: entry.profile.apiMode === 'responses' ? entry.profile.imageGenerationModel?.trim() ?? '' : undefined,
        imageParameterMode: getImageParameterMode(entry.profile),
        transparentOutput: transparentMeta?.transparentOutput, transparentPrompt: transparentMeta?.effectivePrompt,
        outputImages: [], status: 'running', error: null, createdAt, startedAt: createdAt, finishedAt: null, elapsed: null,
      }
      const owner = getGalleryTaskOwner()
      if (owner) task.galleryOwnerId = await owner
      await putTask(task)
      if (!useStore.getState().tasks.some((item) => item.id === entry.source.id)) {
        await dbDeleteTask(task.id)
        throw new Error('来源任务已被删除，停止提交')
      }
      useStore.getState().setTasks([task, ...useStore.getState().tasks])
      ids.push(task.id)
      if (batchId) batchTaskIds.add(task.id)
      void executeTask(task.id)
      return task.id
    }
    if (jobs.length === 1) await startTask('0')
    else {
      batchId = beginBatch(jobs.length)
      const limit = settings.batchPromptMode === 'queue' ? 1 : settings.batchPromptConcurrencyLimited ? settings.batchPromptConcurrency : jobs.length
      let startError: unknown
      await runBatchPrompts(batchId, jobs.map((_, index) => String(index)), limit, async (index) => {
        try { return await startTask(index) }
        catch (err) { startError = err; throw err }
      })
      // 一张也未保存时保留面板草稿；已有结果则沿用队列的逐项失败提示，避免重复请求成功项。
      if (!ids.length && startError) throw startError
    }
    return ids
  } finally {
    if (batchId) endBatch(batchId)
    regenerationSubmitting = false
  }
}

/** 复用任务参数与可用配置；站点模式不临时启用外站历史连接，也不迁移其密钥。 */
export async function reuseConfig(task: TaskRecord) {
  const { settings, setPrompt, setParams, setInputImages, setMaskDraft, clearMaskDraft, showToast, setConfirmDialog, setReusedTaskApiProfile } = useStore.getState()
  const normalizedSettings = normalizeSettings(settings)
  const currentProfile = getActiveApiProfile(settings)
  const taskProfile = normalizedSettings.reuseTaskApiProfileTemporarily ? getTaskApiProfile(normalizedSettings, task) : null
  const matchedProfile = taskProfile && (!IS_SITE_MODE || isSiteApiProfile(taskProfile)) && (!isPresetConfigOnlyEnabled() || isPresetProfile(taskProfile.id)) ? taskProfile : null
  const scope = getTaskApiConfigScope(task)
  const shouldTemporarilyReuseProfile = Boolean(matchedProfile && (scope === 'agent' || matchedProfile.id !== currentProfile.id))
  const missingReusedProfile = normalizedSettings.reuseTaskApiProfileTemporarily && !matchedProfile
  const taskProfileName = matchedProfile?.name ?? getTaskApiProfileName(task)
  // 复用当前配置时，任务所用模型仍在模型列表中则同步切换首页选中的模型；临时复用其他配置时模型只随复用状态生效
  const currentProfileRecord = normalizedSettings.profiles.find((item) => item.id === currentProfile.id)
  if (!shouldTemporarilyReuseProfile && task.apiModel && currentProfileRecord && currentProfileRecord.selectedModel !== task.apiModel && splitModelList(currentProfileRecord.model).includes(task.apiModel)) {
    useStore.getState().setSettings({
      profiles: normalizedSettings.profiles.map((item) => item.id === currentProfile.id ? { ...item, selectedModel: task.apiModel } : item),
    })
  }
  const reuseSettings = normalizeSettings(useStore.getState().settings)
  const paramsSettings = shouldTemporarilyReuseProfile && matchedProfile ? createSettingsForApiProfile(reuseSettings, matchedProfile) : reuseSettings

  setParams(normalizeParamsForSettings(task.params, paramsSettings, { hasInputImages: task.inputImageIds.length > 0, galleryTextToImage: !task.inputImageIds.length && !task.maskImageId && task.params.imageAspectRatio === undefined }))
  setReusedTaskApiProfile(
    shouldTemporarilyReuseProfile && matchedProfile ? matchedProfile.id : null,
    missingReusedProfile,
    taskProfileName,
    shouldTemporarilyReuseProfile && matchedProfile ? matchedProfile.model : null,
    scope,
  )
  clearMaskDraft()

  // 恢复输入图片
  const imgs: InputImage[] = []
  for (const imgId of task.inputImageIds) {
    const dataUrl = await ensureImageCached(imgId)
    if (dataUrl) {
      imgs.push({ id: imgId, dataUrl })
    }
  }
  setInputImages(imgs)
  // 部分参考图可能已被删除，按图片 id 重新对齐提示词中的图片序号，避免评论和提及错位到其他图片
  setPrompt(remapImageMentionsForOrder(task.prompt, task.inputImageIds.map((id) => ({ id, dataUrl: '' })), useStore.getState().inputImages))
  const maskTargetImageId = task.maskTargetImageId ?? (task.maskImageId ? task.inputImageIds[0] : null)
  if (maskTargetImageId && task.maskImageId && imgs.some((img) => img.id === maskTargetImageId)) {
    const maskDataUrl = await ensureImageCached(task.maskImageId)
    if (maskDataUrl) {
      setMaskDraft({
        targetImageId: maskTargetImageId,
        maskDataUrl,
        updatedAt: Date.now(),
      })
    } else {
      clearMaskDraft()
    }
  } else {
    clearMaskDraft()
  }
  if (missingReusedProfile) {
    setConfirmDialog({
      title: '找不到 API 配置',
      message: `找不到复用任务所使用的 API 配置「${taskProfileName}」，要使用当前的 API 配置「${currentProfile.name}」提交任务吗？`,
      confirmText: '使用当前配置提交',
      cancelText: '放弃提交',
      action: () => {
        void submitTask({ useCurrentApiProfileWhenReusedMissing: true })
      },
    })
    return
  }

  showToast(
    shouldTemporarilyReuseProfile && matchedProfile
      ? `已临时复用该任务的 API 配置「${matchedProfile.name}」`
      : '已复用配置到输入框',
    'success',
  )
}

/** 编辑输出：将输出图加入输入 */
export async function editOutputs(task: TaskRecord) {
  const { inputImages, addInputImage, showToast } = useStore.getState()
  if (!task.outputImages?.length) return

  let added = 0
  for (const imgId of task.outputImages) {
    if (inputImages.find((i) => i.id === imgId)) continue
    const dataUrl = await ensureImageCached(imgId)
    if (dataUrl) {
      addInputImage({ id: imgId, dataUrl })
      added++
    }
  }
  showToast(`已添加 ${added} 张输出图到输入`, 'success')
}

function getAgentRoundDeletionTaskIds(conversation: AgentConversation, round: AgentRound, tasks: TaskRecord[]) {
  const messageIds = new Set(conversation.messages.filter((message) => message.roundId === round.id).map((message) => message.id))
  messageIds.add(round.userMessageId)
  if (round.assistantMessageId) messageIds.add(round.assistantMessageId)
  return uniqueIds([
    ...round.outputTaskIds,
    ...conversation.messages
      .filter((message) => messageIds.has(message.id))
      .flatMap((message) => message.outputTaskIds ?? []),
    ...tasks
      .filter((task) => task.agentRoundId === round.id || Boolean(task.agentMessageId && messageIds.has(task.agentMessageId)))
      .map((task) => task.id),
  ])
}

function hasRunningAgentDeletionWork(conversationId: string, roundIds: Set<string>, taskIds: Set<string>, state: AppState) {
  const conversation = state.agentConversations.find((item) => item.id === conversationId)
  if (conversation?.rounds.some((round) => roundIds.has(round.id) && round.status === 'running')) return true
  if (state.tasks.some((task) => taskIds.has(task.id) && task.status === 'running')) return true
  for (const roundId of roundIds) {
    const key = getAgentRoundControllerKey(conversationId, roundId)
    const round = conversation?.rounds.find((item) => item.id === roundId)
    const controller = agentRoundControllers.get(key)
    if (controller && !controller.signal.aborted) return true
    if (agentRecoveryContinuations.has(key) && round?.status !== 'done' && round?.error !== AGENT_STOPPED_MESSAGE) return true
  }
  return false
}

function cleanDeletedAgentReferences(conversation: AgentConversation, taskIds: Set<string>, assistantMessageIds: Set<string>, now: number) {
  let changed = false
  const rounds = conversation.rounds.map((round) => {
    const outputTaskIds = round.outputTaskIds.filter((taskId) => !taskIds.has(taskId))
    const clearAssistantMessage = Boolean(round.assistantMessageId && assistantMessageIds.has(round.assistantMessageId))
    if (outputTaskIds.length === round.outputTaskIds.length && !clearAssistantMessage) return round
    changed = true
    return {
      ...round,
      ...(clearAssistantMessage ? { assistantMessageId: undefined } : {}),
      outputTaskIds,
    }
  })
  const messages = conversation.messages.map((message) => {
    if (!message.outputTaskIds?.some((taskId) => taskIds.has(taskId))) return message
    changed = true
    return { ...message, outputTaskIds: message.outputTaskIds.filter((taskId) => !taskIds.has(taskId)) }
  })
  return changed ? { ...conversation, rounds, messages, updatedAt: now } : conversation
}

async function deleteAgentRoundAndTasks(conversationId: string, roundId: string): Promise<AgentDeletionResult> {
  const state = useStore.getState()
  const conversation = state.agentConversations.find((item) => item.id === conversationId)
  const round = conversation?.rounds.find((item) => item.id === roundId)
  if (!conversation || !round) return 'not-found'

  const taskIds = new Set(getAgentRoundDeletionTaskIds(conversation, round, state.tasks))
  if (hasRunningAgentDeletionWork(conversationId, new Set([roundId]), taskIds, state)) return 'running'

  let deleted = false
  try {
    await removeTasks([...taskIds], (latest, deletedTaskIds) => {
      const latestConversation = latest.agentConversations.find((item) => item.id === conversationId)
      const latestRound = latestConversation?.rounds.find((item) => item.id === roundId)
      if (!latestConversation || !latestRound) return null

      const oldActivePath = getActiveAgentRounds(latestConversation)
      const nextConversation = deleteAgentRoundFromConversation(latestConversation, roundId)
      const newActivePath = getActiveAgentRounds(nextConversation)
      const removedMessageIds = new Set([
        latestRound.userMessageId,
        ...(latestRound.assistantMessageId ? [latestRound.assistantMessageId] : []),
        ...latestConversation.messages.filter((message) => message.roundId === roundId).map((message) => message.id),
      ])
      const removedAssistantMessageIds = new Set(latestConversation.messages
        .filter((message) => message.role === 'assistant' && removedMessageIds.has(message.id))
        .map((message) => message.id))
      if (latestRound.assistantMessageId) removedAssistantMessageIds.add(latestRound.assistantMessageId)
      const now = Date.now()
      const agentConversations = latest.agentConversations.map((item) => {
        const candidate = item.id === conversationId
          ? { ...nextConversation, messages: nextConversation.messages.filter((message) => !removedMessageIds.has(message.id)) }
          : item
        return cleanDeletedAgentReferences(candidate, deletedTaskIds, removedAssistantMessageIds, now)
      })
      const agentInputDrafts = remapAgentInputDraftMentionsForPathChange(latest.agentInputDrafts, conversationId, oldActivePath, newActivePath)
      deleted = true
      return {
        agentConversations,
        agentInputDrafts,
        ...(latest.activeAgentConversationId === conversationId && latest.appMode === 'agent'
          ? { prompt: remapAgentRoundMentionsForPathChange(latest.prompt, oldActivePath, newActivePath) }
          : {}),
        agentEditingRoundId: latest.agentEditingRoundId === roundId ? null : latest.agentEditingRoundId,
      }
    })
  } catch (err) {
    if (!deleted) throw err
    console.warn('Agent 轮次已删除，但持久化或图片清理失败', err)
    return 'deleted-with-warning'
  }
  return deleted ? 'deleted' : 'not-found'
}

async function deleteAgentAssistantMessageAndTasks(conversationId: string, messageId: string): Promise<AgentDeletionResult> {
  const state = useStore.getState()
  const conversation = state.agentConversations.find((item) => item.id === conversationId)
  const message = conversation?.messages.find((item) => item.id === messageId && item.role === 'assistant')
  if (!conversation || !message) return 'not-found'

  const round = conversation.rounds.find((item) => item.id === message.roundId)
  const taskIds = new Set(uniqueIds([
    ...(message.outputTaskIds ?? []),
    ...(round ? getAgentRoundDeletionTaskIds(conversation, round, state.tasks) : []),
    ...state.tasks.filter((task) => task.agentMessageId === messageId).map((task) => task.id),
  ]))
  const referencedRoundIds = new Set([
    message.roundId,
    ...conversation.rounds.filter((item) => item.assistantMessageId === messageId).map((item) => item.id),
  ])
  if (hasRunningAgentDeletionWork(conversationId, referencedRoundIds, taskIds, state)) return 'running'

  let deleted = false
  try {
    await removeTasks([...taskIds], (latest, deletedTaskIds) => {
      const latestConversation = latest.agentConversations.find((item) => item.id === conversationId)
      const latestMessage = latestConversation?.messages.find((item) => item.id === messageId && item.role === 'assistant')
      if (!latestConversation || !latestMessage) return null

      const now = Date.now()
      const assistantMessageIds = new Set([messageId])
      const agentConversations = latest.agentConversations.map((item) => {
        const candidate = item.id === conversationId
          ? { ...item, messages: item.messages.filter((current) => current.id !== messageId), updatedAt: now }
          : item
        return cleanDeletedAgentReferences(candidate, deletedTaskIds, assistantMessageIds, now)
      })
      deleted = true
      return { agentConversations }
    })
  } catch (err) {
    if (!deleted) throw err
    console.warn('Agent 消息已删除，但持久化或图片清理失败', err)
    return 'deleted-with-warning'
  }
  return deleted ? 'deleted' : 'not-found'
}

type TaskDeletionStateUpdater = (state: AppState, taskIds: Set<string>) => Partial<AppState> | null

/** 删除指定任务及既有资源引用，同时清理对应分组归属，不影响其他分组内容。 */
async function removeTasks(taskIds: string[], updateState?: TaskDeletionStateUpdater) {
  const toDelete = new Set(taskIds)
  let deletedTasks: TaskRecord[] = []
  useStore.setState((state) => {
    deletedTasks = state.tasks.filter((task) => toDelete.has(task.id))
    const streamPreviews = { ...state.streamPreviews }
    const streamPreviewSlots = { ...state.streamPreviewSlots }
    for (const taskId of toDelete) {
      delete streamPreviews[taskId]
      delete streamPreviewSlots[taskId]
    }
    return {
      tasks: state.tasks.filter((task) => !toDelete.has(task.id)),
      galleryGroups: state.galleryGroups.map((group) => ({ ...group, taskIds: group.taskIds.filter((id) => !toDelete.has(id)) })),
      selectedTaskIds: state.selectedTaskIds.filter((id) => !toDelete.has(id)),
      streamPreviews,
      streamPreviewSlots,
    }
  })
  if (deletedTasks.length === 0 && !updateState) return 0

  const deletedImageIds = new Set<string>()
  for (const task of deletedTasks) {
    addTaskReferencedImageIds(deletedImageIds, task)
    const controller = task.agentConversationId && task.agentRoundId
      ? agentRoundControllers.get(getAgentRoundControllerKey(task.agentConversationId, task.agentRoundId))
      : undefined
    if (controller) deletedActiveAgentTasks.set(task.id, { task, controller })
    clearFalRecoveryTimer(task.id)
    clearCustomRecoveryTimer(task.id)
    clearOpenAIWatchdogTimer(task.id)
    taskExecutions.delete(task.id)
    taskQueueControllers.get(task.id)?.abort()
    taskQueueControllers.delete(task.id)
  }

  const previousConversations = useStore.getState().agentConversations
  const cleanup = scrubAgentOutputPayloadsForDeletedTasks(deletedTasks)
  if (updateState) useStore.setState((state) => updateState(state, toDelete) ?? state)
  await persistTaskDeletionCleanup(deletedTasks.map((task) => task.id), {
    updatedTasks: cleanup.updatedTasks,
    conversationChanges: getAgentConversationChanges(previousConversations, useStore.getState().agentConversations),
  })
  await deleteUnreferencedImageIds(deletedImageIds)
  return deletedTasks.length
}

/** 删除多条任务 */
export async function removeMultipleTasks(taskIds: string[]) {
  if (!taskIds.length) return

  const deletedCount = await removeTasks(taskIds)
  if (deletedCount === 0) return
  useStore.getState().showToast(`已删除 ${deletedCount} 个任务`, 'success')
}

/** 删除所有失败任务 */
export async function clearFailedTasks(taskIds?: string[]) {
  const targetTaskIds = taskIds ? new Set(taskIds) : null
  const failedTasks = useStore.getState().tasks
    .filter((task) => taskMatchesFilterStatus(task, 'error') && (!targetTaskIds || targetTaskIds.has(task.id)))
  const failedTaskIds = failedTasks
    .filter((task) => task.status === 'error')
    .map((task) => task.id)
  const partialFailedTaskIds = new Set(
    failedTasks
      .filter((task) => task.status !== 'error' && taskHasOutputErrors(task))
      .map((task) => task.id),
  )

  if (failedTaskIds.length) await removeMultipleTasks(failedTaskIds)
  if (partialFailedTaskIds.size) {
    const { tasks, setTasks, selectedTaskIds, setSelectedTaskIds, showToast } = useStore.getState()
    const updated = tasks.map((task) => partialFailedTaskIds.has(task.id) ? { ...task, outputErrors: undefined } : task)
    setTasks(updated)
    const nextSelectedTaskIds = selectedTaskIds.filter((id) => !partialFailedTaskIds.has(id))
    if (nextSelectedTaskIds.length !== selectedTaskIds.length) setSelectedTaskIds(nextSelectedTaskIds)
    await Promise.all(updated.filter((task) => partialFailedTaskIds.has(task.id)).map((task) => putTask(task)))
    showToast(`已清除 ${partialFailedTaskIds.size} 条部分失败记录`, 'success')
  }
}

/** 删除单条任务 */
export async function removeTask(task: TaskRecord) {
  const deletedCount = await removeTasks([task.id])
  if (deletedCount === 0) return
  useStore.getState().showToast('任务已删除', 'success')
}

/** 清空数据选项 */
export interface ClearOptions {
  clearConfig?: boolean
  clearTasks?: boolean
}

/** 按用户选项清空数据；仅清配置时保留分组，清任务时同时移除归属。 */
export async function clearData(options: ClearOptions = { clearConfig: true, clearTasks: true }) {
  const { setTasks, clearInputImages, clearMaskDraft, setSettings, showToast } = useStore.getState()
  // 清空后剩余的批量提示词已没有对应的任务、配置或图片，直接结束批量
  if (useStore.getState().batchProgress) endBatch(activeBatchId)

  if (options.clearTasks) {
    // 在任何异步清理前移除任务并失效执行，取消回调和迟到结果不能重新写回已清空的数据。
    taskExecutions.clear()
    setTasks([])
    useStore.setState({
      agentConversations: [],
      galleryGroups: [],
      activeGalleryGroupId: null,
      galleryGroupDialog: null,
      activeAgentConversationId: null,
      supportPromptOpen: false,
      supportPromptSkippedForImportedData: false,
    })
    for (const controller of taskQueueControllers.values()) controller.abort()
    taskQueueControllers.clear()
    for (const controller of agentRoundControllers.values()) controller.abort()
    agentRoundControllers.clear()
    await dbClearTasks()
    await flushAgentConversationsToIndexedDB()
    await dbClearAgentConversations()
    await clearImages()
    clearImageCaches()
    clearInputImages()
    clearMaskDraft()
  }

  if (options.clearConfig) {
    const presetConfig = getPresetConfig()
    useStore.setState({
      dismissedPresetProfileIds: [],
      dismissedPresetProviderIds: [],
      dismissedCodexCliPrompts: [],
      supportPromptDismissed: false,
    })
    if (presetConfig) {
      useStore.setState({ settings: { ...DEFAULT_SETTINGS } })
      await useStore.getState().setPresetImportedSettings(presetConfig)
    } else {
      setSettings({ ...DEFAULT_SETTINGS })
    }
    useStore.setState({ params: { ...DEFAULT_PARAMS }, galleryParams: { ...DEFAULT_PARAMS }, agentParams: { ...DEFAULT_PARAMS } })
  }

  showToast('所选数据已清空', 'success')
}

async function completeRecoveredCustomTask(task: TaskRecord, result: Awaited<ReturnType<typeof getCustomQueuedImageResult>>) {
  const latest = useStore.getState().tasks.find((item) => item.id === task.id)
  if (!latest || latest.status === 'done' || latest.error === AGENT_STOPPED_MESSAGE) return
  if (latest.status !== 'running' && !latest.customRecoverable) return

  const { outputIds, outputDataUrls, outputImageSizes, transparentOriginalImageIds } = await storeTaskOutputImages(task, result.images)
  const actualParamsList = await resolveImageSizeParamsList(outputDataUrls, undefined, outputImageSizes)
  const latestBeforeUpdate = useStore.getState().tasks.find((item) => item.id === task.id)
  if (!latestBeforeUpdate || latestBeforeUpdate.status === 'done' || latestBeforeUpdate.error === AGENT_STOPPED_MESSAGE || (latestBeforeUpdate.status !== 'running' && !latestBeforeUpdate.customRecoverable)) {
    await deleteUnreferencedImageIds([...outputIds, ...(transparentOriginalImageIds ?? [])])
    return
  }

  updateTaskInStore(task.id, {
    outputImages: outputIds,
    transparentOriginalImages: transparentOriginalImageIds,
    actualParams: firstActualParams(actualParamsList),
    actualParamsByImage: mapActualParamsByImage(outputIds, actualParamsList),
    revisedPromptByImage: undefined,
    ...createTaskDonePatch(task, Date.now()),
    customRecoverable: false,
  })
  useStore.getState().showToast(`自定义异步任务已恢复，共 ${outputIds.length} 张图片`, 'success')
  if (!isAgentTask(task)) showTaskCompletionNotification('图像生成完成', `自定义异步任务已恢复，共 ${outputIds.length} 张图片。`)
  else void continueRecoveredAgentRound(task.id)
}

async function recoverCustomTask(taskId: string) {
  const { settings, tasks } = useStore.getState()
  const task = tasks.find((item) => item.id === taskId)
  if (!task || !task.customTaskId || task.status === 'done') return

  const profile = getCustomRecoveryProfile(settings, task)
  const customProvider = profile ? getCustomProviderDefinition(settings, profile.provider) : null
  if (!profile || !customProvider?.poll) {
    scheduleCustomRecovery(taskId)
    return
  }

  try {
    const result = await getCustomQueuedImageResult(profile, customProvider, task.customTaskId, task.params)
    clearCustomRecoveryTimer(taskId)
    await completeRecoveredCustomTask(task, result)
  } catch (err) {
    clearCustomRecoveryTimer(taskId)
    if (!useStore.getState().tasks.some((item) => item.id === taskId)) return
    const error = err instanceof Error ? err.message : String(err)
    updateTaskInStore(taskId, {
      ...createTaskErrorPatch(task, error, Date.now()),
      ...getRawErrorPayload(err),
      customRecoverable: false,
    })
    showTaskFailureNotification(task)
    if (isAgentTask(task)) void continueRecoveredAgentRound(taskId)
  }
}

/** 导出选项 */
export interface ExportOptions {
  exportConfig?: boolean
  exportTasks?: boolean
}

/** 生成分卷备份；导出任务前提交本页会话修改，再从数据库读取各标签页已保存的记录。 */
export async function exportData(options: ExportOptions = { exportConfig: true, exportTasks: true }) {
  // 导出全程可取消：网页版放弃后续下载，客户端丢弃正在写入的临时文件
  const signal = startDataProgress('export', true)
  let savedParts = 0
  try {
    const state = useStore.getState()
    if (options.exportTasks && hasActiveDataOperations(state.tasks, state.agentConversations)) throw new Error('有任务正在进行，完成或停止后再导出。')
    if (options.exportTasks) await flushAgentConversationsToIndexedDB()
    const tasks = options.exportTasks ? await getAllTasks() : []
    const agentConversations = options.exportTasks ? await getAllAgentConversations() : []
    const imageIds = options.exportTasks ? await getAllImageIds() : []
    const { settings, favoriteCollections, defaultFavoriteCollectionId } = state
    const exportedAt = Date.now()
    const params = {
      options,
      exportedAt,
      settings,
      tasks,
      imageTasks: tasks,
      galleryGroups: state.galleryGroups,
      favoriteCollections,
      defaultFavoriteCollectionId,
      agentConversations: options.exportTasks ? getPersistableAgentConversations(agentConversations) : [],
    }
    // 进度回调中检查取消，逐张读取时也能及时中断
    const imageSizes = await getExportImageSizes(imageIds, (done) => {
      throwIfAborted(signal)
      updateDataProgress('统计图片', done, imageIds.length, 'image')
    })
    throwIfAborted(signal)
    const plan = getExportZipPlan(params, imageSizes)
    const backupId = `${exportedAt}`
    // 客户端分卷备份时先选择目录，一次写入全部分卷，替代浏览器的多文件下载
    if (isTauri && plan.length > 1) updateDataProgress('选择保存位置')
    const dir = isTauri && plan.length > 1 ? await pickSaveDir() : null
    if (isTauri && plan.length > 1 && !dir) return
    let savedPath = ''
    const imageTotal = plan.reduce((sum, part) => sum + part.imageIds.length, 0)
    let imagesRead = 0

    for (let index = 0; index < plan.length; index++) {
      const partNumber = index + 1
      const partLabel = plan.length > 1 ? `（第 ${partNumber} / ${plan.length} 卷）` : ''
      throwIfAborted(signal)
      const { images, thumbnailsByImageId } = await readExportImages(plan[index].imageIds, (done) => {
        throwIfAborted(signal)
        updateDataProgress(`读取图片${partLabel}`, imagesRead + done, imageTotal, 'image')
      })
      imagesRead += plan[index].imageIds.length
      throwIfAborted(signal)
      updateDataProgress(`打包${partLabel}`)

      const result = await buildExportZip({
        ...params,
        tasks: plan[index].tasks,
        agentConversations: plan[index].agentConversations,
        images,
        thumbnailsByImageId,
        includeManifestData: plan[index].includeBaseData,
        backupPart: plan.length > 1 ? { id: backupId, index: partNumber, total: plan.length } : undefined,
      })
      const suffix = plan.length > 1 ? `_${String(plan.length).padStart(2, '0')}parts_part${String(partNumber).padStart(2, '0')}` : ''
      const fileName = `gpt-image-playground-backup_${formatExportFileTime(new Date(exportedAt))}${suffix}.zip`
      throwIfAborted(signal)
      updateDataProgress(`保存文件${partLabel}`)
      const saveOpts: SaveOptions = { signal, onProgress: (written, total) => updateDataProgress(`保存文件${partLabel}`, written, total, 'byte') }
      if (dir) {
        await saveFileToDir(dir, result.bytes, fileName, saveOpts)
        savedParts++
        continue
      }
      // 客户端直接传字节给 Rust 写入，不再复制一份 Blob
      const saved = await saveFile(isTauri ? result.bytes : createExportBlob(result.bytes), fileName, saveOpts)
      if (!saved) return
      savedParts++
      savedPath = saved
      if (partNumber < plan.length) await new Promise((resolve) => setTimeout(resolve, 150))
    }
    const msg = dir
      ? `已导出 ${plan.length} 个 ZIP 到 ${dir.path}`
      : plan.length > 1 ? `正在下载 ${plan.length} 个 ZIP，如被浏览器拦截，请允许多文件下载` : isTauri ? `已导出到 ${savedPath}` : '数据已导出'
    useStore.getState().showToast(msg, 'success')
  } catch (e) {
    if (signal.aborted) {
      useStore.getState().showToast(savedParts ? `已取消导出，已${isTauri ? '保存' : '下载'}的 ${savedParts} 个分卷不完整，可以删除` : '已取消导出', 'info')
      return
    }
    console.error('exportData failed', e)
    const detail = e instanceof Error ? e.message.trim() : String(e).trim()
    useStore.getState().showToast(detail ? `导出失败，${detail}` : '导出失败', 'error')
  } finally {
    endDataProgress()
  }
}

/** 导入选项 */
export interface ImportOptions {
  importConfig?: boolean
  importTasks?: boolean
}

export async function restoreExplicitPresetConfig(ids: { providerIds: string[], profileIds: string[] }) {
  const presetProviderIds = getPresetProviderIds()
  const presetProfileIds = getPresetProfileIds()
  const providerIds = ids.providerIds.filter((id) => presetProviderIds.has(id))
  const profileIds = ids.profileIds.filter((id) => presetProfileIds.has(id))
  if (!providerIds.length && !profileIds.length) return false

  const state = useStore.getState()
  for (const id of providerIds) state.restorePresetProvider(id)
  for (const id of profileIds) state.restorePresetProfile(id)
  const presetConfig = getPresetConfig()
  if (presetConfig) await useStore.getState().setPresetImportedSettings(presetConfig)
  return true
}

/** 导入 ZIP 时校验配置、仅补缺失的任务和图片，并合并会话与分组；失败时显示错误并返回 false。 */
export async function importData(input: File | File[], options: ImportOptions = { importConfig: true, importTasks: true }): Promise<boolean> {
  // 只允许在解析备份阶段取消；开始写入后取消会留下半份数据
  const signal = startDataProgress('import', true)
  try {
    const state = useStore.getState()
    if (options.importTasks && hasActiveDataOperations(state.tasks, state.agentConversations)) throw new Error('有任务正在进行，完成或停止后再导入。')
    const files = Array.isArray(input) ? input : [input]
    if (!files.length) throw new Error('没有选择备份文件。')
    if (files.some((file) => file.size >= MAX_EXPORT_ZIP_BYTES)) {
      throw new Error('单个 ZIP 不能超过 2 GB，请使用分卷备份。')
    }

    const selected = [] as Array<{ file: File; manifest: Awaited<ReturnType<typeof readExportZipManifest>> }>
    for (const [idx, file] of files.entries()) {
      updateDataProgress('解析备份', idx, files.length > 1 ? files.length : 0, files.length > 1 ? 'file' : undefined)
      const manifest = await readExportZipManifest(new Uint8Array(await file.arrayBuffer()), options.importTasks)
      selected.push({ file, manifest })
      throwIfAborted(signal)
    }
    const multipart = selected.some((part) => part.manifest.backupPart != null)
    if (multipart) {
      if (selected.some((part) => !part.manifest.backupPart)) throw new Error('不能同时选择分卷备份和普通备份。')
      const first = selected[0].manifest.backupPart!
      const indexes = new Set(selected.map((part) => part.manifest.backupPart!.index))
      const validSet = selected.every((part) => {
        const backupPart = part.manifest.backupPart!
        return backupPart.id === first.id && backupPart.total === first.total && backupPart.index >= 1 && backupPart.index <= first.total
      })
      if (!validSet || indexes.size !== selected.length) throw new Error('所选分卷不属于同一份备份，或有重复。')
      if (options.importTasks && (selected.length !== first.total || indexes.size !== first.total)) {
        throw new Error(`分卷不全，请一次选择全部 ${first.total} 个 ZIP。`)
      }
      selected.sort((a, b) => a.manifest.backupPart!.index - b.manifest.backupPart!.index)
    }

    const settingsManifests = selected.filter((part) => part.manifest.settings)
    if (options.importConfig && !options.importTasks && !settingsManifests.length) throw new Error('这份备份里没有配置。')
    // 在写入任务前确定配置 ID；普通备份各自映射，分卷共享配置所在卷的映射。
    const profileIdMaps = new Map<typeof selected[number], Map<string, string>>()
    const agentProfileIdMaps = new Map<typeof selected[number], Map<string, string>>()
    const explicitProviderIds = new Set<string>()
    const explicitProfileIds = new Set<string>()
    const importedSettings = options.importConfig ? settingsManifests.reduce((current, part) => {
      const settings = part.manifest.settings!
      // 旧版仅含单配置；只恢复备份明确携带的预置 ID，防止归一化的默认 ID 被一并恢复。
      for (const [entries, ids] of [[settings.customProviders, explicitProviderIds], [settings.profiles, explicitProfileIds]] as const) {
        if (entries === undefined) continue
        if (!Array.isArray(entries)) throw new Error('备份中的配置列表格式无效。')
        for (const entry of entries) if (typeof entry?.id === 'string') ids.add(entry.id)
      }
      const profileIdMap = new Map<string, string>()
      profileIdMaps.set(part, profileIdMap)
      const agentProfileIdMap = new Map<string, string>()
      agentProfileIdMaps.set(part, agentProfileIdMap)
      return mergeImportedSettings(current, settings, { preserveInternalIds: true, profileIdMap, agentProfileIdMap })
    }, useStore.getState().settings) : null
    const importedTasks = selected.flatMap((part) => {
      const source = part.manifest.settings ? part : multipart ? settingsManifests[0] : undefined
      const settings = source ? normalizeSettings(source.manifest.settings) : useStore.getState().settings
      return (part.manifest.tasks ?? []).map((task) => {
        const migrated = migrateLegacyGrokTask(task, settings)
        const agent = getTaskApiConfigScope(task) === 'agent'
        const profileIdMap = source ? (agent ? agentProfileIdMaps : profileIdMaps).get(source) : undefined
        const id = migrated.apiProfileId ? profileIdMap?.get(migrated.apiProfileId) : undefined
        return id ? { ...migrated, apiProfileId: id } : migrated
      })
    })
    const hasTaskData = selected.some((part) => part.manifest.tasks != null || part.manifest.imageFiles != null || part.manifest.thumbnailFiles != null || part.manifest.galleryGroups != null || part.manifest.agentConversations != null)

    // 先关闭取消再检查，确保点了取消就不会进入写入阶段
    setDataProgressCancelable(false)
    throwIfAborted(signal)

    const thumbnailBackfillIds = new Set<string>()
    let addedTaskCount = 0
    if (options.importTasks && hasTaskData) {
      // 原图和缩略图合并计数，分片交替写入时进度条也只增不减
      const fileTotal = selected.reduce((sum, part) => sum + Object.keys(part.manifest.imageFiles ?? {}).length + Object.keys(part.manifest.thumbnailFiles ?? {}).length, 0)
      let filesDone = 0
      for (const [idx, part] of selected.entries()) {
        updateDataProgress(selected.length > 1 ? `读取备份（第 ${idx + 1} / ${selected.length} 个）` : '读取备份', filesDone, fileTotal, 'file')
        const { manifest, files: zipFiles } = await readExportZip(new Uint8Array(await part.file.arrayBuffer()))
        const addedInPart = new Set<string>()
        for (const [id, info] of Object.entries(manifest.imageFiles ?? {})) {
          // 先计入当前文件，写到最后一个时进度到 100%
          updateDataProgress('写入图片和缩略图', ++filesDone, fileTotal, 'file')
          const dataUrl = readExportZipFileAsDataUrl(zipFiles, info.path)
          if (!dataUrl) continue
          const added = await addImageIfMissing({
            id,
            dataUrl,
            createdAt: info.createdAt,
            source: info.source,
            width: info.width,
            height: info.height,
          })
          if (added) {
            cacheImage(id, dataUrl)
            addedInPart.add(id)
            thumbnailBackfillIds.add(id)
          }
        }

        for (const [id, info] of Object.entries(manifest.thumbnailFiles ?? {})) {
          updateDataProgress('写入图片和缩略图', ++filesDone, fileTotal, 'file')
          if (!addedInPart.has(id)) {
            if (await getStoredImageThumbnail(id)) continue
            // 只核对本卷未新增且缺缩略图的原图；其他内容或缺原图的备份由本地原图重新生成预览。
            const path = manifest.imageFiles?.[id]?.path
            const expected = path ? readExportZipFileAsDataUrl(zipFiles, path) : null
            if (!expected || (await getImage(id))?.dataUrl !== expected) {
              thumbnailBackfillIds.add(id)
              continue
            }
          }
          const thumbnailDataUrl = readExportZipFileAsDataUrl(zipFiles, info.path)
          if (!thumbnailDataUrl) continue
          const added = await addThumbnailIfMissing({
            id,
            thumbnailDataUrl,
            width: info.width,
            height: info.height,
            thumbnailVersion: info.thumbnailVersion,
          })
          if (added) cacheThumbnail(id, {
            src: thumbnailDataUrl,
            width: info.width,
            height: info.height,
            thumbnailVersion: info.thumbnailVersion,
          })
        }
      }

      updateDataProgress('写入任务和会话')
      const state = useStore.getState()
      const importedFavoriteCollections = selected.flatMap((part) => part.manifest.favoriteCollections ?? [])
      const mergedFavorites = mergeFavoriteCollections(state.favoriteCollections, importedFavoriteCollections)
      const favoriteCollections = mergedFavorites.collections
      const importedDefaultFavoriteCollectionId = selected
        .map((part) => part.manifest.defaultFavoriteCollectionId)
        .find((id) => id != null && favoriteCollections.some((collection) => collection.id === id))
      const defaultFavoriteCollectionId = mergedFavorites.importedCollections.length
        ? resolveDefaultFavoriteCollectionId(favoriteCollections, importedDefaultFavoriteCollectionId)
        : state.defaultFavoriteCollectionId
      // 在插入前迁移备份记录，避免为清洗旧收藏再次覆盖本地任务或并发的收藏修改。
      const normalizedFavorites = normalizeLoadedFavoriteState(importedTasks, favoriteCollections, defaultFavoriteCollectionId)
      // 先保存任务引用的收藏夹，使中途写盘失败后重开也能识别已落盘任务的原归属。
      useStore.setState({
        favoriteCollections: normalizedFavorites.collections,
        defaultFavoriteCollectionId: normalizedFavorites.defaultFavoriteCollectionId,
      })
      if (isTauri && importedTasks.some((task) => task.isFavorite || task.favoriteCollectionIds?.length)) {
        await flushTauriStorage(useStore.persist.getOptions().name)
      }
      for (const task of normalizedFavorites.tasks) {
        const normalized = Number.isFinite(task.startedAt) || task.startedAt === undefined ? task : { ...task, startedAt: undefined }
        if (await addTaskIfMissing(getPersistableTask(normalized))) addedTaskCount++
      }
      const tasks = await getAllTasks()
      const galleryGroups = mergeGalleryGroups(state.galleryGroups, selected.flatMap((part) => part.manifest.galleryGroups ?? []), new Set(tasks.map((task) => task.id)), genId)
      useStore.setState({
        galleryGroups,
        tasks,
      })
      // 普通备份可同时包含同一会话的不同分支，逐份归一化后再按轮次合并。
      const normalizedAgentConversations = selected.flatMap((part) => normalizeAgentConversations(part.manifest.agentConversations))
        .filter((conversation) => !isEmptyAgentConversation(conversation))
      if (normalizedAgentConversations.length) {
        await flushAgentConversationsToIndexedDB()
        const beforeRead = useStore.getState().agentConversations
        const stored = await mergeAgentConversationBackups(getPersistableAgentConversations(normalizedAgentConversations))
        lastStoredAgentConversations = stored
        useStore.setState((state) => {
          const agentConversations = restoreAgentConversationChanges(stored, beforeRead, state.agentConversations)
          const activeAgentConversationId = state.activeAgentConversationId && agentConversations.some((conversation) => conversation.id === state.activeAgentConversationId)
            ? state.activeAgentConversationId
            : normalizedAgentConversations[0].id
          return { agentConversations, activeAgentConversationId }
        })
      }
      skipSupportPromptForImportedData(tasks)
      void scheduleMissingThumbnailBackfill([...thumbnailBackfillIds])
    }

    if (importedSettings && settingsManifests.length) {
      const state = useStore.getState()
      const presetProviderIds = getPresetProviderIds()
      const presetProfileIds = getPresetProfileIds()
      for (const id of explicitProviderIds) {
        if (presetProviderIds.has(id)) state.restorePresetProvider(id)
      }
      for (const id of explicitProfileIds) {
        if (presetProfileIds.has(id)) state.restorePresetProfile(id)
      }
      const current = useStore.getState()
      current.setSettings(importedSettings)
    }

    let msg = '导入完成'
    if (options.importTasks && hasTaskData) {
      msg = `已导入 ${addedTaskCount} 个任务`
    } else if (options.importConfig && settingsManifests.length) {
      msg = '配置已导入'
    }

    useStore.getState().showToast(msg, 'success')
    return true
  } catch (e) {
    if (signal.aborted) {
      useStore.getState().showToast('已取消导入', 'info')
      return false
    }
    console.error('importData failed', e)
    const detail = e instanceof Error ? e.message.trim() : String(e).trim()
    useStore.getState().showToast(detail ? `导入失败，${detail}` : '导入失败', 'error')
    return false
  } finally {
    endDataProgress()
  }
}

/** 添加图片到输入（文件上传） */
export async function addImageFromFile(file: File): Promise<void> {
  const image = await createInputImageFromFile(file)
  if (!image) return
  useStore.getState().addInputImage(image)
}

export async function createInputImageFromFile(file: File): Promise<InputImage | null> {
  if (!file.type.startsWith('image/')) return null
  const dataUrl = await fileToDataUrl(file)
  const id = await storeImage(dataUrl, 'upload')
  cacheImage(id, dataUrl)
  return { id, dataUrl }
}

/** 添加图片到输入（右键菜单）—— 支持 data/blob/http URL */
export async function addImageFromUrl(src: string): Promise<void> {
  const res = await apiFetch(src)
  const blob = await res.blob()
  if (!blob.type.startsWith('image/')) throw new Error('不是有效的图片')
  const dataUrl = await blobToDataUrl(blob)
  const id = await storeImage(dataUrl, 'upload')
  cacheImage(id, dataUrl)
  useStore.getState().addInputImage({ id, dataUrl })
}
