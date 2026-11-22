import { describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => false, invoke: vi.fn() }))

vi.mock('./dbIndexedDb', async (original) => ({ ...await original<typeof import('./dbIndexedDb')>(), getImage: vi.fn(), putImage: vi.fn() }))

import * as db from './db'
import * as indexedDbBackend from './dbIndexedDb'
import * as idb from './idb'
import type { AgentConversation, TaskRecord } from '../types'

describe('db 门面（网页版）', () => {
  it('底层存取全部使用 IndexedDB 实现', () => {
    for (const [name, fn] of Object.entries(indexedDbBackend)) {
      expect(db[name as keyof typeof db], name).toBe(fn)
    }
  })

  it('同一事务按顺序应用同一会话的两次编辑，只写一次结果', async () => {
    const previous: AgentConversation = { id: 'chat', title: '旧名', createdAt: 1, updatedAt: 1, rounds: [], messages: [] }
    const renamed = { ...previous, title: '新名', updatedAt: 2 }
    const next = { ...renamed, activeRoundId: null, updatedAt: 3 }
    const request = { result: previous, onsuccess: () => {} }
    const store = { get: vi.fn(() => request), put: vi.fn() }
    const tx = { objectStore: () => store, oncomplete: () => {} }
    const open = vi.spyOn(idb, 'openDB').mockResolvedValue({ transaction: () => tx } as unknown as IDBDatabase)
    try {
      const saved = db.applyAgentConversationChanges([{ previous, next: renamed }, { previous: renamed, next }])
      await Promise.resolve()
      request.onsuccess()
      tx.oncomplete()
      await saved
      expect(store.get).toHaveBeenCalledTimes(1)
      expect(store.put).toHaveBeenCalledExactlyOnceWith(next)
    } finally { open.mockRestore() }
  })

  it('更新任务同步抛错时中止已排队的删除并传回原始错误', async () => {
    const failure = new DOMException('无法复制任务', 'DataCloneError')
    const tasks = { delete: vi.fn(), put: () => { throw failure } }
    const tx = { objectStore: () => tasks, abort: vi.fn() }
    const open = vi.spyOn(idb, 'openDB').mockResolvedValue({ transaction: () => tx } as unknown as IDBDatabase)
    try {
      await expect(db.commitTaskDeletion(['old'], [{ id: 'invalid' } as TaskRecord], [])).rejects.toBe(failure)
      expect(tasks.delete).toHaveBeenCalledWith('old')
      expect(tx.abort).toHaveBeenCalledOnce()
    } finally { open.mockRestore() }
  })
})

it('严格保存最终图片时拒绝无法解码的数据，不写入图片库', async () => {
  vi.spyOn(indexedDbBackend, 'getImage').mockResolvedValue(undefined)
  const put = vi.spyOn(indexedDbBackend, 'putImage')
  vi.stubGlobal('Image', class { onerror?: () => void; set src(_value: string) { queueMicrotask(() => this.onerror?.()) } })
  try {
    await expect(db.storeImageWithSize('data:image/png;base64,broken', 'generated', true)).rejects.toThrow('解码')
    expect(put).not.toHaveBeenCalled()
  } finally { vi.restoreAllMocks(); vi.unstubAllGlobals() }
})
