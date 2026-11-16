import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { createGalleryGroup, deleteGalleryGroup, moveTasksToGalleryGroup, renameGalleryGroup, useStore } from '../store'
import { UNGROUPED_GALLERY_ID } from '../lib/galleryGroups'
import { useCloseOnEscape } from '../hooks/useCloseOnEscape'
import { usePreventBackgroundScroll } from '../hooks/usePreventBackgroundScroll'
import { CloseIcon, CollectionManageIcon, EditIcon, PlusIcon, TrashIcon } from './icons'

/** 展示画廊分组导航；收藏夹仍使用自己的范围，窄屏分组可横向滚动。 */
export function GalleryGroupBar() {
  const groups = useStore((s) => s.galleryGroups)
  const tasks = useStore((s) => s.tasks)
  const activeId = useStore((s) => s.activeGalleryGroupId)
  const setActiveId = useStore((s) => s.setActiveGalleryGroupId)
  const openDialog = useStore((s) => s.setGalleryGroupDialog)
  const inFavorites = useStore((s) => s.filterFavorite)
  if (inFavorites) return null
  const taskIds = new Set(tasks.map((task) => task.id))
  const assigned = new Set(groups.flatMap((group) => group.taskIds))
  const items = [
    { id: null, name: '全部', count: tasks.length },
    { id: UNGROUPED_GALLERY_ID, name: '未分组', count: tasks.filter((task) => !assigned.has(task.id)).length },
    ...groups.map((group) => ({ ...group, count: group.taskIds.filter((id) => taskIds.has(id)).length })),
  ]
  return (
    <div data-no-drag-select className="mb-4 flex items-center gap-2">
      <nav aria-label="画廊分组" className="flex min-w-0 flex-1 gap-1 overflow-x-auto py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {items.map((item) => <button key={item.id ?? 'all'} type="button" aria-pressed={activeId === item.id} onClick={() => setActiveId(item.id)} title={item.name} className={`flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-sm transition-colors ${activeId === item.id ? 'bg-blue-500 text-white' : 'text-gray-500 hover:bg-black/5 dark:text-gray-400 dark:hover:bg-white/10'}`}>
          <span className="max-w-32 truncate">{item.name}</span><span className="text-xs opacity-65">{item.count}</span>
        </button>)}
      </nav>
      <button type="button" aria-label="新建分组" onClick={() => openDialog({ mode: 'manage' })} className="flex shrink-0 items-center gap-1 rounded-lg p-2 text-sm text-gray-500 hover:bg-black/5 dark:text-gray-400 dark:hover:bg-white/10"><PlusIcon className="h-4 w-4" /><span className="hidden sm:inline">新建分组</span></button>
      <button type="button" aria-label="管理分组" onClick={() => openDialog({ mode: 'manage' })} className="flex shrink-0 items-center gap-1 rounded-lg p-2 text-sm text-gray-500 hover:bg-black/5 dark:text-gray-400 dark:hover:bg-white/10"><CollectionManageIcon className="h-4 w-4" /><span className="hidden sm:inline">管理分组</span></button>
    </div>
  )
}

/** 管理分组及单个/批量移动；删除仅解除整理关系，错误留在弹窗中，不关闭或假报成功。 */
export function GalleryGroupModal() {
  const dialog = useStore((s) => s.galleryGroupDialog)
  const groups = useStore((s) => s.galleryGroups)
  const tasks = useStore((s) => s.tasks)
  const setDialog = useStore((s) => s.setGalleryGroupDialog)
  const [name, setName] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [error, setError] = useState('')
  const modalRef = useRef<HTMLDivElement>(null)
  /** 关闭整理窗口，不撤销已保存的分组操作。 */
  const close = () => setDialog(null)
  useCloseOnEscape(!!dialog, close)
  usePreventBackgroundScroll(!!dialog, modalRef)
  useEffect(() => { setName(''); setEditingId(null); setDeletingId(null); setError('') }, [dialog])
  if (!dialog) return null
  const isMove = dialog.mode === 'move'
  const taskIds = new Set(tasks.map((task) => task.id))

  /** 执行本地整理操作，持久化失败时保留弹窗并展示错误。 */
  const run = (action: () => void) => {
    try { action(); setError('') } catch (err) { setError(err instanceof Error ? err.message : '分组操作失败，请重试') }
  }
  /** 将本次选择移动到指定分组；null 表示未分组。 */
  const move = (id: string | null) => run(() => {
    if (dialog.mode !== 'move') return
    moveTasksToGalleryGroup(dialog.taskIds, id)
    close()
  })

  return createPortal(
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm" onClick={close}>
      <div ref={modalRef} role="dialog" aria-modal="true" aria-labelledby="gallery-group-title" onClick={(event) => event.stopPropagation()} className="max-h-[85dvh] w-full max-w-md overflow-y-auto rounded-2xl border border-gray-200 bg-white p-5 shadow-xl dark:border-white/10 dark:bg-gray-900">
        <div className="mb-3 flex items-center justify-between"><h2 id="gallery-group-title" className="text-lg font-semibold text-gray-800 dark:text-gray-100">{isMove ? '移动到分组' : '管理分组'}</h2><button type="button" aria-label="关闭分组窗口" onClick={close} className="rounded-lg p-2 text-gray-400 hover:bg-black/5 dark:hover:bg-white/10"><CloseIcon className="h-5 w-5" /></button></div>
        <p className="mb-4 text-sm text-gray-500">{dialog.mode === 'move' ? `已选择 ${dialog.taskIds.filter((id) => taskIds.has(id)).length} 个任务，同一任务内的图片一起移动。` : '分组用于整理任务，与收藏夹独立。删除分组后，任务回到未分组，图片仍保留。'}</p>
        {error && <p role="alert" className="mb-3 text-sm text-red-500">{error}</p>}
        <form className="mb-4 flex gap-2" onSubmit={(event) => {
          event.preventDefault()
          run(() => {
            if (editingId) renameGalleryGroup(editingId, name)
            else {
              const id = createGalleryGroup(name)
              if (dialog.mode === 'move') { moveTasksToGalleryGroup(dialog.taskIds, id); close() }
            }
            setName(''); setEditingId(null)
          })
        }}>
          <input autoFocus aria-label="分组名称" value={name} onChange={(event) => setName(event.target.value)} maxLength={60} placeholder={editingId ? '修改分组名称' : '新分组名称'} className="min-w-0 flex-1 rounded-xl border border-gray-200 bg-transparent px-3 py-2 text-sm text-gray-800 outline-none focus:border-blue-500 dark:border-white/10 dark:text-gray-100" />
          <button type="submit" className="shrink-0 rounded-xl bg-blue-500 px-3 py-2 text-sm text-white">{editingId ? '保存' : isMove ? '新建并移入' : '新建'}</button>
          {editingId && <button type="button" onClick={() => { setEditingId(null); setName('') }} className="text-sm text-gray-500">取消</button>}
        </form>
        {isMove && <button type="button" onClick={() => move(null)} className="mb-2 w-full rounded-xl bg-black/5 px-3 py-3 text-left text-sm text-gray-600 dark:bg-white/5 dark:text-gray-300">未分组<span className="ml-2 text-xs text-gray-400">移出当前分组</span></button>}
        <div className="space-y-2">
          {groups.map((group) => <div key={group.id} className="rounded-xl border border-gray-200 p-2 dark:border-white/10">
            <div className="flex items-center gap-2">
              <button type="button" disabled={!isMove} onClick={() => move(group.id)} title={group.name} className={`min-w-0 flex-1 truncate p-1 text-left text-sm text-gray-700 dark:text-gray-200 ${isMove ? 'hover:text-blue-500' : ''}`}>{group.name}<span className="ml-2 text-xs text-gray-400">{group.taskIds.filter((id) => taskIds.has(id)).length} 项</span></button>
              {!isMove && <><button type="button" aria-label={`重命名分组 ${group.name}`} onClick={() => { setEditingId(group.id); setName(group.name); setDeletingId(null) }} className="rounded-lg p-2 text-gray-400 hover:text-blue-500"><EditIcon className="h-4 w-4" /></button><button type="button" aria-label={`删除分组 ${group.name}`} onClick={() => setDeletingId(group.id)} className="rounded-lg p-2 text-gray-400 hover:text-red-500"><TrashIcon className="h-4 w-4" /></button></>}
            </div>
            {deletingId === group.id && <div className="border-t border-gray-200 pt-2 text-sm dark:border-white/10"><p className="mb-2 text-gray-500">删除「{group.name}」？其中任务和图片会保留。</p><div className="flex justify-end gap-3"><button type="button" onClick={() => setDeletingId(null)} className="text-gray-500">取消</button><button type="button" onClick={() => run(() => { deleteGalleryGroup(group.id); setDeletingId(null); if (editingId === group.id) { setEditingId(null); setName('') } })} className="text-red-500">确认删除分组</button></div></div>}
          </div>)}
          {!groups.length && <p className="py-4 text-center text-sm text-gray-400">还没有分组，可以先新建一个。</p>}
        </div>
      </div>
    </div>, document.body,
  )
}
