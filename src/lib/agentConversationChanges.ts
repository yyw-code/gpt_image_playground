import type { AgentConversation, AgentConversationChange } from '../types'
import { deleteAgentRoundFromConversation, mergeImportedAgentConversations } from './agentConversationState'

/** 按会话 ID 分组，保留同一事务中对同一会话的编辑顺序。 */
export function groupAgentConversationChanges(changes: AgentConversationChange[]) {
  const byId = new Map<string, AgentConversationChange[]>()
  for (const change of changes) {
    const id = change.next?.id ?? change.previous?.id
    if (!id) continue
    const entries = byId.get(id)
    if (entries) entries.push(change)
    else byId.set(id, [change])
  }
  return byId
}

/** 持久化对象可能来自独立快照；比较字段内容以免仅因反序列化就覆盖另一页的更新。 */
function sameValue(a: unknown, b: unknown): boolean {
  return a === b || (typeof a === 'object' && typeof b === 'object' && JSON.stringify(a) === JSON.stringify(b))
}

/** 仅应用本页实际改动的字段；两页都改了同一字段时优先较新的快照。 */
function mergeFields<T extends object>(stored: T, previous: T, next: T, preferNext: boolean, skip: string[] = []): T {
  const result = { ...stored }
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)] as (keyof T & string)[])
  for (const key of keys) {
    if (skip.includes(key) || sameValue(previous[key], next[key])) continue
    if (!sameValue(stored[key], previous[key])) {
      if (key === 'outputTaskIds') {
        const before = previous[key] as string[] | undefined
        const after = next[key] as string[] | undefined
        const current = stored[key] as string[] | undefined
        const retained = (current ?? []).filter((id) => !before?.includes(id) || after?.includes(id))
        const added = (after ?? []).filter((id) => !before?.includes(id))
        result[key] = [...new Set([...retained, ...added])] as T[typeof key]
        continue
      }
      if (!preferNext) continue
    }
    if (key in next) result[key] = next[key]
    else delete result[key]
  }
  return result
}

/** 按 ID 应用本页的增删改，另一页新增的项目保留，已从库中删除的项目不再写回。 */
function mergeEntries<T extends { id: string }>(stored: T[], previous: T[], next: T[], preferNext: boolean): T[] {
  const before = new Map(previous.map((item) => [item.id, item]))
  const after = new Map(next.map((item) => [item.id, item]))
  const result = new Map(stored.map((item) => [item.id, item]))
  for (const id of before.keys()) if (!after.has(id)) result.delete(id)
  for (const item of next) {
    const old = before.get(item.id)
    const current = result.get(item.id)
    if (!old && !current) result.set(item.id, item)
    if (old && current && old !== item) result.set(item.id, mergeFields(current, old, item, preferNext))
  }
  return [...result.values()]
}

/** 在存储事务内将本页修改合到最新会话上；返回 undefined 表示删除或保持已删除状态。 */
export function mergeAgentConversationChange(stored: AgentConversation | undefined, { previous, next }: AgentConversationChange): AgentConversation | undefined {
  if (!next) return undefined
  if (!previous) return stored ? mergeImportedAgentConversations([stored], [next])[0] : next
  if (!stored) return undefined
  // 一页删除父轮次时，把另一页后来写的子分支接回祖先，同时修正消息里的轮次图片引用。
  const storedIds = new Set(stored.rounds.map((round) => round.id))
  const nextIds = new Set(next.rounds.map((round) => round.id))
  for (const { id } of previous.rounds) {
    if (!storedIds.has(id) && nextIds.has(id) && next.rounds.some((round) => round.parentRoundId === id)) {
      next = deleteAgentRoundFromConversation(next, id, next.updatedAt)
    }
    if (!nextIds.has(id) && storedIds.has(id) && stored.rounds.some((round) => round.parentRoundId === id)) {
      stored = deleteAgentRoundFromConversation(stored, id, stored.updatedAt)
    }
  }
  const preferNext = next.updatedAt >= stored.updatedAt
  const result = mergeFields(stored, previous, next, preferNext, ['rounds', 'messages', 'updatedAt'])
  result.updatedAt = Math.max(stored.updatedAt, next.updatedAt)
  result.rounds = mergeEntries(stored.rounds, previous.rounds, next.rounds, preferNext)
  const roundIds = new Set(result.rounds.map((round) => round.id))
  result.messages = mergeEntries(stored.messages, previous.messages, next.messages, preferNext)
    .filter((message) => roundIds.has(message.roundId))
  if (result.activeRoundId && !roundIds.has(result.activeRoundId)) {
    result.activeRoundId = result.rounds[result.rounds.length - 1]?.id ?? null
  }
  return result
}
