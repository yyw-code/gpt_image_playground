// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { DEFAULT_PARAMS, type TaskRecord } from '../types'
import { useStore } from '../store'
import AgentWorkspace from './AgentWorkspace'

vi.mock('./MarkdownRenderer', () => ({ default: ({ content }: { content: string }) => <span>{content}</span> }))
vi.mock('./TaskCard', () => ({ default: ({ task }: { task: TaskRecord }) => <button>{task.prompt}</button> }))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const initial = useStore.getState()
let root: ReturnType<typeof createRoot>

afterEach(() => {
  act(() => root.unmount())
  useStore.setState(initial)
  document.body.replaceChildren()
})

it.each(['请求失败：连接已断开', '模型已返回的正文'])('同一轮同时显示错误和已保存图片，兼容历史错误文本（%s）', async (content) => {
  useStore.setState({
    appMode: 'agent', agentConversationsLoaded: true, activeAgentConversationId: 'c',
    tasks: [{
      id: 'saved', prompt: '已保存的图片卡片', inputImageIds: [], outputImages: ['img'],
      status: 'done', params: DEFAULT_PARAMS, error: null, createdAt: 1, finishedAt: 2, elapsed: 1,
    }],
    agentConversations: [{
      id: 'c', title: '测试', createdAt: 1, updatedAt: 2, activeRoundId: 'r',
      rounds: [{
        id: 'r', index: 1, userMessageId: 'u', assistantMessageId: 'a', prompt: '画图', inputImageIds: [],
        outputTaskIds: ['saved'], status: 'error', error: '连接已断开', createdAt: 1, finishedAt: 2,
      }],
      messages: [
        { id: 'u', role: 'user', roundId: 'r', content: '画图', createdAt: 1 },
        { id: 'a', role: 'assistant', roundId: 'r', content, createdAt: 2 },
      ],
    }],
  })
  const mount = document.createElement('div')
  document.body.append(mount)
  root = createRoot(mount)
  await act(async () => root.render(<AgentWorkspace />))
  expect(mount.querySelector('[title="点击复制完整报错"]')?.textContent).toContain('连接已断开')
  expect(mount.textContent?.match(/连接已断开/g)).toHaveLength(1)
  expect(mount.textContent).toContain('已保存的图片卡片')
  if (content === '模型已返回的正文') expect(mount.textContent).toContain(content)
})
