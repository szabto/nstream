import { useEffect } from 'react'
import { pickNext } from './spatial.ts'
import type { Dir, Rect } from './spatial.ts'

export const FOCUSABLE_SELECTOR = 'a[href], button:not([disabled]), input, select, [data-focusable]'

const DIR_KEYS: Record<string, Dir> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' }

/**
 * Maps a keydown event to a direction, or null if:
 * - it's not an arrow key;
 * - it was already consumed by another handler (e.g. Player.tsx calling preventDefault() to
 *   seek, or to open the controls, while nothing inside the controls bar has focus — see
 *   player/keys.ts);
 * - it's Left/Right while a `<input type="range">` (seek/volume slider) has focus — the
 *   browser's native "step the slider value" behaviour owns those, so spatial nav backs off
 *   (Up/Down still navigate away from the slider as normal).
 * Pulled out as a pure function so this "whose key is this" rule is unit-testable without a DOM
 * harness, which the rest of this DOM-traversal-heavy hook would need.
 */
export function dirForEvent(e: Pick<KeyboardEvent, 'key' | 'defaultPrevented'> & { targetIsRange?: boolean }): Dir | null {
  if (e.defaultPrevented) return null
  const dir = DIR_KEYS[e.key] ?? null
  if (!dir) return null
  if (e.targetIsRange && (dir === 'left' || dir === 'right')) return null
  return dir
}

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
 * How a remote move scrolls the newly focused element into view: smoothly (not a jump), and when
 * moving between rows the focused row is kept in the middle of the screen, like a TV UI does.
 */
export function scrollOptionsFor(dir: Dir, reduceMotion: boolean): ScrollIntoViewOptions {
  return { behavior: reduceMotion ? 'auto' : 'smooth', block: dir === 'up' || dir === 'down' ? 'center' : 'nearest', inline: 'nearest' }
}

/**
 * Global arrow-key (remote D-pad) navigation between focusable elements. Mount once near the
 * app root. Leaves normal caret movement inside text inputs alone — it only takes over
 * left/right when the caret is already at that edge of the field — and never touches mouse
 * interaction, since it only reacts to keydown. Also backs off entirely for any arrow key a
 * capture-phase handler earlier in the dispatch (e.g. Player.tsx seeking) already consumed via
 * preventDefault(), via `dirForEvent`.
 */
export function useSpatialNav(): void {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const active = document.activeElement as HTMLElement | null
      const targetIsRange = active?.tagName === 'INPUT' && (active as HTMLInputElement).type === 'range'
      const dir = dirForEvent({ key: e.key, defaultPrevented: e.defaultPrevented, targetIsRange })
      if (!dir) return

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
      // focus() would jump the page to the element itself; scroll it smoothly instead.
      items[idx].focus({ preventScroll: true })
      items[idx].scrollIntoView(scrollOptionsFor(dir, window.matchMedia('(prefers-reduced-motion: reduce)').matches))
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])
}
