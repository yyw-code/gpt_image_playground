import type { TaskRecord } from '../types'

/** 恢复别页任务时等待序号可能缺失，仍可按已持久化的逐图状态确认整项是否正在排队。 */
export function isTaskQueued(task: TaskRecord) {
  if (task.status !== 'running') return false
  if (task.generationProgress) return task.generationProgress.state === 'queued'
  return Boolean(task.imageRequests?.length && task.imageRequests.every((item) => item.state === 'queued'))
}

/** 显示当前图片排队位置或生成编号；观察页只显示能够从历史记录确认的进度。 */
export function getTaskGenerationLabel(task: TaskRecord) {
  const progress = task.generationProgress
  if (!progress) return isTaskQueued(task) ? '排队中' : '生成中...'
  return progress.state === 'queued'
    ? `第 ${progress.requestIndex + 1} 张排队中（等待序号 ${progress.queuePosition}）`
    : `正在生成第 ${progress.requestIndex + 1} / ${task.params.n} 张`
}
