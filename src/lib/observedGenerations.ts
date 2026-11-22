import type { AgentConversation, TaskRecord } from '../types'
import { isCurrentGenerationOwner } from './galleryTaskOwner'
import { isTauri } from './platform'

/** 判断生成记录是否由其他网页负责；旧数据及桌面任务仍走原有恢复流程。 */
function isObservedGeneration(status: string, ownerId?: string) {
  return status === 'running' && Boolean(ownerId) && !isCurrentGenerationOwner(ownerId)
}

/** 将按 ID 复读的快照合入初次枚举结果；已删除记录不写回，新出现的图片任务一并恢复。 */
export function replaceGenerationSnapshots<T extends { id: string }>(rows: T[], requested: ReadonlySet<string>, restored: Map<string, T>) {
  const additions = new Map(restored)
  const result = rows.flatMap((row) => {
    const latest = additions.get(row.id)
    additions.delete(row.id)
    if (latest) return [latest]
    return requested.has(row.id) ? [] : [row]
  })
  return [...additions.values(), ...result]
}

/** 只在界面正展示外页未完成记录时启用观察。 */
export function hasObservedGenerations(state: { tasks: TaskRecord[]; agentConversations: AgentConversation[] }) {
  if (isTauri) return false
  return state.tasks.some((task) => isObservedGeneration(task.status, task.galleryOwnerId))
    || state.agentConversations.some((conversation) => conversation.rounds.some((round) => isObservedGeneration(round.status, round.generationOwnerId)))
}

/** 按 ID 收集外页进行中的轮次和任务；启动复核时排除仍旧持有锁的页面。 */
export function getObservedGenerationIds(tasks: TaskRecord[], conversations: AgentConversation[], excludeOwners?: ReadonlySet<string>) {
  const matches = (status: string, ownerId?: string) => ownerId && !excludeOwners?.has(ownerId) && isObservedGeneration(status, ownerId)
  const rounds = new Map<string, Set<string>>()
  for (const conversation of conversations) {
    const active = conversation.rounds.filter((round) => matches(round.status, round.generationOwnerId))
    if (active.length) rounds.set(conversation.id, new Set(active.map((round) => round.id)))
  }
  const taskIds = new Set(tasks.filter((task) => matches(task.status, task.galleryOwnerId)).map((task) => task.id))
  return { rounds, taskIds }
}
