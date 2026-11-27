import { describe, expect, it, vi } from 'vitest'
import { enqueueImageRequest } from './imageRequestQueue'
import { SiteImageRateLimitError, SiteUserConcurrencyError } from './siteUserConcurrency'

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

it('未知账号时 Agent 可以占用全部十槽，画廊仍与它共享页面总额度', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const started = vi.fn(async () => gate)
  const gallery = vi.fn(async () => gate)
  const batches = Array.from({ length: 12 }, () => enqueueImageRequest(started, { agentBatch: true }))
  const ordinary = enqueueImageRequest(gallery)
  try {
    expect(started).toHaveBeenCalledTimes(10)
    expect(gallery).not.toHaveBeenCalled()
  } finally {
    release()
    await Promise.all([...batches, ordinary])
  }
  expect(started).toHaveBeenCalledTimes(12)
  expect(gallery).toHaveBeenCalledOnce()
})

it.each([true, false])('图片组画廊、补图和 Agent 共用账号容量，额度可查=%s', async (known) => {
  let finish!: () => void
  const gate = new Promise<void>((resolve) => { finish = resolve })
  const run = vi.fn(() => gate)
  const quota = known ? { scope: 'official-a', read: async () => ({ maxConcurrency: 4, currentConcurrency: 1 }) } : undefined
  const pending = Array.from({ length: 10 }, (_, index) => enqueueImageRequest(run, {
    officialImageGroup: true, agentBatch: index % 2 === 1, accountQuota: quota,
  }))
  try {
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(known ? 3 : 2))
  } finally {
    finish()
    await Promise.all(pending)
  }
})

it('图片组收到临时限流后，在 Retry-After 到期前暂停新任务且不重新生成失败图片', async () => {
  vi.useFakeTimers()
  const options = { officialImageGroup: true }
  const limited = vi.fn(async () => { throw new SiteImageRateLimitError('暂时限流', 4000) })
  const next = vi.fn(async () => 'ok')
  try {
    await expect(enqueueImageRequest(limited, options)).rejects.toThrow('暂时限流')
    const job = enqueueImageRequest(next, options)
    await vi.advanceTimersByTimeAsync(3999)
    expect(next).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(await job).toBe('ok')
    expect(limited).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})

it('同一账号两批共享一个快照并扣除外部占用，归属未知与其他账号独立调度', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const worker = vi.fn(async () => gate)
  const read = vi.fn(async () => ({ maxConcurrency: 5, currentConcurrency: 3 }))
  const first = { scope: 'user-a', read }
  const second = { scope: 'user-a', read: vi.fn(() => read()) }
  const requests = Array.from({ length: 6 }, (_, i) => enqueueImageRequest(worker, { accountQuota: i % 2 ? second : first, agentBatch: true }))
  try {
    await vi.waitFor(() => expect(worker).toHaveBeenCalledTimes(2))
    expect(read).toHaveBeenCalledOnce()
    expect(second.read).not.toHaveBeenCalled()
    await expect(enqueueImageRequest(async () => 'other', { agentBatch: true, accountQuota: { ...first, scope: 'user-b' } })).resolves.toBe('other')
    await expect(enqueueImageRequest(async () => 'unknown', { agentBatch: true })).resolves.toBe('unknown')
  } finally {
    release()
    await Promise.all(requests)
  }
})

it('满额时合并轮询，无空槽不发送；新快照有余量后立即调度', async () => {
  vi.useFakeTimers()
  const read = vi.fn<() => Promise<{ maxConcurrency: number; currentConcurrency: number }>>()
    .mockResolvedValueOnce({ maxConcurrency: 3, currentConcurrency: 3 })
    .mockResolvedValue({ maxConcurrency: 3, currentConcurrency: 1 })
  const worker = vi.fn(async () => 'ok')
  const options = { agentBatch: true, accountQuota: { scope: 'full', read } }
  try {
    const jobs = Array.from({ length: 4 }, () => enqueueImageRequest(worker, options))
    await vi.advanceTimersByTimeAsync(4999)
    expect(read).toHaveBeenCalledTimes(1)
    expect(worker).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await Promise.all(jobs)
    expect(worker).toHaveBeenCalledTimes(4)
    expect(read).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
  }
})

it.each(['超时', '网络异常', '账号或权限变化'])('满额后刷新遇到%s时释放过期占用，仍遵守本账号上次确认的五槽上限', async (cause) => {
  vi.useFakeTimers()
  const read = vi.fn<() => Promise<{ maxConcurrency: number; currentConcurrency: number } | null>>()
    .mockResolvedValueOnce({ maxConcurrency: 5, currentConcurrency: 5 })
    .mockImplementation(async () => {
      if (cause === '超时') return new Promise(() => {})
      if (cause === '网络异常') throw new Error('离线')
      return null
    })
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const worker = vi.fn(() => gate)
  const options = { agentBatch: true, accountQuota: { scope: 'stale', read } }
  const jobs = Array.from({ length: 10 }, () => enqueueImageRequest(worker, options))
  try {
    await vi.advanceTimersByTimeAsync(4999)
    expect(worker).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(3001)
    expect(read).toHaveBeenCalledTimes(2)
    expect(worker).toHaveBeenCalledTimes(5)
  } finally {
    release()
    await Promise.all(jobs)
    vi.useRealTimers()
  }
  expect(worker).toHaveBeenCalledTimes(10)
})

it('满额轮询中取消最后一个等待项会终止查询，不发图也不再轮询', async () => {
  vi.useFakeTimers()
  const read = vi.fn((_signal: AbortSignal) => new Promise<null>(() => {}))
  const controller = new AbortController()
  const worker = vi.fn(async () => 'unreachable')
  try {
    const job = enqueueImageRequest(worker, { agentBatch: true, accountQuota: { scope: 'closed', read }, signal: controller.signal }).catch((error) => error)
    await vi.advanceTimersByTimeAsync(0)
    controller.abort()
    expect((await job).name).toBe('AbortError')
    expect(read.mock.calls[0][0].aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(20000)
    expect(read).toHaveBeenCalledOnce()
    expect(worker).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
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

it('同批拒绝只收紧一次，退避后按成功次数逐个恢复并发', async () => {
  vi.useFakeTimers()
  let finishAll!: () => void
  const finished = new Promise<void>((resolve) => { finishAll = resolve })
  const attempts: { done: () => void; fail: () => void }[] = []
  const worker = () => Promise.race([finished, new Promise<void>((resolve, reject) => {
    attempts.push({ done: resolve, fail: () => reject(new SiteUserConcurrencyError('网关拒收')) })
  })])
  const jobs = Array.from({ length: 30 }, () => enqueueImageRequest(worker, { agentBatch: true }))
  try {
    expect(attempts).toHaveLength(10)
    attempts[0].fail()
    attempts[1].fail()
    attempts.slice(2, 10).forEach((attempt) => attempt.done())
    await vi.advanceTimersByTimeAsync(1999)
    expect(attempts).toHaveLength(10)
    await vi.advanceTimersByTimeAsync(1)
    expect(attempts).toHaveLength(15)
    attempts.slice(10, 15).forEach((attempt) => attempt.done())
    await vi.advanceTimersByTimeAsync(0)
    expect(attempts).toHaveLength(21)
  } finally {
    finishAll()
    await Promise.all(jobs)
    vi.useRealTimers()
  }
})

it('账号额度高于十个槽时先扣除外部占用，再执行页面的十槽限制', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const worker = vi.fn(async () => gate)
  const options = {
    agentBatch: true,
    accountQuota: { scope: 'large', read: async () => ({ maxConcurrency: 20, currentConcurrency: 15 }) },
  }
  const jobs = Array.from({ length: 12 }, () => enqueueImageRequest(worker, options))
  try {
    await vi.waitFor(() => expect(worker).toHaveBeenCalledTimes(5))
  } finally {
    release()
    await Promise.all(jobs)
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
