import { useEffect } from 'react'
import { useLocation } from 'react-router'
import { FOCUSABLE_SELECTOR } from './useSpatialNav.ts'
import { restoreFocus } from './focusMemory.ts'

/** Pure: whether it's safe to set real focus right now — only when nothing (or just the
 *  document body) currently has it, so this never steals focus from an element the user already
 *  picked (by click, Tab, or a previous arrow press). Duck-typed so it's testable without a DOM
 *  harness. */
export function shouldAutoFocus(active: Element | null, body?: Element | null): boolean {
  return active === null || active === body
}

/**
 * Sets real DOM focus once a page's data has rendered — fixing the reported bug where a page
 * (e.g. the hero Play button) *looks* focused on arrival but nothing actually has focus until an
 * arrow key is pressed. Call once per page, with `deps` covering whatever signals "the data this
 * page needs is in and the real content is rendered" (e.g. `[data]` once a fetch resolves).
 *
 * Order: first try to restore focus to whatever opened the page the user is returning *from*
 * (see focusMemory.ts); failing that, focus the page's `[data-autofocus]` marker, or the first
 * focusable element inside its <main> otherwise.
 */
export function useAutoFocus(deps: unknown[]): void {
  const location = useLocation()
  useEffect(() => {
    if (!shouldAutoFocus(document.activeElement, document.body)) return
    if (restoreFocus(location.pathname)) return
    const root = document.querySelector('main') ?? document
    const target =
      root.querySelector<HTMLElement>('[data-autofocus]:not(:disabled)') ?? root.querySelector<HTMLElement>(FOCUSABLE_SELECTOR)
    target?.focus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
}
