import type { ApiProvider, TaskParams, TaskRecord } from '../types'
import { getTaskOutputSlots } from './taskOutputRetry'

type TaskLifecyclePatch = Pick<TaskRecord, 'status' | 'error' | 'finishedAt' | 'elapsed'>
type ActualParams = Partial<TaskParams>
type ImageSize = { width?: number; height?: number }

export function createTaskDonePatch(task: Pick<TaskRecord, 'createdAt' | 'startedAt'>, now: number): TaskLifecyclePatch {
  return {
    status: 'done',
    error: null,
    finishedAt: now,
    elapsed: now - (task.startedAt ?? task.createdAt),
  }
}

export function createTaskErrorPatch(task: Pick<TaskRecord, 'createdAt' | 'startedAt'>, error: string, now: number): TaskLifecyclePatch {
  return {
    status: 'error',
    error,
    finishedAt: now,
    elapsed: now - (task.startedAt ?? task.createdAt),
  }
}

/** 刷新后保留其他存活页面的排队和生成任务；将其余未完成同步请求标为中断，留存已保存图片。 */
export function markInterruptedOpenAIRunningTasks(tasks: TaskRecord[], now: number, liveTaskIds: ReadonlySet<string> = new Set()) {
  const interruptedTasks: TaskRecord[] = []
  const updatedTasks = tasks.map((task) => {
    const isOpenAITask = (task.apiProvider ?? 'openai') !== 'fal'
    if (task.status !== 'running' || liveTaskIds.has(task.id) || !isOpenAITask || task.customTaskId) return task
    const slots = getTaskOutputSlots(task)

    const updated: TaskRecord = {
      ...task,
      ...createTaskErrorPatch(task, '请求中断', now),
      // saving 与图片引用在同一次任务写入中提交；刷新读到引用即可确认该槽已保存。
      imageRequests: task.imageRequests?.map((item, index) => item.state === 'saving' && slots[index]?.imageId
        ? { ...item, state: 'saved' }
        : item.state === 'running' || item.state === 'saving' ? { ...item, state: 'unknown' } : item),
      generationProgress: undefined,
      falRecoverable: false,
      elapsed: Math.max(0, now - (task.startedAt ?? task.createdAt)),
    }
    interruptedTasks.push(updated)
    return updated
  })

  return { tasks: updatedTasks, interruptedTasks }
}

export function hasActualParams(params: ActualParams | undefined): params is ActualParams {
  return Boolean(params && Object.keys(params).length > 0)
}

export function firstActualParams(paramsList: Array<ActualParams | undefined> | undefined): ActualParams | undefined {
  return paramsList?.find(hasActualParams)
}

export function mapActualParamsByImage(outputIds: string[], paramsList: Array<ActualParams | undefined> | undefined) {
  const mapped = paramsList?.reduce<Record<string, ActualParams>>((acc, params, index) => {
    const imgId = outputIds[index]
    if (imgId && hasActualParams(params)) acc[imgId] = params
    return acc
  }, {})
  return mapped && Object.keys(mapped).length > 0 ? mapped : undefined
}

/** 将原图解码宽高与其他接口回显合并；未能解码时移除不可核实的接口尺寸。 */
export function addImageSizeParam(params: ActualParams | undefined, size: ImageSize | undefined): ActualParams | undefined {
  if (size?.width && size.height) return { ...params, size: `${size.width}x${size.height}` }
  if (!params?.size) return params
  const remaining = { ...params }
  delete remaining.size
  return hasActualParams(remaining) ? remaining : undefined
}

/** 记录 Agent 单图的实测尺寸和一张输出，质量等字段保留接口回显。 */
export function deriveAgentImageActualParams(params: ActualParams | undefined, size: ImageSize | undefined): ActualParams {
  return {
    ...addImageSizeParam(params, size),
    n: 1,
  }
}

/** 汇总已保存图像数量和接口参数；任务级尺寸仅取经过原图核对的逐图结果。 */
export function deriveGalleryActualParams(
  provider: ApiProvider,
  isAsyncCustomTask: boolean,
  resultParams: ActualParams | undefined,
  paramsList: Array<ActualParams | undefined> | undefined,
  outputCount: number,
): ActualParams | undefined {
  if (provider === 'fal' || isAsyncCustomTask) return firstActualParams(paramsList)
  const firstParams = firstActualParams(paramsList)
  return {
    ...resultParams,
    size: firstParams?.size,
    n: outputCount,
  }
}

export function mapRevisedPromptsByImage(outputIds: string[], revisedPrompts: Array<string | undefined> | undefined) {
  const mapped = revisedPrompts?.reduce<Record<string, string>>((acc, prompt, index) => {
    const imgId = outputIds[index]
    if (imgId && prompt?.trim()) acc[imgId] = prompt
    return acc
  }, {})
  return mapped && Object.keys(mapped).length > 0 ? mapped : undefined
}
