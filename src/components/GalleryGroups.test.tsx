// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_PARAMS, type TaskRecord } from '../types'
import { createGalleryGroup, moveTasksToGalleryGroup, useStore } from '../store'
import { GalleryGroupBar, GalleryGroupModal } from './GalleryGroups'
import TaskGrid from './TaskGrid'
import SearchBar from './SearchBar'

vi.mock('../hooks/useVirtualGrid', () => ({ useVirtualGrid: () => ({ startIndex: 0, endIndex: 100, paddingTop: 0, paddingBottom: 0, metricsRef: { current: {} } }) }))
vi.mock('./TaskCard', () => ({ default: ({ task, onMoveToGroup }: { task: TaskRecord; onMoveToGroup: () => void }) => <div>{task.prompt}<button onClick={onMoveToGroup}>移动 {task.id}</button></div> }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: ReturnType<typeof createRoot>
const initial = useStore.getState()

/** 模拟两个旧任务，一个含多张原图；测试过程不访问真实数据库或生成接口。 */
function tasks(): TaskRecord[] {
  return ['old', 'other'].map((id) => ({ id, prompt: `${id} 的提示词`, params: DEFAULT_PARAMS, status: 'done', inputImageIds: [], outputImages: [`${id}-image-1`, `${id}-image-2`], createdAt: 1, error: null, finishedAt: 2, elapsed: 1 }))
}

/** 点击真实组件按钮，并等待 React 完成状态更新。 */
async function click(label: string) {
  const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.getAttribute('aria-label') === label || item.textContent === label)
  if (!button) throw new Error(`缺少按钮：${label}`)
  await act(async () => button.click())
}

/** 在名称输入框填写后提交真实表单。 */
async function submitName(name: string) {
  const input = document.querySelector<HTMLInputElement>('[aria-label="分组名称"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, name)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
}

beforeEach(async () => {
  localStorage.clear()
  useStore.setState({ ...initial, tasks: tasks(), galleryGroups: [], activeGalleryGroupId: null, galleryGroupDialog: null, filterFavorite: false, filterStatus: 'all', searchQuery: '', selectedTaskIds: [], confirmDialog: null })
  const container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root.render(<><SearchBar /><GalleryGroupBar /><TaskGrid /><GalleryGroupModal /></>))
})
afterEach(() => {
  act(() => root.unmount())
  vi.restoreAllMocks()
  useStore.setState(initial)
  document.body.replaceChildren()
})

describe('画廊分组交互', () => {
  it('旧图片在全部和未分组均可见；新建、重命名和删除分组不会删除图片', async () => {
    const original = useStore.getState().tasks
    expect(document.querySelectorAll('[data-task-id]')).toHaveLength(2)
    await click('未分组2')
    expect(document.querySelectorAll('[data-task-id]')).toHaveLength(2)
    await click('新建分组')
    await submitName('产品')
    expect(document.querySelector('[role="alert"]')).toBeNull()
    await click('重命名分组 产品')
    await submitName('作品')
    await click('删除分组 作品')
    expect(document.body.textContent).toContain('任务和图片会保留')
    await click('确认删除分组')
    expect(useStore.getState().tasks).toBe(original)
    expect(original[0].outputImages).toHaveLength(2)
    expect(useStore.getState().galleryGroups).toEqual([])
  })

  it('单个移动后筛选只显示当前组，批量移动一起保留任务内的所有图片', async () => {
    let id = ''
    await act(async () => { id = createGalleryGroup('作品') })
    await click('移动 old')
    await click('作品0 项')
    await click('作品1')
    expect([...document.querySelectorAll('[data-task-id]')].map((item) => item.getAttribute('data-task-id'))).toEqual(['old'])
    await act(async () => useStore.getState().setGalleryGroupDialog({ mode: 'move', taskIds: ['old', 'other'] }))
    await click('作品1 项')
    expect(useStore.getState().galleryGroups[0]).toMatchObject({ id, taskIds: ['old', 'other'] })
    expect(document.querySelectorAll('[data-task-id]')).toHaveLength(2)
    expect(useStore.getState().tasks.every((task) => task.outputImages.length === 2)).toBe(true)
  })

  it('当前组为空时不混入其他任务；收藏夹不受画廊分组限制', async () => {
    await act(async () => {
      const id = createGalleryGroup('空组')
      useStore.getState().setActiveGalleryGroupId(id)
    })
    expect(document.querySelectorAll('[data-task-id]')).toHaveLength(0)
    await act(async () => useStore.setState({ filterFavorite: true, tasks: tasks().map((task) => ({ ...task, isFavorite: true })) }))
    expect(document.querySelector('[aria-label="画廊分组"]')).toBeNull()
    expect(document.querySelectorAll('[data-task-id]')).toHaveLength(2)
  })

  it('搜索与清理失败记录只统计当前分组，切换分组后清除旧选择', async () => {
    await act(async () => {
      const id = createGalleryGroup('作品')
      moveTasksToGalleryGroup(['old'], id)
      useStore.getState().setActiveGalleryGroupId(id)
      useStore.setState({ selectedTaskIds: ['old'], tasks: tasks().map((task) => ({ ...task, status: 'error', error: '测试失败' })), filterStatus: 'error' })
    })
    await click('清除 1 条失败记录')
    expect(useStore.getState().confirmDialog?.message).toContain('共 1 条记录')
    await act(async () => useStore.setState({ searchQuery: 'other' }))
    expect(document.querySelectorAll('[data-task-id]')).toHaveLength(0)
    expect(document.querySelector('[aria-label="没有失败记录"]')).not.toBeNull()
    await click('未分组1')
    expect(useStore.getState().selectedTaskIds).toEqual([])
  })

  it('写入失败时恢复旧归属并展示错误，不关闭弹窗或改动图片', async () => {
    const original = useStore.getState().tasks
    await click('新建分组')
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('空间不足', 'QuotaExceededError') })
    await submitName('保存失败')
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('分组保存失败')
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()
    expect(useStore.getState().galleryGroups).toEqual([])
    expect(useStore.getState().tasks).toBe(original)
  })

  it('重新恢复持久化后分组归属仍在，任务和收藏保持原样', async () => {
    const original = useStore.getState().tasks
    await act(async () => { const id = createGalleryGroup('作品'); moveTasksToGalleryGroup(['old'], id) })
    const saved = localStorage.getItem('gpt-image-playground')!
    await act(async () => {
      useStore.setState({ galleryGroups: [] })
      localStorage.setItem('gpt-image-playground', saved)
      await useStore.persist.rehydrate()
    })
    expect(useStore.getState().galleryGroups[0].taskIds).toEqual(['old'])
    expect(useStore.getState().tasks).toBe(original)
    expect(document.body.textContent).toContain('作品1')
  })
})
