import type { GalleryGroup } from '../types'

export const UNGROUPED_GALLERY_ID = '__ungrouped__'

/** 校验本地或备份中的分组和可选来源；一个任务只保留首次出现的归属，旧数据缺字段时为空。 */
export function normalizeGalleryGroups(value: unknown): GalleryGroup[] {
  if (!Array.isArray(value)) return []
  const ids = new Set<string>()
  const assigned = new Set<string>()
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id || item.id === UNGROUPED_GALLERY_ID || ids.has(item.id) || typeof item.name !== 'string' || !item.name.trim()) return []
    ids.add(item.id)
    const taskIds = Array.isArray(item.taskIds) ? item.taskIds.filter((id: unknown): id is string => {
      if (typeof id !== 'string' || !id || assigned.has(id)) return false
      assigned.add(id)
      return true
    }) : []
    const source = item.importedFrom
    const importedFrom = source && typeof source.id === 'string' && source.id && source.id !== UNGROUPED_GALLERY_ID && typeof source.name === 'string' && source.name.trim()
      ? { id: source.id, name: source.name.trim().slice(0, 60) }
      : undefined
    return [{ id: item.id, name: item.name.trim().slice(0, 60), taskIds, ...(importedFrom && { importedFrom }) }]
  })
}

/** 为一次列表筛选建立 ID 集合，避免图片较多时逐任务遍历归属；失效 ID 回到全部。 */
export function getGalleryGroupTaskFilter(groups: GalleryGroup[], activeId: string | null) {
  if (activeId === null) return (_taskId: string) => true
  if (activeId === UNGROUPED_GALLERY_ID) {
    const assigned = new Set(groups.flatMap((group) => group.taskIds))
    return (taskId: string) => !assigned.has(taskId)
  }
  const group = groups.find((item) => item.id === activeId)
  const assigned = new Set(group?.taskIds)
  return (taskId: string) => !group || assigned.has(taskId)
}

/** 移动仅更新整理信息；目标不存在时拒绝，不涉及任务或图片存取。 */
export function moveGalleryGroupTasks(groups: GalleryGroup[], taskIds: string[], targetId: string | null) {
  if (targetId !== null && !groups.some((group) => group.id === targetId)) throw new Error('目标分组不存在，请重新选择')
  const selected = new Set(taskIds)
  return groups.map((group) => ({
    ...group,
    taskIds: group.id === targetId
      ? [...group.taskIds.filter((id) => !selected.has(id)), ...selected]
      : group.taskIds.filter((id) => !selected.has(id)),
  }))
}

/** 按来源标识和原名称合并备份；ID 冲突时另建并记录来源，重复导入保留本地名称和已有任务归属。 */
export function mergeGalleryGroups(current: GalleryGroup[], imported: unknown, validTaskIds: Set<string>, createId: () => string): GalleryGroup[] {
  const result = current.map((group) => ({ ...group, taskIds: [...group.taskIds] }))
  const assigned = new Set(current.flatMap((group) => group.taskIds))
  const candidates = Array.isArray(imported) ? imported.flatMap((item) => normalizeGalleryGroups([item])) : []
  const reserved = new Set([...current, ...candidates].map((group) => group.id))
  for (const group of candidates) {
    const source = group.importedFrom ?? { id: group.id, name: group.name }
    let target = result.find((item) => {
      const origin = item.importedFrom ?? item
      return origin.id === source.id && origin.name === source.name
    })
    if (!target) {
      let id = group.id
      if (result.some((item) => item.id === id)) {
        do { id = createId() } while (reserved.has(id) || id === UNGROUPED_GALLERY_ID || !id)
        reserved.add(id)
      }
      target = { ...group, id, taskIds: [], ...(id !== group.id && { importedFrom: source }) }
      result.push(target)
    }
    for (const id of group.taskIds) {
      if (!validTaskIds.has(id) || assigned.has(id)) continue
      target.taskIds.push(id)
      assigned.add(id)
    }
  }
  return result
}
