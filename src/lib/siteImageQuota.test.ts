// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://northbytehub.52ym.xyz/"}

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_PARAMS } from '../types'
import { createDefaultOpenAIProfile, normalizeSettings } from './apiProfiles'
import { callImageApi } from './api'
import { callAgentResponsesApi } from './agentApi'
import { prepareSiteImageQuota } from './siteImageQuota'
import { getSiteImageKeyTag, setSiteConnection } from './siteProfiles'

vi.mock('./siteMode', () => ({ IS_SITE_MODE: true }))
const profile = createDefaultOpenAIProfile({ baseUrl: `${window.location.origin}/v1`, apiKey: 'fixture-owned-image-key' })
const selected = { id: 8, user_id: 6, key: profile.apiKey, current_concurrency: 2 }
const other = { ...selected, id: 9, key: 'fixture-other-key', current_concurrency: 3 }
const fetchMock = vi.fn<typeof fetch>()

/** 模拟主站 JWT 授权的两个只读接口，分页响应使用真实分页字段。 */
function serve(account: unknown = { id: 6, concurrency: 5 }, rows: unknown[] = [selected, other]) {
  fetchMock.mockImplementation(async (url) => {
    if (url === '/api/v1/user/profile') return Response.json({ code: 0, data: account })
    const params = new URL(String(url), window.location.href).searchParams
    const page = Number(params.get('page'))
    const size = Number(params.get('page_size'))
    const items = rows.slice((page - 1) * size, page * size)
    return Response.json({ code: 0, data: { page, total: rows.length, page_size: size, pages: Math.max(1, Math.ceil(rows.length / size)), items } })
  })
}

beforeEach(() => {
  window.localStorage.setItem('auth_token', 'fixture-session')
  setSiteConnection(profile)
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  window.localStorage.clear()
  setSiteConnection()
  fetchMock.mockReset()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('本站 Agent 批次的用户并发', () => {
  it('账号上限三槽、外部占一槽时画廊和原生 Agent 合计只发送两个生图请求', async () => {
    const image = { ...profile, model: 'gpt-image-2', siteImageKeyTag: getSiteImageKeyTag(profile.baseUrl, profile.apiKey) }
    serve({ id: 6, concurrency: 3 }, [{ ...selected, current_concurrency: 1 }])
    const panel = fetchMock.getMockImplementation()!
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const generate = vi.fn(async () => {
      await gate
      return Response.json({ data: [{ b64_json: 'YWJj' }], output: [{ type: 'image_generation_call', result: 'YWJj' }] })
    })
    fetchMock.mockImplementation((url, init) => init?.method === 'POST' ? generate() : panel(url, init))
    const settings = normalizeSettings({ profiles: [image], agentApiConfigMode: 'native' })
    const agent = callAgentResponsesApi({ settings, profile: { ...image, apiMode: 'responses' }, input: 'agent', params: DEFAULT_PARAMS })
    const gallery = callImageApi({ settings, inputImageDataUrls: [], params: { ...DEFAULT_PARAMS, n: 10 }, prompt: 'cat' })
    try {
      await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(2))
    } finally {
      release()
      await Promise.all([agent, gallery])
    }
    expect(generate).toHaveBeenCalledTimes(11)
    expect((await gallery).images).toHaveLength(10)
  })
  it('图片组后续任务在主站暂不可用时沿用已核实的硬上限，切换登录后作废', async () => {
    const tagged = { ...profile, siteImageKeyTag: getSiteImageKeyTag(profile.baseUrl, profile.apiKey) }
    const signal = new AbortController().signal
    serve({ id: 6, concurrency: 1 }, [selected])
    const first = await prepareSiteImageQuota(tagged)
    expect(await first?.read(signal)).toEqual({ maxConcurrency: 1, currentConcurrency: 2 })
    fetchMock.mockResolvedValue(Response.json({}, { status: 503 }))
    const fallback = await prepareSiteImageQuota(tagged)
    expect(fallback?.scope).toBe(first?.scope)
    expect(await fallback?.read(signal)).toEqual({ maxConcurrency: 1 })
    window.localStorage.setItem('auth_token', 'fixture-switched-session')
    expect(await prepareSiteImageQuota(tagged)).toBeUndefined()
  })
  it('跨页核对密钥归属，并汇总本人所有 Key，包括选中项之后的占用', async () => {
    const rows = Array.from({ length: 105 }, (_, index) => ({ ...other, id: index + 30, key: `fixture-${index}`, current_concurrency: 1 }))
    serve({ id: 6, concurrency: 150 }, [...rows, selected, other])
    const quota = await prepareSiteImageQuota(profile)
    const snapshot = await quota?.read(new AbortController().signal)
    expect(snapshot).toEqual({ maxConcurrency: 150, currentConcurrency: 110 })
    expect(quota?.scope).toContain(window.location.origin)
    expect(JSON.stringify([quota, snapshot])).not.toMatch(/fixture-/)
    for (const [url, options] of fetchMock.mock.calls) {
      expect(String(url)).toMatch(/^\/api\/v1\/(user\/profile|keys\?page=\d+&page_size=\d+)$/)
      expect(options).toMatchObject({ method: 'GET', headers: { Authorization: 'Bearer fixture-session' }, credentials: 'same-origin', cache: 'no-store', redirect: 'error' })
      expect(options?.body).toBeUndefined()
    }
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('page=2&'))).toBe(true)
  })

  it('满额或超额仍返回有效快照，刷新时重新读取并发和所有 Key 的占用', async () => {
    serve()
    const quota = await prepareSiteImageQuota(profile)
    expect(await quota?.read(new AbortController().signal)).toEqual({ maxConcurrency: 5, currentConcurrency: 5 })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    serve({ id: 6, concurrency: 3 })
    expect(await quota?.read(new AbortController().signal)).toEqual({ maxConcurrency: 3, currentConcurrency: 5 })
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it.each([0, -1])('主站并发 %s 为无限额，仍受页面队列上限约束', async (concurrency) => {
    serve({ id: 6, concurrency })
    const quota = await prepareSiteImageQuota(profile)
    expect(await quota?.read(new AbortController().signal)).toEqual({ maxConcurrency: Number.MAX_SAFE_INTEGER, currentConcurrency: 5 })
  })

  it.each([
    ['无所属 Key', [other]], ['掩码', [{ ...selected, key: 'fixture-***' }]],
    ['跨用户', [selected, { ...other, user_id: 4 }]], ['非法计数', [{ ...selected, current_concurrency: '3' }]],
    ['负数计数', [{ ...selected, current_concurrency: -1 }]], ['重复 ID', [selected, selected]],
  ])('%s 的数据不能用于已验证账号调度', async (_reason, rows) => {
    serve({ id: 6, concurrency: 2 }, rows as unknown[])
    expect(await prepareSiteImageQuota(profile)).toBeUndefined()
  })

  it('旧站部分 Key 缺少实时占用时，保留已核对的账号上限且不返回部分合计', async () => {
    serve({ id: 6, concurrency: 4 }, [{ ...other, current_concurrency: undefined }, selected])
    const quota = await prepareSiteImageQuota(profile)
    expect(await quota?.read(new AbortController().signal)).toEqual({ maxConcurrency: 4 })
  })

  it.each([{}, { id: -1, concurrency: 5 }, { id: 6, concurrency: '5' }])('忽略异常用户数据 %j', async (account) => {
    serve(account)
    expect(await prepareSiteImageQuota(profile)).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it.each([401, 403, 404, 500])('主站返回 HTTP %s 时允许调度回退', async (status) => {
    fetchMock.mockResolvedValue(new Response('fixture-sensitive-debug', { status }))
    expect(await prepareSiteImageQuota(profile)).toBeUndefined()
  })

  it('外站、掩码和未登录时不会发送凭据', async () => {
    expect(await prepareSiteImageQuota({ ...profile, baseUrl: 'https://external.invalid/v1' })).toBeUndefined()
    expect(await prepareSiteImageQuota({ ...profile, apiKey: 'fixture-***' })).toBeUndefined()
    window.localStorage.removeItem('auth_token')
    expect(await prepareSiteImageQuota(profile)).toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('账号切换后放弃尚未使用的快照和后续查询', async () => {
    serve()
    const quota = await prepareSiteImageQuota(profile)
    window.localStorage.setItem('auth_token', 'fixture-new-session')
    expect(await quota?.read(new AbortController().signal)).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('同账号的不同 Key 共享调度范围，其他已验证账号使用独立范围', async () => {
    serve()
    const first = await prepareSiteImageQuota(profile)
    const second = await prepareSiteImageQuota({ ...profile, apiKey: other.key })
    expect(first?.scope).toBeDefined()
    expect(second?.scope).toBe(first?.scope)
    serve({ id: 19, concurrency: 5 }, [{ ...selected, user_id: 19 }])
    window.localStorage.setItem('auth_token', 'fixture-new-session')
    const switched = await prepareSiteImageQuota(profile)
    expect(switched?.scope).toBeDefined()
    expect(switched?.scope).not.toBe(first?.scope)
  })

  it('超过采样页数上限时只读取第一页，并释放待用额度', async () => {
    const rows = Array.from({ length: 1001 }, (_, index) => ({ ...selected, id: index + 1 }))
    serve({ id: 6, concurrency: 5 }, rows)
    expect(await prepareSiteImageQuota(profile)).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('首次排队前快照过期时重新采样，预先取消时不读取缓存或主站', async () => {
    vi.useFakeTimers()
    serve()
    await expect(prepareSiteImageQuota(profile, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchMock).not.toHaveBeenCalled()
    const quota = await prepareSiteImageQuota(profile)
    await expect(quota!.read(AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(2000)
    serve({ id: 6, concurrency: 9 }, [selected])
    expect(await quota?.read(new AbortController().signal)).toEqual({ maxConcurrency: 9, currentConcurrency: 2 })
  })

  it('读取分页时登录变化或总条数与实际不符，丢弃整次结果', async () => {
    const account = { code: 0, data: { id: 6, concurrency: 2 } }
    const page = { page: 1, pages: 1, page_size: 100, total: 2, items: [selected] }
    fetchMock.mockResolvedValueOnce(Response.json(account)).mockResolvedValueOnce(Response.json({ code: 0, data: page }))
    expect(await prepareSiteImageQuota(profile)).toBeUndefined()
    fetchMock.mockResolvedValueOnce(Response.json(account)).mockImplementationOnce(async () => {
      window.localStorage.setItem('auth_token', 'fixture-new-session')
      return Response.json({ code: 0, data: { ...page, total: 1 } })
    })
    expect(await prepareSiteImageQuota(profile)).toBeUndefined()
  })

  it('已验证账号刷新途中切换站点连接时丢弃结果', async () => {
    serve()
    const quota = await prepareSiteImageQuota(profile)
    await quota?.read(new AbortController().signal)
    fetchMock.mockImplementationOnce(async () => {
      setSiteConnection({ ...profile, baseUrl: 'https://other.invalid/v1' })
      return Response.json({ code: 0, data: { id: 6, concurrency: 5 } })
    })
    expect(await quota?.read(new AbortController().signal)).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('密钥已删除或查到另一账号时，刷新不会复用旧额度', async () => {
    serve()
    const quota = await prepareSiteImageQuota(profile)
    await quota?.read(new AbortController().signal)
    serve({ id: 6, concurrency: 5 }, [other])
    expect(await quota?.read(new AbortController().signal)).toBeNull()
    serve({ id: 7, concurrency: 25 }, [{ ...selected, user_id: 7 }])
    expect(await quota?.read(new AbortController().signal)).toBeNull()
  })

  it('等待主站时可取消，总超时回退并清理计时器', async () => {
    vi.useFakeTimers()
    fetchMock.mockImplementation((_url, options) => new Promise((_resolve, reject) => {
      options!.signal!.addEventListener('abort', () => reject(new DOMException('abort', 'AbortError')))
    }))
    const controller = new AbortController()
    const cancelled = expect(prepareSiteImageQuota(profile, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    controller.abort()
    await cancelled
    const timedOut = prepareSiteImageQuota(profile)
    await vi.advanceTimersByTimeAsync(5000)
    expect(await timedOut).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })
})
