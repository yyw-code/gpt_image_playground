// @vitest-environment jsdom
import { act, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'
import { usePreventBackgroundScroll } from './usePreventBackgroundScroll'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** 同时挂载底层锁与可滚动的顶层表单，复现大图预览上的导出弹窗。 */
function Layers() {
  const ref = useRef<HTMLDivElement>(null)
  usePreventBackgroundScroll(true)
  usePreventBackgroundScroll(true, ref)
  return <div><div ref={ref} data-testid="export" style={{ overflowY: 'auto' }}>导出表单</div><div data-testid="background">背景</div></div>
}

it('底层锁不会阻断顶层表单的滚轮和触摸，背景继续锁定并在卸载恢复', () => {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  act(() => root.render(<Layers />))
  const form = container.querySelector<HTMLElement>('[data-testid="export"]')!
  Object.defineProperties(form, { scrollHeight: { value: 600 }, clientHeight: { value: 200 } })
  const wheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 40 })
  form.dispatchEvent(wheel)
  expect(wheel.defaultPrevented).toBe(false)
  const touch = new Event('touchmove', { bubbles: true, cancelable: true })
  Object.defineProperty(touch, 'touches', { value: [{ clientX: 0, clientY: -40 }] })
  form.dispatchEvent(touch)
  expect(touch.defaultPrevented).toBe(false)
  const background = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 40 })
  container.querySelector('[data-testid="background"]')!.dispatchEvent(background)
  expect(background.defaultPrevented).toBe(true)
  expect(document.body.style.overflow).toBe('hidden')
  act(() => root.unmount())
  expect(document.body.style.overflow).toBe('')
  container.remove()
})
