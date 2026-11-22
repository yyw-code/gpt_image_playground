import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentConversation, TaskRecord } from '../types'

const invoke = vi.hoisted(() => vi.fn())

vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke }))
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: vi.fn() }))

import { addImageIfMissing, addTaskIfMissing, addThumbnailIfMissing, getAllTasks, getImage, getStoredImageThumbnail, hashDataUrl, putImage, putImageThumbnail, storeImageWithSize } from './db'
import { bytesToBase64 } from './dataUrl'
import { applyAgentConversationChanges, commitTaskDeletion, dataUrlToPayload, mergeAgentConversationBackups, putTask } from './dbTauri'

/** 按 Rust 侧的格式模拟 image_put / image_get：请求头带元数据，响应为长度前缀 + JSON + 文件内容 */
function fakeFileBackend() {
  const files = new Map<string, { meta: Record<string, unknown>; bytes: Uint8Array }>()
  invoke.mockImplementation(async (cmd: string, args: unknown, opts?: { headers: Record<string, string> }) => {
    if (cmd === 'image_put' || cmd === 'thumbnail_put') {
      const h = opts!.headers
      const num = (v?: string) => (v === undefined ? null : Number(v))
      files.set(`${cmd}:${decodeURIComponent(h['x-id'])}`, {
        meta: {
          mime: h['x-mime'],
          width: num(h['x-width']),
          height: num(h['x-height']),
          source: h['x-source'] ?? null,
          createdAt: num(h['x-created-at']),
          thumbnailVersion: num(h['x-thumbnail-version']),
        },
        bytes: new Uint8Array(args as Uint8Array),
      })
      return null
    }
    if (cmd === 'image_get' || cmd === 'thumbnail_get') {
      const file = files.get(`${cmd.replace('get', 'put')}:${(args as { id: string }).id}`)
      if (!file) return new ArrayBuffer(0)
      const json = new TextEncoder().encode(JSON.stringify(file.meta))
      const out = new Uint8Array(4 + json.length + file.bytes.length)
      new DataView(out.buffer).setUint32(0, json.length, true)
      out.set(json, 4)
      out.set(file.bytes, 4 + json.length)
      return out.buffer
    }
    throw new Error(`未模拟的命令：${cmd}`)
  })
  return files
}

function randomBytes(len: number) {
  const bytes = new Uint8Array(len)
  for (let i = 0; i < len; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536))
  return bytes
}

describe('dbTauri', () => {
  beforeEach(() => {
    invoke.mockReset()
  })

  it('db.ts 门面在客户端中转发到 Rust 命令', async () => {
    invoke.mockResolvedValue([{ id: 't1' }])
    await expect(getAllTasks()).resolves.toEqual([{ id: 't1' }])
    expect(invoke).toHaveBeenCalledWith('tasks_get_all', undefined, undefined)
  })

  it('大图以二进制传输并原样还原 dataUrl 和元数据', async () => {
    const files = fakeFileBackend()
    const bytes = randomBytes(6 * 1024 * 1024 + 3)
    const dataUrl = `data:image/png;base64,${bytesToBase64(bytes)}`

    await putImage({ id: 'abc123', dataUrl, createdAt: 1700000000000, source: 'generated', width: 1024, height: 1536 })

    const [, payload, opts] = invoke.mock.calls[0]
    expect(payload).toBeInstanceOf(Uint8Array)
    expect(payload.length === bytes.length && payload.every((b: number, i: number) => b === bytes[i])).toBe(true)
    expect(opts.headers).toEqual({
      'x-mime': 'image/png',
      'x-id': 'abc123',
      'x-width': '1024',
      'x-height': '1536',
      'x-source': 'generated',
      'x-created-at': '1700000000000',
    })
    expect(files.size).toBe(1)

    const image = await getImage('abc123')
    expect(image).toEqual({ id: 'abc123', dataUrl, createdAt: 1700000000000, source: 'generated', width: 1024, height: 1536 })
  })

  it('缩略图往返，缺省字段还原为 undefined', async () => {
    fakeFileBackend()
    const thumbnailDataUrl = `data:image/webp;base64,${bytesToBase64(randomBytes(1000))}`
    await putImageThumbnail({ id: 'abc123', thumbnailDataUrl, thumbnailVersion: 2 })
    expect(invoke.mock.calls[0][2].headers).toEqual({ 'x-mime': 'image/webp', 'x-id': 'abc123', 'x-thumbnail-version': '2' })
    await expect(getStoredImageThumbnail('abc123')).resolves.toEqual({
      id: 'abc123',
      thumbnailDataUrl,
      width: undefined,
      height: undefined,
      thumbnailVersion: 2,
    })
  })

  it('不存在时返回 undefined', async () => {
    fakeFileBackend()
    await expect(getImage('missing')).resolves.toBeUndefined()
    await expect(getStoredImageThumbnail('missing')).resolves.toBeUndefined()
  })

  it('非 base64 或非法 base64 的 dataUrl 按原文保存并原样返回', async () => {
    fakeFileBackend()
    for (const dataUrl of ['data:text/plain,hello%20世界', 'data:image/png;base64,@@不是base64@@']) {
      expect(dataUrlToPayload(dataUrl).mime).toBe('text/x-data-url')
      await putImage({ id: 'raw', dataUrl })
      expect((await getImage('raw'))?.dataUrl).toBe(dataUrl)
    }
  })

  it('非规范 base64 和首尾带空格的 mime 走原文兜底，读回与原串一致', async () => {
    fakeFileBackend()
    const cases = [
      'data:image/png;base64,AAAA\nAAAA', // 换行
      'data:image/png;base64,AAE', // 缺少填充
      'data:image/png;base64,AAF=', // 末尾多余比特非零
      'data:image/png;base64,AB==', // 末尾多余比特非零
      'data:image/png;base64,A=AA', // 填充出现在中间
      'data: image/png;base64,AAAA', // mime 首部空格
      'data:image/png ;base64,AAAA', // mime 尾部空格
      'data:text/x-data-url;base64,AAAA', // 与兜底标记冲突的 mime
    ]
    for (const dataUrl of cases) {
      expect(dataUrlToPayload(dataUrl).mime, dataUrl).toBe('text/x-data-url')
      await putImage({ id: 'raw', dataUrl })
      expect((await getImage('raw'))?.dataUrl).toBe(dataUrl)
    }
    for (const dataUrl of ['data:image/png;base64,AAE=', 'data:image/png;base64,AA==', 'data:image/png;base64,', 'data:image/png;base64,AAAA']) {
      expect(dataUrlToPayload(dataUrl).mime, dataUrl).toBe('image/png')
      await putImage({ id: 'canon', dataUrl })
      expect((await getImage('canon'))?.dataUrl).toBe(dataUrl)
    }
  })

  it('外部导入的非法元数据被忽略，任意 id 编码后传递', async () => {
    fakeFileBackend()
    const dataUrl = 'data:image/png;base64,AAAA'
    const id = '../奇怪 id\n'
    await putImage({ id, dataUrl, width: NaN, height: Infinity, createdAt: Number.NaN, source: 'weird' as never })
    expect(invoke.mock.calls[0][2].headers).toEqual({ 'x-id': encodeURIComponent(id), 'x-mime': 'image/png' })
    await expect(getImage(id)).resolves.toEqual({ id, dataUrl, createdAt: undefined, source: undefined, width: undefined, height: undefined })

    await putImageThumbnail({ id, thumbnailDataUrl: dataUrl, width: 10, thumbnailVersion: NaN })
    expect(invoke.mock.calls[2][2].headers).toEqual({ 'x-id': encodeURIComponent(id), 'x-mime': 'image/png', 'x-width': '10' })
  })

  it('保留 mime 参数', () => {
    const payload = dataUrlToPayload('data:image/svg+xml;charset=utf-8;base64,PHN2Zy8+')
    expect(payload.mime).toBe('image/svg+xml;charset=utf-8')
    expect(new TextDecoder().decode(payload.bytes)).toBe('<svg/>')
  })

  it('Rust 返回的错误转换为带 code 的 Error', async () => {
    invoke.mockRejectedValue({ code: 'unavailable', message: '数据目录不可写' })
    const err = await getAllTasks().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toBe('数据目录不可写')
    expect((err as Error & { code: string }).code).toBe('unavailable')

    invoke.mockRejectedValue('plain failure')
    await expect(getImage('x')).rejects.toThrow('plain failure')
  })

  it('任务和对话以 id + JSON 文本传给 Rust', async () => {
    invoke.mockResolvedValue(null)
    const task = { id: 't1', prompt: 'hi' } as unknown as TaskRecord
    await expect(putTask(task)).resolves.toBe('t1')
    expect(invoke).toHaveBeenLastCalledWith('task_put', { id: 't1', data: JSON.stringify(task) }, undefined)

    invoke.mockResolvedValueOnce([]).mockResolvedValueOnce(true)
    const conversation: AgentConversation = { id: 'c1', title: '合并', updatedAt: 1, createdAt: 1, rounds: [], messages: [] }
    await commitTaskDeletion(['t0'], [task], [{ next: conversation }])
    expect(invoke).toHaveBeenLastCalledWith('conversations_commit_changes', {
      deletedIds: ['t0'], tasks: [{ id: 't1', data: JSON.stringify(task) }],
      conversations: [{ id: 'c1', expected: null, next: JSON.stringify(conversation) }],
    }, undefined)
  })

  it('桌面并发保存冲突时读取最新原文再合并，保留另一窗口新增的分支', async () => {
    const before: AgentConversation = { id: 'chat', title: '原名', createdAt: 1, updatedAt: 1, rounds: [], messages: [] }
    const remote: AgentConversation = { ...before, updatedAt: 2, rounds: [{ id: 'new-branch', index: 1, userMessageId: 'u1', prompt: '另一窗口',
      inputImageIds: [], outputTaskIds: [], status: 'done', error: null, createdAt: 2, finishedAt: 3 }] }
    const next = { ...before, title: '新名', updatedAt: 3 }
    const raw = JSON.stringify(remote, null, 2)
    invoke.mockResolvedValueOnce([{ id: before.id, data: JSON.stringify(before) }]).mockResolvedValueOnce(false)
      .mockResolvedValueOnce([{ id: remote.id, data: raw }]).mockResolvedValueOnce(true)
    await applyAgentConversationChanges([{ previous: before, next }])
    expect(invoke).toHaveBeenCalledTimes(4)
    const patch = invoke.mock.lastCall![1].conversations[0]
    expect(patch.expected).toBe(raw)
    expect(JSON.parse(patch.next)).toMatchObject({ title: '新名', rounds: remote.rounds })
  })

  it('桌面合并备份仅写本次会话，保留历史分支并返回其他会话；磁盘错误直接抛出', async () => {
    const first: AgentConversation = { id: 'one', title: '本地', createdAt: 1, updatedAt: 5, rounds: [], messages: [] }
    const other = { ...first, id: 'other' }
    invoke.mockResolvedValueOnce([{ id: first.id, data: JSON.stringify(first) }]).mockResolvedValueOnce(true).mockResolvedValueOnce([first, other])
    await expect(mergeAgentConversationBackups([{ ...first, title: '旧备份', updatedAt: 1 }])).resolves.toEqual([first, other])
    expect(invoke.mock.calls[0][1].ids).toEqual([first.id])
    expect(invoke.mock.calls[1][1].conversations.map((item: { id: string }) => item.id)).toEqual([first.id])
    invoke.mockRejectedValueOnce({ code: 'io', message: '磁盘失败' })
    await expect(applyAgentConversationChanges([{ previous: first }])).rejects.toThrow('磁盘失败')
  })

  it('导入时传入仅补缺标记，并保留 Rust 返回的新增、跳过或失败结果', async () => {
    const task = { id: 'restore-task', prompt: 'fixture' } as TaskRecord
    invoke.mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockRejectedValueOnce({ code: 'io', message: '磁盘写入失败' })
    await expect(addTaskIfMissing(task)).resolves.toBe(false)
    expect(invoke).toHaveBeenLastCalledWith('task_put', { id: task.id, data: JSON.stringify(task), onlyIfMissing: true }, undefined)
    await expect(addImageIfMissing({ id: 'i', dataUrl: 'data:image/png;base64,AQ==', width: 12 })).resolves.toBe(true)
    expect(invoke).toHaveBeenLastCalledWith('image_put', new Uint8Array([1]), { headers: {
      'x-id': 'i', 'x-mime': 'image/png', 'x-width': '12', 'x-only-if-missing': 'true',
    } })
    await expect(addThumbnailIfMissing({ id: 'i', thumbnailDataUrl: 'data:image/webp;base64,Ag==', thumbnailVersion: 2 })).rejects.toThrow('磁盘写入失败')
    expect(invoke).toHaveBeenLastCalledWith('thumbnail_put', new Uint8Array([2]), { headers: {
      'x-id': 'i', 'x-mime': 'image/webp', 'x-thumbnail-version': '2', 'x-only-if-missing': 'true',
    } })
  })

  it('storeImageWithSize 经门面写入客户端存储', async () => {
    const files = fakeFileBackend()
    const dataUrl = `data:image/png;base64,${bytesToBase64(randomBytes(64))}`
    const result = await storeImageWithSize(dataUrl, 'upload')
    expect(result.id).toBe(await hashDataUrl(dataUrl))
    expect(files.has(`image_put:${result.id}`)).toBe(true)
    expect((await getImage(result.id))?.dataUrl).toBe(dataUrl)
  })
})
