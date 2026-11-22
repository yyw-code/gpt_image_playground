import type { TaskRecord } from '../types'
import { isTauri } from './platform'

const OWNER_PREFIX = 'gpt-image-playground:gallery-owner:'
let owner: Promise<string | undefined> | undefined
let heldOwner: string | undefined

/** 画廊与 Agent 共用当前网页的存活锁；原有锁名称保持兼容，销毁页面时浏览器自动释放。 */
export function getGalleryTaskOwner(): Promise<string | undefined> | undefined {
  if (isTauri || typeof window === 'undefined' || !window.navigator?.locks?.query || !window.navigator.locks.request) return
  if (!owner) {
    owner = new Promise<string | undefined>((resolve) => {
      const name = OWNER_PREFIX + window.crypto.randomUUID()
      void window.navigator.locks.request(name, () => {
        heldOwner = name
        resolve(name)
        return new Promise<void>(() => {})
      }).catch(() => resolve(undefined))
    }).catch(() => undefined)
  }
  return owner
}

/** 同步识别本页执行的生成，无须在只读观察页另行申请锁。 */
export function isCurrentGenerationOwner(id: string | undefined) {
  return Boolean(id && id === heldOwner)
}

/** 只返回已授予本工作台的生成锁；未知环境和查询失败使用旧版中断恢复。 */
export async function getLiveGenerationOwners(): Promise<Set<string>> {
  if (isTauri || typeof window === 'undefined' || !window.navigator?.locks?.query) return new Set()
  try {
    const snapshot = await window.navigator.locks.query()
    return new Set(snapshot.held?.flatMap((lock) => lock.name?.startsWith(OWNER_PREFIX) ? [lock.name] : []))
  } catch {
    return new Set()
  }
}

/** 查询确实仍持有页面锁的运行任务 ID；旧记录、未授予的锁和查询失败继续走中断恢复。 */
export async function getLiveGalleryTaskIds(tasks: TaskRecord[], owners?: ReadonlySet<string>): Promise<Set<string>> {
  const held = owners ?? await getLiveGenerationOwners()
  return new Set(tasks.filter((task) => task.status === 'running' && task.galleryOwnerId && held.has(task.galleryOwnerId)).map((task) => task.id))
}
