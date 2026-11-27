// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://northbytehub.52ym.xyz/draw/"}
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createDefaultOpenAIProfile } from '../lib/apiProfiles'
import { fetchSiteKeys, type SiteKeyPage } from '../lib/siteKeys'
import { getSiteImageKeyTag, setSiteConnection } from '../lib/siteProfiles'
import { useSiteImageKeyLookup } from './useSiteImageKeyLookup'

vi.mock('../lib/siteMode', () => ({ IS_SITE_MODE: true }))
vi.mock('../lib/siteKeys', async (original) => ({ ...await original<typeof import('../lib/siteKeys')>(), fetchSiteKeys: vi.fn() }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const profile = createDefaultOpenAIProfile({ id: 'lookup', baseUrl: 'https://northbytehub.52ym.xyz/v1', apiKey: 'fixture-image' })
const tag = getSiteImageKeyTag(profile.baseUrl, profile.apiKey)
const item = { id: 1, key: profile.apiKey, name: '测试', groupName: '测试分组', platform: 'openai', status: 'active', quota: 0, quotaUsed: 0, expiresAt: null, siteImageKeyTag: tag }
const update = vi.fn()
let root: ReturnType<typeof createRoot>

/** 模拟当前编辑或正在使用的配置；接口全部使用测试夹具。 */
function Lookup({ apiKey = profile.apiKey, siteImageKeyTag }: { apiKey?: string; siteImageKeyTag?: string }) {
  const error = useSiteImageKeyLookup({ ...profile, apiKey, siteImageKeyTag }, update)
  return <span>{error}</span>
}
beforeEach(() => {
  vi.useFakeTimers()
  setSiteConnection(profile)
  window.localStorage.setItem('auth_token', 'fixture-login')
  root = createRoot(document.createElement('div'))
})
afterEach(() => {
  act(() => root.unmount())
  vi.useRealTimers()
  vi.mocked(fetchSiteKeys).mockReset()
  update.mockReset()
  window.localStorage.clear()
  setSiteConnection()
})

it('手填和历史 Key 自动匹配后续页，匹配后停止，换到其他分组清除旧标记', async () => {
  vi.mocked(fetchSiteKeys).mockResolvedValueOnce({ page: 1, pages: 3, items: [] }).mockResolvedValueOnce({ page: 2, pages: 3, items: [item] })
  act(() => root.render(<Lookup />))
  await act(() => vi.advanceTimersByTimeAsync(350))
  expect(update).toHaveBeenCalledExactlyOnceWith(profile.apiKey, tag)
  expect(fetchSiteKeys).toHaveBeenCalledTimes(2)
  const other = 'fixture-other'
  vi.mocked(fetchSiteKeys).mockResolvedValueOnce({ page: 1, pages: 1, items: [{ ...item, key: other, siteImageKeyTag: undefined }] })
  act(() => root.render(<Lookup apiKey={other} siteImageKeyTag={tag} />))
  await act(() => vi.advanceTimersByTimeAsync(350))
  expect(update).toHaveBeenLastCalledWith(other, undefined)
})

it('切换密钥后丢弃迟到结果；查询失败保留原配置', async () => {
  let finish!: (value: SiteKeyPage) => void
  vi.mocked(fetchSiteKeys).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    .mockRejectedValueOnce(new Error('读取个人密钥失败'))
  act(() => root.render(<Lookup />))
  await act(() => vi.advanceTimersByTimeAsync(350))
  act(() => root.render(<Lookup apiKey="fixture-next" siteImageKeyTag={tag} />))
  await act(async () => finish({ page: 1, pages: 1, items: [item] }))
  await act(() => vi.advanceTimersByTimeAsync(350))
  expect(update).not.toHaveBeenCalled()
})
