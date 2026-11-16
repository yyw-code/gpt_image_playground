// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDefaultOpenAIProfile } from '../../lib/apiProfiles'
import { fetchApiModels, type ApiModelCatalog } from '../../lib/apiModels'
import type { ApiProfile } from '../../types'
import ApiModelFields from './ApiModelFields'

vi.mock('../../lib/apiModels', () => ({ fetchApiModels: vi.fn() }))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: ReturnType<typeof createRoot> | null = null
const fetchMock = vi.mocked(fetchApiModels)
const profile = createDefaultOpenAIProfile({ id: 'first', apiKey: 'fixture-first', model: 'saved-model', apiMode: 'responses', imageGenerationModel: '' })

afterEach(() => {
  act(() => root?.unmount())
  root = null
  document.body.replaceChildren()
  vi.restoreAllMocks()
  fetchMock.mockReset()
})

/** 挂载真实查询及字段组件，可切换连接，验证异步响应不跨配置显示。 */
function renderFields() {
  const container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const change = vi.fn()
  const commit = vi.fn()
  /** 复用同一组件实例切换配置或密钥，覆盖响应竞态与锁定策略。 */
  const render = (next = profile, locked = false) => act(() => root!.render(<ApiModelFields profile={next} locked={locked} onChange={change} onCommit={commit} />))
  render()
  return { container, change, commit, render }
}

describe('当前配置的模型查询状态', () => {
  it('Grok 显示图片查询和手填入口，忽略遗留 Responses 模式；切回 GPT 恢复文本与工具', async () => {
    fetchMock.mockResolvedValue({ text: ['grok-4'], image: ['grok-imagine-image'], unknown: [] })
    const p = renderFields()
    p.render({ ...profile, provider: 'grok' })
    await act(async () => p.container.querySelector('button')!.click())
    expect(p.container.textContent).toContain('已获取 1 个图片模型')
    expect(p.container.textContent).not.toContain('图像工具模型')
    act(() => p.container.querySelector<HTMLButtonElement>('[aria-label="选择图片模型 ID"]')!.click())
    expect(p.container.querySelector('[role="listbox"]')!.textContent).toContain('grok-imagine-image')
    expect(p.container.querySelector('[role="listbox"]')!.textContent).not.toContain('grok-4')
    expect(p.container.querySelector<HTMLInputElement>('input[type="text"]')!.value).toBe('saved-model')
    p.render(profile)
    expect(p.container.textContent).toContain('文本模型 ID')
    expect(p.container.textContent).toContain('图像工具模型')
  })
  it('仅在点击时查询，文本与图像工具候选独立，成功不覆盖保存值', async () => {
    fetchMock.mockResolvedValue({ text: ['text-discovered'], image: ['image-discovered'], unknown: [] })
    const p = renderFields()
    expect(fetchMock).not.toHaveBeenCalled()
    await act(async () => p.container.querySelector('button')!.click())
    expect(fetchMock).toHaveBeenCalledWith(profile, expect.any(AbortSignal))
    expect(p.container.textContent).toContain('已获取 1 个文本模型、1 个图像工具模型')
    for (const label of ['文本模型 ID', '图像工具模型']) {
      act(() => p.container.querySelector<HTMLButtonElement>(`[aria-label="选择${label}"]`)!.click())
    }
    const lists = p.container.querySelectorAll('[role="listbox"]')
    expect(lists[0].textContent).toContain('text-discovered')
    expect(lists[0].textContent).not.toContain('image-discovered')
    expect(lists[1].textContent).toContain('image-discovered')
    expect(lists[1].textContent).not.toContain('text-discovered')
    expect(p.container.querySelectorAll('[role="option"]')).toHaveLength(4)
    expect(p.container.querySelector<HTMLInputElement>('input[type="text"]')!.value).toBe('saved-model')
    expect(p.change).not.toHaveBeenCalled()
    expect(p.commit).not.toHaveBeenCalled()
  })

  it.each(['id', 'apiKey', 'baseUrl', 'apiProxy'] as const)('改变 %s 后取消旧请求，迟到结果不污染新配置', async (field) => {
    let finish!: (models: ApiModelCatalog) => void
    fetchMock.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    const p = renderFields()
    act(() => p.container.querySelector('button')!.click())
    const signal = fetchMock.mock.calls[0][1]!
    const next: ApiProfile = { ...profile, [field]: field === 'apiProxy' ? !profile.apiProxy : 'changed-fixture' }
    p.render(next)
    expect(signal.aborted).toBe(true)
    await act(async () => finish({ text: ['old-model-discovered'], image: [], unknown: [] }))
    expect(p.container.textContent).not.toContain('已获取')
    act(() => p.container.querySelector<HTMLButtonElement>('[aria-label="选择文本模型 ID"]')!.click())
    expect(p.container.textContent).not.toContain('old-model-discovered')
    expect(p.commit).not.toHaveBeenCalled()
  })

  it('空列表、失败和重试均保留旧值，错误状态允许重新获取', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    fetchMock.mockResolvedValueOnce({ text: [], image: [], unknown: [] }).mockRejectedValueOnce(new Error('模型查询被拒绝')).mockResolvedValueOnce({ text: ['retry-model'], image: [], unknown: [] })
    const p = renderFields()
    await act(async () => p.container.querySelector('button')!.click())
    expect(p.container.textContent).toContain('没有对应候选')
    await act(async () => p.container.querySelector('button')!.click())
    expect(p.container.textContent).toContain('模型查询被拒绝')
    expect(p.container.querySelector<HTMLInputElement>('input[type="text"]')!.value).toBe('saved-model')
    await act(async () => p.container.querySelector('button')!.click())
    expect(p.container.textContent).toContain('已获取 1 个文本模型')
    expect(p.commit).not.toHaveBeenCalled()
  })

  it('卸载取消请求，缺少 Key 或锁定时不允许查询', () => {
    fetchMock.mockImplementation(() => new Promise(() => {}))
    const p = renderFields()
    p.render({ ...profile, apiKey: '' })
    const button = p.container.querySelector('button')!
    expect(button.disabled).toBe(true)
    expect(button.textContent).toBe('获取模型')
    const status = p.container.querySelector('[role="status"]')!
    expect(button.getAttribute('aria-describedby')).toBe(status.id)
    expect(status.textContent).toContain('请先填写上方个人 API Key')
    act(() => button.click())
    expect(fetchMock).not.toHaveBeenCalled()
    p.render(profile, true)
    expect(p.container.querySelector('button')!.disabled).toBe(true)
    expect(status.textContent).toContain('当前配置已锁定')
    p.render()
    expect(button.disabled).toBe(false)
    act(() => p.container.querySelector('button')!.click())
    expect(button.textContent).toBe('正在获取模型…')
    expect(button.disabled).toBe(true)
    act(() => button.click())
    expect(fetchMock).toHaveBeenCalledOnce()
    const signal = fetchMock.mock.calls[0][1]!
    act(() => root!.unmount())
    root = null
    expect(signal.aborted).toBe(true)
  })

  it('Images 模式只显示主模型，其他供应商沿用手动填写', () => {
    const p = renderFields()
    p.render({ ...profile, apiMode: 'images' })
    expect(p.container.querySelector('[aria-label="选择图像工具模型"]')).toBeNull()
    p.render({ ...profile, provider: 'fal' })
    expect(p.container.querySelector('button')).toBeNull()
    expect(p.container.querySelector('input')).not.toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('Images 模式只列图片候选，用途未知模型只提示手动输入', async () => {
    fetchMock.mockResolvedValue({ text: ['text-discovered'], image: ['image-discovered'], unknown: ['unknown-discovered'] })
    const p = renderFields()
    p.render({ ...profile, apiMode: 'images' })
    await act(async () => p.container.querySelector('button')!.click())
    act(() => p.container.querySelector<HTMLButtonElement>('[aria-label="选择图片模型 ID"]')!.click())
    const list = p.container.querySelector('[role="listbox"]')!
    expect(list.textContent).toContain('image-discovered')
    expect(list.textContent).not.toContain('text-discovered')
    expect(list.textContent).not.toContain('unknown-discovered')
    expect(p.container.textContent).toContain('1 个模型用途未知')
  })
})
