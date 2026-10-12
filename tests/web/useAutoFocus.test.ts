import { it, expect, describe } from 'vitest'
import { shouldAutoFocus } from '../../web/src/nav/useAutoFocus.ts'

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
