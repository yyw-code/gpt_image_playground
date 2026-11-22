import { useEffect, useMemo, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { removeMultipleTasks, useStore } from '../store'
import type { AgentConversation } from '../types'
import { getAgentConversationTaskIds, getConversationSearchText } from '../lib/agentConversationState'
import { useTooltip } from '../hooks/useTooltip'
import { EditIcon, SidebarLeftIcon, TrashIcon } from './icons'
import ViewportTooltip from './ViewportTooltip'

function HistoryActionButton({
  tooltip,
  className,
  disabled = false,
  onClick,
  onMouseDown,
  children,
}: {
  tooltip: string
  className: string
  disabled?: boolean
  onClick?: (e: ReactMouseEvent<HTMLButtonElement>) => void
  onMouseDown?: (e: ReactMouseEvent<HTMLButtonElement>) => void
  children: ReactNode
}) {
  const tooltipState = useTooltip()

  return (
    <span className="relative inline-flex" {...tooltipState.handlers}>
      <button
        type="button"
        className={className}
        disabled={disabled}
        aria-label={tooltip}
        onClick={(e) => {
          tooltipState.dismiss()
          onClick?.(e)
        }}
        onMouseDown={(e) => {
          tooltipState.dismiss()
          onMouseDown?.(e)
        }}
      >
        {children}
      </button>
      <ViewportTooltip visible={tooltipState.visible} className="whitespace-nowrap">
        {tooltip}
      </ViewportTooltip>
    </span>
  )
}

function formatTime(value: number) {
  const date = new Date(value)
  const now = new Date()
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startOfYesterday = startOfToday - 24 * 60 * 60 * 1000
  const dayOfWeek = now.getDay() || 7
  const startOfWeek = startOfToday - (dayOfWeek - 1) * 24 * 60 * 60 * 1000
  const time = date.getTime()
  if (time >= startOfToday) return '今天'
  if (time >= startOfYesterday) return '昨天'
  if (time >= startOfWeek) return '本周'
  return '更早'
}

function formatDetailTime(value: number) {
  const date = new Date(value)
  const now = new Date()
  const sameYear = date.getFullYear() === now.getFullYear()
  const formatter = new Intl.DateTimeFormat('zh-CN', {
    ...(sameYear ? {} : { year: 'numeric' }),
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  return formatter.format(date).replace(/\//g, '-')
}

type HistoryModalProps = {
  onClose: () => void
  pinned: boolean
}

/** 管理本机 Agent 历史；常驻左栏和覆盖抽屉共用分组、搜索和删除规则。 */
export default function HistoryModal({ onClose, pinned }: HistoryModalProps) {
  const conversations = useStore((s) => s.agentConversations)
  const activeConversationId = useStore((s) => s.activeAgentConversationId)
  const setActiveConversationId = useStore((s) => s.setActiveAgentConversationId)
  const createConversation = useStore((s) => s.createAgentConversation)
  const renameConversation = useStore((s) => s.renameAgentConversation)
  const deleteConversation = useStore((s) => s.deleteAgentConversation)
  const setConfirmDialog = useStore((s) => s.setConfirmDialog)
  const confirmDialogOpen = useStore((s) => Boolean(s.confirmDialog))
  const setAppMode = useStore((s) => s.setAppMode)
  const tasks = useStore((s) => s.tasks)
  const agentGeneratingTitleIds = useStore((s) => s.agentGeneratingTitleIds)
  const editingId = useStore((s) => s.agentEditingConversationId)
  const setEditingId = useStore((s) => s.setAgentEditingConversationId)

  const [editingTitle, setEditingTitle] = useState('')
  const [searchQuery, setSearchQuery] = useState('')

  useEffect(() => {
    if (editingId) {
      const convo = conversations.find((c) => c.id === editingId)
      if (convo) setEditingTitle(convo.title)
    }
  }, [editingId, conversations])

  useEffect(() => {
    return () => {
      setEditingId(null)
    }
  }, [setEditingId])

  const sortedConversations = useMemo(
    () => [...conversations].sort((a, b) => b.updatedAt - a.updatedAt),
    [conversations],
  )

  const filteredConversations = useMemo(() => {
    const query = searchQuery.trim().toLocaleLowerCase()
    if (!query) return sortedConversations
    return sortedConversations.filter((conversation) => conversation.id === editingId || getConversationSearchText(conversation).includes(query))
  }, [searchQuery, sortedConversations, editingId])

  /** 恢复所选会话的独立草稿；常驻历史保持展开以便继续切换。 */
  const handleSelect = (id: string) => {
    if (editingId) return
    setAppMode('agent')
    setActiveConversationId(id)
    if (!pinned) onClose()
  }

  const startRename = (e: React.MouseEvent, id: string, currentTitle: string) => {
    e.stopPropagation()
    if (agentGeneratingTitleIds[id]) return
    setEditingId(id)
    setEditingTitle(currentTitle)
  }

  const confirmRename = () => {
    if (editingId && editingTitle.trim() && !agentGeneratingTitleIds[editingId]) {
      renameConversation(editingId, editingTitle.trim())
    }
    setEditingId(null)
  }

  const handleRenameKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      confirmRename()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      setEditingId(null)
    }
  }

  /** 请求确认删除指定会话，只有显式选择时才删除关联任务和图片。 */
  const handleDelete = (e: React.MouseEvent, id: string) => {
    e.stopPropagation()
    const targetConversation = conversations.find((item) => item.id === id) ?? null
    const relatedTaskIds = getAgentConversationTaskIds(targetConversation, tasks)
    const relatedTaskIdSet = new Set(relatedTaskIds)
    const generatedImageCount = new Set(
      tasks
        .filter((task) => relatedTaskIdSet.has(task.id))
        .flatMap((task) => task.outputImages || []),
    ).size

    setConfirmDialog({
      title: '删除对话',
      message: '确定要删除这个 Agent 对话吗？',
      checkbox: relatedTaskIds.length > 0
        ? {
            label: generatedImageCount > 0
              ? `同时删除对话中生成的图片（${generatedImageCount} 张）和关联任务`
              : `同时删除对话关联任务（${relatedTaskIds.length} 个）`,
            tone: 'danger',
          }
        : undefined,
      action: async (deleteGeneratedImages = false) => {
        if (deleteGeneratedImages && relatedTaskIds.length > 0) await removeMultipleTasks(relatedTaskIds)
        deleteConversation(id)
        if (!pinned && conversations.length <= 1) {
          onClose()
        }
      },
    })
  }

  useEffect(() => {
    if (pinned || confirmDialogOpen || editingId) return
    // 删除确认与标题编辑拥有各自的 Esc 行为，正常浏览时才关闭抽屉。
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) onClose()
    }
    document.addEventListener('keydown', handleEscape)
    return () => document.removeEventListener('keydown', handleEscape)
  }, [confirmDialogOpen, editingId, onClose, pinned])

  // Group by time
  const groups: Record<string, AgentConversation[]> = {}
  for (const c of filteredConversations) {
    const timeLabel = formatTime(c.updatedAt)
    if (!groups[timeLabel]) groups[timeLabel] = []
    groups[timeLabel].push(c)
  }

  return (
    <div className="flex h-full min-h-0 flex-col text-gray-900 dark:text-gray-200">
      <div className="shrink-0 px-4 pt-4">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-sm font-semibold">历史对话</h2>
          <HistoryActionButton tooltip="收起历史对话" onClick={onClose} className="rounded-lg p-1.5 text-gray-500 hover:bg-gray-100 dark:hover:bg-white/10">
            <SidebarLeftIcon className="h-4 w-4" />
          </HistoryActionButton>
        </div>
        <button type="button" onClick={() => {
          setSearchQuery('')
          createConversation()
          if (!pinned) onClose()
        }} className="flex w-full items-center gap-2 rounded-lg border border-gray-200 px-3 py-2 text-sm font-medium hover:bg-gray-100 dark:border-white/10 dark:hover:bg-white/10">
          <EditIcon className="h-4 w-4" />新对话
        </button>
      </div>
      <div className="flex items-center justify-between p-3 border-b border-gray-200 dark:border-white/10 shrink-0">
        <input 
          type="text" 
          placeholder="搜索聊天..." 
          aria-label="搜索聊天"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          className="flex-1 bg-transparent border-none outline-none text-sm px-2 text-gray-900 dark:text-white placeholder-gray-400"
        />
      </div>
      <div className="flex-1 overflow-y-auto p-2 space-y-1 overscroll-contain">
        {filteredConversations.length === 0 && (
          <div className="px-3 py-8 text-center text-sm text-gray-500">没有找到匹配的聊天</div>
        )}

        {Object.entries(groups).map(([label, items]) => (
          <div key={label}>
            <div className="mt-4 mb-1 px-3 text-xs font-medium text-gray-500">{label}</div>
            {items.map(c => (
              <div 
                key={c.id} 
                className={`group flex h-14 items-center justify-between gap-2 rounded-lg px-3 hover:bg-gray-100 dark:hover:bg-white/5 transition-colors cursor-pointer ${c.id === activeConversationId ? 'bg-gray-100 dark:bg-white/[0.07]' : ''}`}
                onClick={() => handleSelect(c.id)}
              >
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <svg className="w-4 h-4 shrink-0 opacity-80" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
                  </svg>
                  {editingId === c.id ? (
                    <input
                      type="text"
                      className="h-7 flex-1 bg-white dark:bg-black/20 border border-blue-400/50 dark:border-white/20 rounded px-1.5 py-0 text-sm leading-7 outline-none text-gray-900 dark:text-white focus:border-blue-500 dark:focus:border-white/40 shadow-sm min-w-0"
                      value={editingTitle}
                      onChange={(e) => setEditingTitle(e.target.value)}
                      onKeyDown={handleRenameKeyDown}
                      onClick={(e) => e.stopPropagation()}
                      autoFocus
                      onBlur={confirmRename}
                    />
                  ) : (
                    <button type="button" aria-current={c.id === activeConversationId ? 'true' : undefined} aria-label={c.title} className="min-w-0 flex-1 text-left">
                      <div className={`text-sm truncate ${c.id === activeConversationId ? 'text-gray-900 dark:text-white font-medium' : 'text-gray-600 dark:text-gray-300'}`}>
                        {c.title}
                      </div>
                      <div className="hidden sm:block mt-0.5 text-[11px] leading-none text-gray-500">
                        {formatDetailTime(c.updatedAt)}
                      </div>
                    </button>
                  )}
                </div>
                <div className={`flex shrink-0 items-center justify-end gap-1 overflow-hidden transition-all duration-150 ${editingId === c.id ? 'w-7 opacity-100' : 'w-0 opacity-0 group-hover:w-16 group-hover:opacity-100 group-focus-within:w-16 group-focus-within:opacity-100'}`}>
                  {editingId === c.id ? (
                    <HistoryActionButton
                      tooltip="确认"
                      onClick={(e) => e.stopPropagation()}
                      onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); confirmRename() }}
                      className="p-1.5 hover:bg-gray-200 dark:hover:bg-white/10 rounded-md text-green-500 dark:text-green-400 hover:text-green-600 dark:hover:text-green-300 transition-colors"
                    >
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                      </svg>
                    </HistoryActionButton>
                  ) : (
                    <>
                      <HistoryActionButton
                        tooltip="重命名"
                        onClick={(e) => startRename(e, c.id, c.title)}
                        className="p-1.5 hover:bg-gray-200 dark:hover:bg-white/10 rounded-md text-gray-400 hover:text-gray-700 dark:hover:text-white disabled:text-gray-300 disabled:hover:text-gray-300 dark:disabled:text-gray-600 dark:disabled:hover:text-gray-600 disabled:hover:bg-transparent disabled:cursor-not-allowed transition-colors"
                        disabled={Boolean(agentGeneratingTitleIds[c.id])}
                      >
                        <EditIcon className="w-3.5 h-3.5" />
                      </HistoryActionButton>
                      <HistoryActionButton
                        tooltip="删除"
                        onClick={(e) => handleDelete(e, c.id)}
                        className="p-1.5 hover:bg-gray-200 dark:hover:bg-white/10 rounded-md text-gray-400 hover:text-red-500 dark:hover:text-red-400 transition-colors"
                      >
                        <TrashIcon className="w-3.5 h-3.5" />
                      </HistoryActionButton>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  )
}
