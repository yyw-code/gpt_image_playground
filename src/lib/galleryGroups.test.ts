import { describe, expect, it } from 'vitest'
import { getGalleryGroupTaskFilter, mergeGalleryGroups, moveGalleryGroupTasks, normalizeGalleryGroups, UNGROUPED_GALLERY_ID } from './galleryGroups'

const groups = [
  { id: 'products', name: '产品', taskIds: ['old', 'multi-image'] },
  { id: 'ideas', name: '灵感', taskIds: ['other'] },
]

describe('画廊分组整理信息', () => {
  it('旧记录缺少分组时全部仍可见，也都属于未分组', () => {
    const restored = normalizeGalleryGroups(undefined)
    expect(['old', 'other'].filter(getGalleryGroupTaskFilter(restored, null))).toEqual(['old', 'other'])
    expect(['old', 'other'].filter(getGalleryGroupTaskFilter(restored, UNGROUPED_GALLERY_ID))).toEqual(['old', 'other'])
  })

  it('校验外部数据，去掉非法项、重复分组和重复归属，不修改输入', () => {
    const input = [null, { id: UNGROUPED_GALLERY_ID, name: '不可覆盖' }, { ...groups[0], taskIds: ['old', 'old', '', 3] }, groups[0], { ...groups[1], taskIds: ['old', 'other'] }]
    const snapshot = JSON.stringify(input)
    expect(normalizeGalleryGroups(input)).toEqual([{ ...groups[0], taskIds: ['old'] }, groups[1]])
    expect(JSON.stringify(input)).toBe(snapshot)
    expect(normalizeGalleryGroups({})).toEqual([])
  })

  it('单个和批量移动只改变指定任务归属，移回未分组时保留其他任务', () => {
    const snapshot = JSON.stringify(groups)
    const moved = moveGalleryGroupTasks(groups, ['old', 'multi-image', 'old'], 'ideas')
    expect(moved).toEqual([{ ...groups[0], taskIds: [] }, { ...groups[1], taskIds: ['other', 'old', 'multi-image'] }])
    const ungrouped = moveGalleryGroupTasks(moved, ['old'], null)
    expect(['old', 'multi-image', 'other'].filter(getGalleryGroupTaskFilter(ungrouped, UNGROUPED_GALLERY_ID))).toEqual(['old'])
    expect(JSON.stringify(groups)).toBe(snapshot)
    expect(() => moveGalleryGroupTasks(groups, ['old'], 'missing')).toThrow('不存在')
  })

  it('失效的分组筛选不隐藏任务；空分组不展示其他任务', () => {
    expect(getGalleryGroupTaskFilter(groups, 'missing')('old')).toBe(true)
    expect(getGalleryGroupTaskFilter([{ id: 'empty', name: '空组', taskIds: [] }], 'empty')('old')).toBe(false)
    expect(['old', 'other'].filter(getGalleryGroupTaskFilter(groups, 'products'))).toEqual(['old'])
  })

  it('导入旧备份不清空当前分组；ID 冲突另建组，已有任务归属优先', () => {
    expect(mergeGalleryGroups(groups, undefined, new Set(['old']), () => 'new')).toEqual(groups)
    const merged = mergeGalleryGroups(groups, [
      { id: 'products', name: '外部作品', taskIds: ['old', 'imported', 'missing'] },
      { id: 'ideas', name: '灵感', taskIds: ['second'] },
      { id: 'ideas', name: '灵感', taskIds: ['third'] },
    ], new Set(['old', 'imported', 'second', 'third']), () => 'new')
    expect(merged).toEqual([groups[0], { ...groups[1], taskIds: ['other', 'second', 'third'] }, { id: 'new', name: '外部作品', taskIds: ['imported'], importedFrom: { id: 'products', name: '外部作品' } }])
    expect(groups[1].taskIds).toEqual(['other'])
  })

  it('恢复同一冲突分组可重复执行，本地改名后仍保留归属且不会误合入其他同名组', () => {
    const current = [...groups, { id: 'same-name', name: '外部作品', taskIds: ['unrelated'] }]
    const incoming = { id: 'products', name: '外部作品', taskIds: ['a'] }
    const valid = new Set(['a', 'b', 'unrelated'])
    let sequence = 0
    const createId = () => `restored-${++sequence}`
    const first = mergeGalleryGroups(current, [incoming], valid, createId)
    const restored = normalizeGalleryGroups(first).map((group) => group.id === 'restored-1' ? { ...group, name: '已改名' } : group)
    const repeated = mergeGalleryGroups(restored, [incoming], valid, createId)
    expect(repeated).toEqual(restored)
    const updated = mergeGalleryGroups(repeated, [{ ...incoming, taskIds: ['a', 'b'] }], valid, createId)
    expect(updated).toHaveLength(current.length + 1)
    expect(updated.find((group) => group.id === 'same-name')?.taskIds).toEqual(['unrelated'])
    expect(updated.find((group) => group.id === 'restored-1')).toMatchObject({ name: '已改名', taskIds: ['a', 'b'] })
  })
})
