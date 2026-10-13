import { it, expect, describe } from 'vitest'
import { dirForEvent, navigableFor, scrollOptionsFor, scrollPlan } from '../../web/src/nav/useSpatialNav.ts'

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

