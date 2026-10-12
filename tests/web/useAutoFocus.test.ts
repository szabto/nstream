import { it, expect, describe } from 'vitest'
import { shouldAutoFocus, shouldUpgradeFocus } from '../../web/src/nav/useAutoFocus.ts'

// useAutoFocus itself is DOM-heavy (document.activeElement, querySelector, .focus()) like
// useSpatialNav, so only the pure guard — "is it safe to steal focus right now" — is unit
// tested here; the rest is exercised manually / via the running app (see useSpatialNav.test.ts
// for the same split).
describe('shouldAutoFocus', () => {
  it('auto-focuses when nothing has focus (null)', () => {
    expect(shouldAutoFocus(null)).toBe(true)
  })

  it('auto-focuses when only the document body has focus', () => {
    const body = {} as Element
    expect(shouldAutoFocus(body, body)).toBe(true)
  })

  it('never steals focus from an element the user already focused', () => {
    const body = {} as Element
    const picked = {} as Element
    expect(shouldAutoFocus(picked, body)).toBe(false)
  })
})

// Movie page: Play ([data-autofocus]) is disabled until a release is selected, so the first
// autofocus pass lands on a fallback ("Mark watched"). Once Play is enabled, focus must move to it
// — but only if focus is still where autofocus put it, never if the user moved it.
describe('shouldUpgradeFocus', () => {
  const fallback = { id: 'mark-watched' } as unknown as Element
  const play = { id: 'play' } as unknown as Element
  const other = { id: 'trailer' } as unknown as Element

  it('moves focus to the newly enabled autofocus target while the fallback still has it', () => {
    expect(shouldUpgradeFocus(fallback, fallback, play)).toBe(true)
  })

  it('leaves focus alone once the user moved it elsewhere', () => {
    expect(shouldUpgradeFocus(other, fallback, play)).toBe(false)
  })

  it('does nothing when focus was not set by the autofocus fallback', () => {
    expect(shouldUpgradeFocus(fallback, null, play)).toBe(false)
  })

  it('does nothing when there is no enabled target yet, or the target already is the focus', () => {
    expect(shouldUpgradeFocus(fallback, fallback, null)).toBe(false)
    expect(shouldUpgradeFocus(play, play, play)).toBe(false)
  })
})
