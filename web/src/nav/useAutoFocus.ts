import { useEffect, useRef } from 'react'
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

/** Pure: whether to move focus to the page's `[data-autofocus]` target that became usable after
 *  the first pass (e.g. Movie's Play, disabled until a release is picked). Only while focus is
 *  still on the fallback element autofocus itself chose — never after the user moved it. */
export function shouldUpgradeFocus(active: Element | null, fallback: Element | null, target: Element | null): boolean {
  return !!target && !!fallback && active === fallback && target !== fallback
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
  // The element autofocus fell back to because `[data-autofocus]` wasn't usable yet; cleared as
  // soon as focus moves anywhere else (user arrow/click), so a later upgrade never steals focus.
  const fallback = useRef<Element | null>(null)
  useEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      if (e.target !== fallback.current) fallback.current = null
    }
    document.addEventListener('focusin', onFocusIn)
    return () => document.removeEventListener('focusin', onFocusIn)
  }, [])
  useEffect(() => {
    const root = document.querySelector('main') ?? document
    const preferred = root.querySelector<HTMLElement>('[data-autofocus]:not(:disabled)')
    if (shouldUpgradeFocus(document.activeElement, fallback.current, preferred)) {
      fallback.current = null
      preferred!.focus()
      return
    }
    if (!shouldAutoFocus(document.activeElement, document.body)) return
    if (restoreFocus(location.pathname)) return
    const target = preferred ?? root.querySelector<HTMLElement>(FOCUSABLE_SELECTOR)
    // Set before focus(): focusin fires synchronously and must not clear it.
    fallback.current = preferred ? null : target
    target?.focus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
}
