import { useEffect } from 'react'
import { pickNext } from './spatial.ts'
import type { Dir, Rect } from './spatial.ts'

const FOCUSABLE_SELECTOR = 'a[href], button:not([disabled]), input, select, [data-focusable]'

const DIR_KEYS: Record<string, Dir> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' }

function rectOf(el: Element): Rect {
  const r = el.getBoundingClientRect()
  return { x: r.left, y: r.top, w: r.width, h: r.height }
}

function isVisible(el: HTMLElement): boolean {
  const r = el.getBoundingClientRect()
  if (r.width === 0 && r.height === 0) return false
  const style = window.getComputedStyle(el)
  return style.visibility !== 'hidden' && style.display !== 'none'
}

function focusableElements(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(isVisible)
}

const TEXTUAL_TYPES = new Set(['text', 'search', 'email', 'url', 'tel', 'password', 'number', ''])

function isTextualField(el: HTMLElement): boolean {
  if (el.tagName === 'TEXTAREA') return true
  if (el.tagName !== 'INPUT') return false
  return TEXTUAL_TYPES.has((el as HTMLInputElement).type)
}

function caretBlocksNav(el: HTMLElement, dir: Dir): boolean {
  if (dir !== 'left' && dir !== 'right') return false // single-line fields have no vertical caret
  const input = el as HTMLInputElement | HTMLTextAreaElement
  const pos = input.selectionStart ?? 0
  const len = input.value.length
  return dir === 'left' ? pos > 0 : pos < len
}

/**
 * Global arrow-key (remote D-pad) navigation between focusable elements. Mount once near the
 * app root. Leaves normal caret movement inside text inputs alone — it only takes over
 * left/right when the caret is already at that edge of the field — and never touches mouse
 * interaction, since it only reacts to keydown.
 */
export function useSpatialNav(): void {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const dir = DIR_KEYS[e.key]
      if (!dir) return
      const active = document.activeElement as HTMLElement | null

      if (active && isTextualField(active) && (dir === 'left' || dir === 'right') && caretBlocksNav(active, dir)) {
        return // let the caret move within the field
      }

      const items = focusableElements()
      if (items.length === 0) return

      if (!active || active === document.body || !items.includes(active)) {
        const auto = document.querySelector<HTMLElement>('[data-autofocus]') ?? items[0]
        auto?.focus()
        e.preventDefault()
        return
      }

      const fromRect = rectOf(active)
      const rects = items.map(rectOf)
      const idx = pickNext(fromRect, rects, dir)
      if (idx === -1) return
      e.preventDefault()
      items[idx].focus()
      items[idx].scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])
}
