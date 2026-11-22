// @vitest-environment jsdom
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useStore } from '../store'
import Header from './Header'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const initial = useStore.getState()
let root: ReturnType<typeof createRoot>
let mount: HTMLDivElement

/** 用真实会话列表和应用层开合状态挂载顶栏，兼测弹窗与桌面常驻面板。 */
function HistoryNavigation({ desktop }: { desktop: boolean }) {
  const [open, setOpen] = useState(true)
  return <Header desktopHistory={desktop ? { open, setOpen } : undefined} />
}

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  const now = Date.now()
  useStore.setState({
    appMode: 'agent', activeAgentConversationId: 'old',
    agentConversations: [
      { id: 'old', title: '较早对话', createdAt: 1, updatedAt: 1, messages: [], rounds: [] },
      { id: 'recent', title: '新近对话', createdAt: now, updatedAt: now, rounds: [],
        messages: [{ id: 'message', role: 'user', roundId: 'round', content: '树林中的建筑', createdAt: now }] },
    ],
  })
  mount = document.createElement('div')
  document.body.append(mount)
  root = createRoot(mount)
})

afterEach(() => {
  act(() => root.unmount())
  useStore.setState(initial)
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

/** 使用原生输入事件模拟用户输入，触发 React 的受控搜索或重命名。 */
function enterText(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

it('桌面常驻历史支持搜索正文、切换与新建，并可收起后重新展开', () => {
  act(() => root.render(<HistoryNavigation desktop />))
  const side = mount.querySelector('aside')!
  expect(side.textContent).toContain('今天')
  expect(side.textContent).toContain('更早')
  const search = side.querySelector<HTMLInputElement>('[aria-label="搜索聊天"]')!
  enterText(search, '树林')
  expect(side.textContent).not.toContain('较早对话')
  act(() => side.querySelector<HTMLButtonElement>('[aria-label="新近对话"]')!.click())
  expect(useStore.getState().activeAgentConversationId).toBe('recent')
  expect(side.querySelector('[aria-label="新近对话"]')?.getAttribute('aria-current')).toBe('true')
  act(() => document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
  expect(mount.querySelector('aside')).toBe(side)
  enterText(search, '完全没有匹配')
  expect(side.textContent).toContain('没有找到匹配的聊天')
  act(() => [...side.querySelectorAll('button')].find((button) => button.textContent === '新对话')!.click())
  expect(search.value).toBe('')
  expect(useStore.getState().agentConversations).toHaveLength(3)
  act(() => side.querySelector<HTMLButtonElement>('[aria-label="收起历史对话"]')!.click())
  expect(mount.querySelector('aside')).toBeNull()
  act(() => mount.querySelector<HTMLButtonElement>('[title="展开历史对话"]')!.click())
  expect(mount.querySelector('aside')).not.toBeNull()
})

it('桌面侧栏删除最后一个会话时仍显示新对话入口', async () => {
  useStore.setState({ agentConversations: useStore.getState().agentConversations.slice(0, 1) })
  act(() => root.render(<HistoryNavigation desktop />))
  const side = mount.querySelector('aside')!
  act(() => side.querySelector<HTMLButtonElement>('[aria-label="删除"]')!.click())
  expect(useStore.getState().confirmDialog?.title).toBe('删除对话')
  await act(async () => { await useStore.getState().confirmDialog!.action!() })
  expect(side.textContent).toContain('新对话')
  expect(side.querySelector('[aria-label="较早对话"]')).toBeNull()
  expect(mount.contains(side)).toBe(true)
})

it('中等宽度从左侧打开历史抽屉，选择会话后关闭', () => {
  act(() => root.render(<HistoryNavigation desktop={false} />))
  expect(mount.querySelector('aside')).toBeNull()
  act(() => mount.querySelector<HTMLButtonElement>('[title="历史任务"]')!.click())
  const drawer = mount.querySelector('aside[aria-label="历史对话"]')!
  expect(drawer).not.toBeNull()
  expect(drawer.querySelector('[aria-label="搜索聊天"]')).not.toBeNull()
  act(() => mount.querySelector<HTMLButtonElement>('[aria-label="新近对话"]')!.click())
  expect(mount.querySelector('[aria-label="搜索聊天"]')).toBeNull()
  expect(useStore.getState().activeAgentConversationId).toBe('recent')
})

it('历史抽屉可通过遮罩或 Esc 关闭，常驻栏独立于遮罩', () => {
  act(() => root.render(<HistoryNavigation desktop={false} />))
  const trigger = mount.querySelector<HTMLButtonElement>('[title="历史任务"]')!
  act(() => trigger.click())
  act(() => mount.querySelector<HTMLButtonElement>('[aria-label="关闭历史抽屉"]')!.click())
  expect(mount.querySelector('aside')).toBeNull()
  act(() => trigger.click())
  act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  expect(mount.querySelector('aside')).toBeNull()
})
