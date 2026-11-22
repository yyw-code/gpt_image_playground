import type { AgentConversation, AgentConversationChange, TaskRecord, StoredImage, StoredImageThumbnail } from '../types'
import { groupAgentConversationChanges, mergeAgentConversationChange } from './agentConversationChanges'
import { mergeImportedAgentConversations } from './agentConversationState'
import { dbTransaction, openDB, STORE_AGENT_CONVERSATIONS, STORE_IMAGES, STORE_TASKS, STORE_THUMBNAILS } from './idb'
import { disableBlobStorage, fromImageRecord, fromThumbnailRecord, getStoredImageRecord, getStoredThumbnailRecord, toImageRecord, toThumbnailRecord, type StoredImageRecord } from './imageBlob'

// 浏览器拒绝保存 Blob 时（旧版 Safari 报 UnknownError，部分隐私模式报 DataCloneError）改存原始字符串，之后本次会话都存字符串；
// 其他错误（空间不足、连接关闭等）与 Blob 无关，照常抛出
const BLOB_REJECTED_ERRORS = new Set(['DataCloneError', 'UnknownError'])

/** 根据写入模式保存图片，浏览器拒绝 Blob 时沿用同样的新增或覆盖语义重试字符串。 */
async function putWithBlobFallback(storeName: string, original: object, record: object, method: 'put' | 'add' = 'put'): Promise<IDBValidKey> {
  try {
    return await dbTransaction(storeName, 'readwrite', (s) => s[method](record))
  } catch (err) {
    if (record === original || !BLOB_REJECTED_ERRORS.has((err as Error | null)?.name ?? '')) throw err
    disableBlobStorage(err)
    return dbTransaction(storeName, 'readwrite', (s) => s[method](original))
  }
}

/** 导入时 add 原子保留同 ID 的本地记录，重复键返回 false，配额或其他写入错误原样上报。 */
async function didInsert(write: Promise<IDBValidKey>): Promise<boolean> {
  try {
    await write
    return true
  } catch (err) {
    if ((err as Error)?.name === 'ConstraintError') return false
    throw err
  }
}

/** 仅在任务 ID 尚不存在时保存备份快照，返回是否新增。 */
export function addTaskIfMissing(task: TaskRecord): Promise<boolean> {
  return didInsert(dbTransaction(STORE_TASKS, 'readwrite', (store) => store.add(task)))
}

/** 只补缺失原图，重复导入及其他标签页的并发写入都不会替换已有原图。 */
export function addImageIfMissing(image: StoredImage): Promise<boolean> {
  return didInsert(putWithBlobFallback(STORE_IMAGES, image, toImageRecord(image), 'add'))
}

/** 只补缺失缩略图，返回是否插入，供导入入口决定是否更新缓存。 */
export function addThumbnailIfMissing(thumbnail: StoredImageThumbnail): Promise<boolean> {
  return didInsert(putWithBlobFallback(STORE_THUMBNAILS, thumbnail, toThumbnailRecord(thumbnail), 'add'))
}

// ===== Tasks =====

export function getAllTasks(): Promise<TaskRecord[]> {
  return dbTransaction(STORE_TASKS, 'readonly', (s) => s.getAll())
}

export function putTask(task: TaskRecord): Promise<IDBValidKey> {
  return dbTransaction(STORE_TASKS, 'readwrite', (s) => s.put(task))
}

export function deleteTask(id: string): Promise<undefined> {
  return dbTransaction(STORE_TASKS, 'readwrite', (s) => s.delete(id))
}

/** 在同一读写事务中删除任务、更新关联任务并合并受影响的会话；失败时全部回滚。 */
export async function commitTaskDeletion(deletedTaskIds: string[], updatedTasks: TaskRecord[], changes: AgentConversationChange[]): Promise<undefined> {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const withTasks = deletedTaskIds.length > 0 || updatedTasks.length > 0
    const tx = db.transaction(withTasks ? [STORE_TASKS, STORE_AGENT_CONVERSATIONS] : STORE_AGENT_CONVERSATIONS, 'readwrite')
    tx.oncomplete = () => resolve(undefined)
    tx.onabort = () => reject(tx.error ?? new Error('会话保存事务已中止'))
    try {
      if (withTasks) {
        const tasks = tx.objectStore(STORE_TASKS)
        for (const id of deletedTaskIds) tasks.delete(id)
        for (const task of updatedTasks) tasks.put(task)
      }
      const store = tx.objectStore(STORE_AGENT_CONVERSATIONS)
      for (const [id, edits] of groupAgentConversationChanges(changes)) {
        const read = store.get(id)
        read.onsuccess = () => {
          let result: AgentConversation | undefined = read.result
          for (const edit of edits) result = mergeAgentConversationChange(result, edit)
          if (result) store.put(result)
          else if (read.result) store.delete(id)
        }
      }
    } catch (err) {
      // 请求在入队前也可能同步抛错；显式中止已排队的删除，避免只提交一半。
      tx.abort()
      reject(err)
    }
  })
}

/** 按 ID 把本页的编辑合入当前数据库版本，其他标签页的独立更新保留。 */
export async function applyAgentConversationChanges(changes: AgentConversationChange[]): Promise<void> {
  if (changes.length) await commitTaskDeletion([], [], changes)
}

/** 在单个事务中按 ID 合并备份会话，返回提交时完整的会话列表用于更新当前界面。 */
export async function mergeAgentConversationBackups(conversations: AgentConversation[]): Promise<AgentConversation[]> {
  if (!conversations.length) return getAllAgentConversations()
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_AGENT_CONVERSATIONS, 'readwrite')
    const store = tx.objectStore(STORE_AGENT_CONVERSATIONS)
    const read = store.getAll()
    let merged: AgentConversation[] = []
    read.onsuccess = () => {
      merged = mergeImportedAgentConversations(read.result, conversations)
      const ids = new Set(conversations.map((conversation) => conversation.id))
      for (const conversation of merged) if (ids.has(conversation.id)) store.put(conversation)
    }
    tx.oncomplete = () => resolve(merged)
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error ?? new Error('会话导入事务已中止'))
  })
}

export function clearTasks(): Promise<undefined> {
  return dbTransaction(STORE_TASKS, 'readwrite', (s) => s.clear())
}

// ===== Agent conversations =====

/** 网页观察页只按 ID 读取外页会话、任务及这些轮次新生成的任务，不读取图片或发起恢复请求。 */
export async function readObservedGenerations(rounds: ReadonlyMap<string, ReadonlySet<string>>, taskIds: ReadonlySet<string>) {
  const conversations = new Map<string, AgentConversation>()
  const tasks = new Map<string, TaskRecord>()
  const ids = new Set(taskIds)
  await Promise.all([...rounds].map(async ([id, roundIds]) => {
    const row = await dbTransaction<AgentConversation | undefined>(STORE_AGENT_CONVERSATIONS, 'readonly', (table) => table.get(id))
    if (!row) return
    conversations.set(id, row)
    for (const round of row.rounds) {
      if (roundIds.has(round.id)) for (const taskId of round.outputTaskIds) ids.add(taskId)
    }
  }))
  await Promise.all([...ids].map(async (id) => {
    const row = await dbTransaction<TaskRecord | undefined>(STORE_TASKS, 'readonly', (table) => table.get(id))
    if (row) tasks.set(id, row)
  }))
  return { conversations, tasks }
}

export function getAllAgentConversations(): Promise<AgentConversation[]> {
  return dbTransaction(STORE_AGENT_CONVERSATIONS, 'readonly', (s) => s.getAll())
}

export function putAgentConversation(conversation: AgentConversation): Promise<IDBValidKey> {
  return dbTransaction(STORE_AGENT_CONVERSATIONS, 'readwrite', (s) => s.put(conversation))
}

export function clearAgentConversations(): Promise<undefined> {
  return dbTransaction(STORE_AGENT_CONVERSATIONS, 'readwrite', (s) => s.clear())
}

export function replaceAgentConversations(conversations: AgentConversation[]): Promise<undefined> {
  return openDB().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_AGENT_CONVERSATIONS, 'readwrite')
        const store = tx.objectStore(STORE_AGENT_CONVERSATIONS)
        store.clear()
        for (const conversation of conversations) store.put(conversation)
        tx.oncomplete = () => resolve(undefined)
        tx.onerror = () => reject(tx.error)
        tx.onabort = () => reject(tx.error)
      }),
  )
}

// ===== Images =====

export function getImage(id: string): Promise<StoredImage | undefined> {
  return getStoredImageRecord(id).then(fromImageRecord)
}

/** 只取元数据（宽高等），不读出图片内容 */
export async function getImageMeta(id: string): Promise<Omit<StoredImage, 'dataUrl'> | undefined> {
  const rec = await getStoredImageRecord(id)
  if (!rec) return undefined
  const { blob, dataUrl, ...meta } = rec
  return meta
}

export function getStoredImageThumbnail(id: string): Promise<StoredImageThumbnail | undefined> {
  return getStoredThumbnailRecord(id).then(fromThumbnailRecord)
}

export function putImageThumbnail(thumbnail: StoredImageThumbnail): Promise<IDBValidKey> {
  return putWithBlobFallback(STORE_THUMBNAILS, thumbnail, toThumbnailRecord(thumbnail))
}

export async function getAllImages(): Promise<StoredImage[]> {
  const records = await dbTransaction<StoredImageRecord[]>(STORE_IMAGES, 'readonly', (s) => s.getAll())
  const images = await Promise.all(records.map(fromImageRecord))
  return images.filter((image): image is StoredImage => image != null)
}

export function getAllImageIds(): Promise<string[]> {
  return dbTransaction(STORE_IMAGES, 'readonly', (s) => s.getAllKeys()).then((keys) =>
    keys.map(String),
  )
}

export function putImage(image: StoredImage): Promise<IDBValidKey> {
  return putWithBlobFallback(STORE_IMAGES, image, toImageRecord(image))
}

export function deleteImage(id: string): Promise<undefined> {
  return openDB().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction([STORE_IMAGES, STORE_THUMBNAILS], 'readwrite')
        tx.objectStore(STORE_IMAGES).delete(id)
        tx.objectStore(STORE_THUMBNAILS).delete(id)
        tx.oncomplete = () => resolve(undefined)
        tx.onerror = () => reject(tx.error)
      }),
  )
}

export function clearImages(): Promise<undefined> {
  return openDB().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction([STORE_IMAGES, STORE_THUMBNAILS], 'readwrite')
        tx.objectStore(STORE_IMAGES).clear()
        tx.objectStore(STORE_THUMBNAILS).clear()
        tx.oncomplete = () => resolve(undefined)
        tx.onerror = () => reject(tx.error)
      }),
  )
}
