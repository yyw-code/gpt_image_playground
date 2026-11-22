import type { TaskRecord } from '../types'
import { isTauri } from './platform'

const OWNER_PREFIX = 'gpt-image-playground:gallery-owner:'
let owner: Promise<string | undefined> | undefined

/** 第一次提交时取得页面专属锁；浏览器销毁页面时自动释放，旧环境无法取得锁时沿用既有恢复规则。 */
export function getGalleryTaskOwner(): Promise<string | undefined> | undefined {
  if (isTauri || typeof window === 'undefined' || !window.navigator?.locks?.query || !window.navigator.locks.request) return
  if (!owner) {
    owner = new Promise<string | undefined>((resolve) => {
      const name = OWNER_PREFIX + window.crypto.randomUUID()
      void window.navigator.locks.request(name, () => {
        resolve(name)
        return new Promise<void>(() => {})
      }).catch(() => resolve(undefined))
    }).catch(() => undefined)
  }
  return owner
}

/** 查询确实仍持有页面锁的运行任务 ID；旧记录、未授予的锁和查询失败继续走中断恢复。 */
export async function getLiveGalleryTaskIds(tasks: TaskRecord[]): Promise<Set<string>> {
  const live = new Set<string>()
  const candidates = tasks.filter((task) => task.status === 'running' && task.galleryOwnerId?.startsWith(OWNER_PREFIX))
  if (!candidates.length || isTauri || typeof window === 'undefined' || !window.navigator?.locks?.query) return live
  try {
    const snapshot = await window.navigator.locks.query()
    const held = new Set(snapshot.held?.map((lock) => lock.name))
    for (const task of candidates) if (held.has(task.galleryOwnerId)) live.add(task.id)
  } catch {
    // 浏览器隐私策略也可能拒绝查询，不能把查不到的历史任务永久保留为运行中。
  }
  return live
}
