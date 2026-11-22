import { describe, expect, it } from 'vitest'
import type { AgentConversation, AgentRound } from '../types'
import { mergeAgentConversationChange } from './agentConversationChanges'

/** 构造同一会话中不同标签页读取的持久化快照。 */
function snapshot(...ids: string[]): AgentConversation {
  const rounds: AgentRound[] = ids.map((id, index) => ({
    id, index: index + 1, userMessageId: id + '-u', prompt: id, inputImageIds: [],
    outputTaskIds: [], status: 'done', error: null, createdAt: index + 1, finishedAt: index + 1,
  }))
  return {
    id: 'chat', title: '初始', createdAt: 1, updatedAt: ids.length, activeRoundId: ids[ids.length - 1],
    rounds, messages: rounds.map((r) => ({ id: r.userMessageId, roundId: r.id, role: 'user', content: r.prompt, createdAt: r.createdAt })),
  }
}

describe('跨标签会话增量写入', () => {
  it('旧页面改名时保留另一页的新轮次、消息和当前活动分支', () => {
    const previous = snapshot('a')
    const stored = snapshot('a', 'b')
    const result = mergeAgentConversationChange(stored, { previous, next: { ...previous, title: '新名称', updatedAt: 3 } })
    expect(result).toEqual({ ...stored, title: '新名称', updatedAt: 3 })
  })

  it('同一轮次独立更新合并，保留已保存的图片与另一页消息', () => {
    const previous = snapshot('a')
    const stored = snapshot('a', 'b')
    stored.rounds[0].outputTaskIds = ['other']
    const next = { ...previous, rounds: [{ ...previous.rounds[0], outputTaskIds: ['mine'], responseId: 'response-a' }] }
    const result = mergeAgentConversationChange(stored, { previous, next })
    expect(result?.rounds[0]).toMatchObject({ responseId: 'response-a', outputTaskIds: ['other', 'mine'] })
    expect(result?.messages).toEqual(stored.messages)
  })

  it.each(['先删除', '先续写'])('%s父轮次时保留另一页新写的子轮次、分支路径和消息图片引用', (order) => {
    const previous = snapshot('root', 'parent')
    previous.rounds[1].parentRoundId = 'root'
    const extended = snapshot('root', 'parent', 'child')
    extended.rounds[1].parentRoundId = 'root'
    extended.rounds[2].parentRoundId = 'parent'
    extended.messages[2].content = '@第1轮图1 @第2轮图1 @第3轮图1'
    const removed = snapshot('root')
    const stored = order === '先删除' ? removed : extended
    const next = order === '先删除' ? extended : removed
    const result = mergeAgentConversationChange(stored, { previous, next })
    expect(result?.rounds.map(({ id, parentRoundId, index }) => [id, parentRoundId, index])).toEqual([
      ['root', undefined, 1], ['child', 'root', 2],
    ])
    expect(result?.messages.find((item) => item.roundId === 'child')?.content).toBe('@第1轮图1 @已删除轮次图1 @第2轮图1')
  })

  it('已删除的会话、轮次和消息不被旧页面的保存复活', () => {
    const previous = snapshot('a', 'b')
    const next = { ...previous, messages: previous.messages.map((item) => ({ ...item, content: '异步回复' })) }
    expect(mergeAgentConversationChange(undefined, { previous, next })).toBeUndefined()
    const result = mergeAgentConversationChange(snapshot('a'), { previous, next })
    expect(result?.rounds.map((item) => item.id)).toEqual(['a'])
    expect(result?.messages.map((item) => item.id)).toEqual(['a-u'])
  })

  it('明确删除只作用于本地移除的轮次；首次合并的备份保留两边独有的轮次', () => {
    const previous = snapshot('a', 'b')
    const stored = snapshot('a', 'b', 'c')
    const result = mergeAgentConversationChange(stored, { previous, next: snapshot('a') })
    expect(result?.rounds.map((item) => item.id)).toEqual(['a', 'c'])
    expect(mergeAgentConversationChange(stored, { previous })).toBeUndefined()
    expect(mergeAgentConversationChange(stored, { next: snapshot('a', 'd') })?.rounds.map((item) => item.id).sort()).toEqual(['a', 'b', 'c', 'd'])
  })
})
