import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_PARAMS, type TaskRecord } from '../types'

vi.mock('./platform', () => ({ isTauri: false }))

/** 创建没有远端任务号的普通画廊记录，分别模拟存活、已关闭和无身份的页面。 */
function runningTask(id: string, galleryOwnerId?: string): TaskRecord {
  return { id, galleryOwnerId, prompt: id, params: DEFAULT_PARAMS, status: 'running', error: null, createdAt: 1, finishedAt: null, elapsed: null, inputImageIds: [], outputImages: [] }
}

describe('画廊跨页面任务恢复', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('同一页面复用已取得的所有者锁，只认正在持有的锁', async () => {
    let held: Array<{ name: string }> = []
    const request = vi.fn((name: string, acquired: () => Promise<void>) => {
      held = [{ name }]
      return acquired()
    })
    const query = vi.fn(async () => ({ held, pending: [{ name: 'gpt-image-playground:gallery-owner:pending' }] }))
    vi.stubGlobal('window', { navigator: { locks: { request, query } }, crypto: { randomUUID: () => 'fixture' } })
    const { getGalleryTaskOwner, getLiveGalleryTaskIds } = await import('./galleryTaskOwner')
    const name = await getGalleryTaskOwner()
    expect(await getGalleryTaskOwner()).toBe(name)
    expect(request).toHaveBeenCalledTimes(1)
    const tasks = [runningTask('new', name), runningTask('legacy'), runningTask('pending', 'gpt-image-playground:gallery-owner:pending')]
    expect([...await getLiveGalleryTaskIds(tasks)]).toEqual(['new'])
    held = []
    expect([...await getLiveGalleryTaskIds(tasks)]).toEqual([])
  })

  it('没有 Web Locks 或浏览器拒绝请求和查询时回退到旧任务恢复逻辑', async () => {
    vi.stubGlobal('window', { navigator: {} })
    const { getGalleryTaskOwner, getLiveGalleryTaskIds } = await import('./galleryTaskOwner')
    const tasks = [runningTask('saved', 'gpt-image-playground:gallery-owner:fixture')]
    expect(getGalleryTaskOwner()).toBeUndefined()
    expect([...await getLiveGalleryTaskIds(tasks)]).toEqual([])
    vi.stubGlobal('window', {
      navigator: { locks: { request: vi.fn().mockRejectedValue(new Error('denied')), query: vi.fn().mockRejectedValue(new Error('denied')) } },
      crypto: { randomUUID: () => 'fixture' },
    })
    expect(await getGalleryTaskOwner()).toBeUndefined()
    expect([...await getLiveGalleryTaskIds(tasks)]).toEqual([])
  })
})
