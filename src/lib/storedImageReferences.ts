import type { AgentConversation, AgentInputDraft, ImageRegenerationDraft, TaskRecord } from '../types'

type DraftImages = Pick<AgentInputDraft, 'inputImages' | 'maskDraft' | 'maskEditorImageId'>
type ReferenceState = DraftImages & {
  tasks: TaskRecord[]
  agentConversations: AgentConversation[]
  agentInputDrafts: Record<string, AgentInputDraft>
  galleryInputDraft: AgentInputDraft | null
  imageRegeneration: ImageRegenerationDraft | null
}

/** 收集同一轮次、消息或任务独立保存的输入和遮罩，这些字段在旧记录中可能只存在一处。 */
function addInputReferences(ids: Set<string>, record: { inputImageIds?: string[]; maskTargetImageId?: string | null; maskImageId?: string | null }) {
  for (const id of record.inputImageIds ?? []) ids.add(id)
  if (record.maskTargetImageId) ids.add(record.maskTargetImageId)
  if (record.maskImageId) ids.add(record.maskImageId)
}

/** 收集任务占用的图片，用于查找保留项或用户删除任务后的候选项。 */
export function addTaskReferencedImageIds(ids: Set<string>, task: TaskRecord) {
  addInputReferences(ids, task)
  for (const id of task.outputImages ?? []) ids.add(id)
  for (const id of task.transparentOriginalImages ?? []) if (id) ids.add(id)
  for (const id of task.streamPartialImageIds ?? []) ids.add(id)
}

/** 把当前或暂存草稿使用的参考图、遮罩目标和编辑中的源图加入保留集合。 */
function addDraftReferences(ids: Set<string>, draft: DraftImages) {
  for (const image of draft.inputImages) ids.add(image.id)
  if (draft.maskDraft?.targetImageId) ids.add(draft.maskDraft.targetImageId)
  if (draft.maskEditorImageId) ids.add(draft.maskEditorImageId)
}

/** 为一次清理创建实时引用查询；仅在引用来源变化时重建集合，异步删除前后均可复用。 */
export function createImageReferenceCheck(readState: () => ReferenceState) {
  let previous: ReferenceState | undefined
  let ids = new Set<string>()
  return (id: string) => {
    const state = readState()
    if (previous?.tasks === state.tasks && previous.agentConversations === state.agentConversations
      && previous.agentInputDrafts === state.agentInputDrafts && previous.galleryInputDraft === state.galleryInputDraft
      && previous.imageRegeneration === state.imageRegeneration && previous.inputImages === state.inputImages
      && previous.maskDraft === state.maskDraft && previous.maskEditorImageId === state.maskEditorImageId) return ids.has(id)
    previous = state
    ids = new Set()
    for (const task of state.tasks) addTaskReferencedImageIds(ids, task)
    for (const conversation of state.agentConversations) {
      for (const round of conversation.rounds) addInputReferences(ids, round)
      for (const message of conversation.messages) addInputReferences(ids, message)
    }
    addDraftReferences(ids, state)
    if (state.galleryInputDraft) addDraftReferences(ids, state.galleryInputDraft)
    for (const draft of Object.values(state.agentInputDrafts)) addDraftReferences(ids, draft)
    if (state.imageRegeneration) {
      if (state.imageRegeneration.annotation) ids.add(state.imageRegeneration.annotation.image.id)
      for (const target of state.imageRegeneration.targets) ids.add(target.imageId)
    }
    return ids.has(id)
  }
}
