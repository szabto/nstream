import { it, expect, describe } from 'vitest'
import { dirForEvent, navScope, navigableFor, scrollOptionsFor, scrollPlan } from '../../web/src/nav/useSpatialNav.ts'

// useSpatialNav itself is a DOM-heavy hook (document.querySelectorAll, getBoundingClientRect,
// getComputedStyle, scrollIntoView, document.activeElement) and this project has no jsdom/DOM
// test harness (vitest runs under plain Node — see other tests/web/*.test.ts files, which all
// hand-stub only the specific globals they need rather than pull in a full DOM). So the
// "skip keys another handler already consumed" decision is pulled out into this pure function
// and tested directly; the rest of the hook's DOM-traversal behaviour is exercised manually /
// via the running app, not by an automated test.
describe('dirForEvent', () => {
  it('maps the four arrow keys to a direction', () => {
    expect(dirForEvent({ key: 'ArrowUp', defaultPrevented: false })).toBe('up')
    expect(dirForEvent({ key: 'ArrowDown', defaultPrevented: false })).toBe('down')
    expect(dirForEvent({ key: 'ArrowLeft', defaultPrevented: false })).toBe('left')
    expect(dirForEvent({ key: 'ArrowRight', defaultPrevented: false })).toBe('right')
  })

  it('returns null for unrelated keys', () => {
    expect(dirForEvent({ key: 'Enter', defaultPrevented: false })).toBe(null)
  })

  it('returns null when the event was already consumed by another handler (e.g. Player seeking)', () => {
    expect(dirForEvent({ key: 'ArrowLeft', defaultPrevented: true })).toBe(null)
    expect(dirForEvent({ key: 'ArrowRight', defaultPrevented: true })).toBe(null)
    expect(dirForEvent({ key: 'ArrowUp', defaultPrevented: true })).toBe(null)
    expect(dirForEvent({ key: 'ArrowDown', defaultPrevented: true })).toBe(null)
  })

  it('leaves Left/Right to the browser when a range input (seek/volume slider) is focused', () => {
    expect(dirForEvent({ key: 'ArrowLeft', defaultPrevented: false, targetIsRange: true })).toBe(null)
    expect(dirForEvent({ key: 'ArrowRight', defaultPrevented: false, targetIsRange: true })).toBe(null)
  })

  it('still navigates Up/Down away from a focused range input', () => {
    expect(dirForEvent({ key: 'ArrowUp', defaultPrevented: false, targetIsRange: true })).toBe('up')
    expect(dirForEvent({ key: 'ArrowDown', defaultPrevented: false, targetIsRange: true })).toBe('down')
  })

  it('navigates normally when targetIsRange is omitted or false', () => {
    expect(dirForEvent({ key: 'ArrowLeft', defaultPrevented: false })).toBe('left')
    expect(dirForEvent({ key: 'ArrowRight', defaultPrevented: false, targetIsRange: false })).toBe('right')
  })
})

describe('scrollOptionsFor', () => {
  it('scrolls smoothly; moving between rows keeps the focused row centred', () => {
    expect(scrollOptionsFor('down', false)).toEqual({ behavior: 'smooth', block: 'center', inline: 'nearest' })
    expect(scrollOptionsFor('up', false)).toEqual({ behavior: 'smooth', block: 'center', inline: 'nearest' })
    expect(scrollOptionsFor('right', false)).toEqual({ behavior: 'smooth', block: 'nearest', inline: 'nearest' })
  })
  it('jumps instead when reduced motion is requested', () => {
    expect(scrollOptionsFor('down', true).behavior).toBe('auto')
  })
})

describe('scrollPlan', () => {
  it('home rows pinned under the hero: moving up/down brings the whole row to just below it', () => {
    expect(scrollPlan('down', true, false)).toEqual({ target: 'row', options: { behavior: 'smooth', block: 'start' } })
    expect(scrollPlan('up', true, true)).toEqual({ target: 'row', options: { behavior: 'auto', block: 'start' } })
  })
  it('sideways within a pinned row, and anywhere else, scrolls the element itself', () => {
    expect(scrollPlan('right', true, false)).toEqual({ target: 'self', options: scrollOptionsFor('right', false) })
    expect(scrollPlan('down', false, false)).toEqual({ target: 'self', options: scrollOptionsFor('down', false) })
  })
})

describe('navigableFor', () => {
  const el = (skipDown: boolean) => ({ hasAttribute: (n: string) => skipDown && n === 'data-nav-skip-down' })
  it('row "See all" titles are skipped moving down (straight to the cards), reachable moving up', () => {
    expect(navigableFor(el(true), 'down')).toBe(false)
    expect(navigableFor(el(true), 'up')).toBe(true)
    expect(navigableFor(el(true), 'left')).toBe(true)
    expect(navigableFor(el(false), 'down')).toBe(true)
  })
})


describe('navScope (where a remote move looks for its next target)', () => {
  // Minimal stand-ins for DOM elements: a `.row` section with siblings.
  type El = { name: string; isRow: boolean; parent: El | null; previousElementSibling: El | null; nextElementSibling: El | null; closest(sel: string): El | null }
  const el = (name: string, isRow: boolean, parent: El | null = null): El => ({
    name, isRow, parent, previousElementSibling: null, nextElementSibling: null,
    closest(sel: string) { let cur: El | null = this as El; while (cur) { if (sel === '.row' && cur.isRow) return cur; cur = cur.parent } return null },
  })
  const rows = Array.from({ length: 7 }, (_, i) => el(`row${i}`, true))
  rows.forEach((r, i) => { r.previousElementSibling = rows[i - 1] ?? null; r.nextElementSibling = rows[i + 1] ?? null })
  const card = el('card', false, rows[3])

  it('left/right: only the focused row', () => {
    expect(navScope(card, 'left')?.map((r) => r.name)).toEqual(['row3'])
    expect(navScope(card, 'right')?.map((r) => r.name)).toEqual(['row3'])
  })

  it('up/down: the focused row and two rows each way', () => {
    expect(navScope(card, 'down')?.map((r) => r.name)).toEqual(['row1', 'row2', 'row3', 'row4', 'row5'])
    expect(navScope(el('c', false, rows[0]), 'up')?.map((r) => r.name)).toEqual(['row0', 'row1', 'row2'])
  })

  it('outside a row (nav, hero, other pages): the whole page', () => {
    expect(navScope(el('btn', false), 'down')).toBeNull()
  })
})
