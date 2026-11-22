import { describe, expect, it, vi } from 'vitest'
import { enqueueImageRequest } from './imageRequestQueue'
import { SiteUserConcurrencyError } from './siteUserConcurrency'

describe.each(['openai', 'grok'] as const)('%s 页面图片请求队列', (lane) => {
  it('跨任务共享十个槽位，第十一个等待，任一完成立即补位', async () => {
    const releases: (() => void)[] = []
    const workers = Array.from({ length: 10 }, () => {
      const gate = new Promise<void>((resolve) => { releases.push(resolve) })
      return vi.fn(() => gate)
    })
    const running = workers.map((worker) => enqueueImageRequest(worker, { lane }))
    const events = vi.fn()
    const next = vi.fn(async () => 'eleventh')
    const eleventh = enqueueImageRequest(next, { lane, onState: events })
    try {
      workers.forEach((worker) => expect(worker).toHaveBeenCalledOnce())
      expect(next).not.toHaveBeenCalled()
      expect(events).toHaveBeenCalledWith('queued', 1)
      releases[2]()
      await running[2]
      expect(await eleventh).toBe('eleventh')
      expect(events).toHaveBeenCalledWith('running', 0)
    } finally {
      releases.forEach((release) => release())
      await Promise.all([...running, eleventh])
    }
  })

  it('取消等待项不发送，失败释放槽位并继续后续任务', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const running = Array.from({ length: 10 }, () => enqueueImageRequest(() => gate, { lane }))
    const cancelled = new AbortController()
    const skipped = vi.fn(async () => 'skipped')
    const pending = enqueueImageRequest(skipped, { lane, signal: cancelled.signal }).catch((error) => error)
    const failed = enqueueImageRequest(async () => { throw new Error('429') }, { lane }).catch((error) => error)
    const lastWorker = vi.fn(async () => 'last')
    const last = enqueueImageRequest(lastWorker, { lane })
    try {
      cancelled.abort()
      expect(skipped).not.toHaveBeenCalled()
      expect(lastWorker).not.toHaveBeenCalled()
      release()
      expect((await pending).name).toBe('AbortError')
      expect((await failed).message).toBe('429')
      expect(await last).toBe('last')
    } finally {
      release()
      await Promise.all([...running, pending, failed, last])
    }
  })

  it('已取消的请求不占用槽位或发送请求', async () => {
    const controller = new AbortController()
    controller.abort()
    const worker = vi.fn(async () => 'unexpected')
    await expect(enqueueImageRequest(worker, { lane, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(worker).not.toHaveBeenCalled()
  })
})

it('GPT 与 Grok 分别共享十个前端槽位', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const workers = Array.from({ length: 20 }, () => vi.fn(() => gate))
  const requests = workers.map((worker, index) => enqueueImageRequest(worker, { lane: index < 10 ? 'openai' : 'grok' }))
  try {
    workers.forEach((worker) => expect(worker).toHaveBeenCalledOnce())
  } finally {
    release()
    await Promise.all(requests)
  }
})

it('两个 Agent 会话共用两张图片的额度，画廊可同时使用剩余八个槽', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const started = vi.fn(async () => gate)
  const gallery = vi.fn(async () => gate)
  const batches = Array.from({ length: 8 }, () => enqueueImageRequest(started, { agentBatch: true }))
  const ordinary = Array.from({ length: 9 }, () => enqueueImageRequest(gallery))
  try {
    expect(started).toHaveBeenCalledTimes(2)
    expect(gallery).toHaveBeenCalledTimes(8)
  } finally {
    release()
    await Promise.all([...batches, ...ordinary])
  }
  expect(started).toHaveBeenCalledTimes(8)
  expect(gallery).toHaveBeenCalledTimes(9)
})

it('用户槽拒绝后显示排队并释放槽位，按 Retry-After 重试，原位置只交付一个结果', async () => {
  vi.useFakeTimers()
  const events = vi.fn()
  const worker = vi.fn<() => Promise<string>>()
    .mockRejectedValueOnce(new SiteUserConcurrencyError('并发拒绝', 5000))
    .mockResolvedValueOnce('已保存')
  try {
    const pending = enqueueImageRequest(worker, { agentBatch: true, onState: events })
    await vi.advanceTimersByTimeAsync(0)
    expect(events.mock.lastCall?.[0]).toBe('queued')
    expect(await enqueueImageRequest(async () => '画廊可以继续')).toBe('画廊可以继续')
    await vi.advanceTimersByTimeAsync(4999)
    expect(worker).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(await pending).toBe('已保存')
    expect(events.mock.calls.filter(([state]) => state === 'finished')).toHaveLength(1)
    expect(worker).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
  }
})

it('发送在本地写入尝试之后，写入期间停止或写入失败均不会提交', async () => {
  let finish!: () => void
  const gate = new Promise<void>((resolve) => { finish = resolve })
  const controller = new AbortController()
  const worker = vi.fn(async () => 'sent')
  const stopped = enqueueImageRequest(worker, { agentBatch: true, beforeStart: () => gate, signal: controller.signal })
  expect(worker).not.toHaveBeenCalled()
  controller.abort()
  finish()
  await expect(stopped).rejects.toMatchObject({ name: 'AbortError' })
  await expect(enqueueImageRequest(worker, { agentBatch: true, beforeStart: async () => { throw new Error('写入失败') } })).rejects.toThrow('写入失败')
  expect(worker).not.toHaveBeenCalled()
})

it('连续用户槽拒绝最多重试两次，未确认未受理的错误直接交付', async () => {
  vi.useFakeTimers()
  const refused = new SiteUserConcurrencyError('并发拒绝')
  try {
    const rejected = vi.fn(async () => { throw refused })
    const exhausted = enqueueImageRequest(rejected, { agentBatch: true }).catch((error) => error)
    await vi.runAllTimersAsync()
    expect(await exhausted).toBe(refused)
    expect(rejected).toHaveBeenCalledTimes(3)
    for (const error of [new Error('HTTP 429'), new Error('网络断开'), new SiteUserConcurrencyError('等待过长', 90000)]) {
      const worker = vi.fn(async () => { throw error })
      await expect(enqueueImageRequest(worker, { agentBatch: true })).rejects.toBe(error)
      expect(worker).toHaveBeenCalledOnce()
    }
    const gallery = vi.fn(async () => { throw refused })
    await expect(enqueueImageRequest(gallery)).rejects.toBe(refused)
    expect(gallery).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})

it.each(['停止', '删除'])('退避期间%s时不再提交图片', async (action) => {
  vi.useFakeTimers()
  const controller = new AbortController()
  let deleted = false
  const worker = vi.fn(async () => { throw new SiteUserConcurrencyError('并发拒绝') })
  try {
    const pending = enqueueImageRequest(worker, {
      agentBatch: true, isCancelled: () => deleted, signal: controller.signal,
    }).catch((error) => error)
    await vi.advanceTimersByTimeAsync(0)
    if (action === '停止') controller.abort()
    else deleted = true
    await vi.runAllTimersAsync()
    expect(await pending).toMatchObject({ name: 'AbortError' })
    expect(worker).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})
