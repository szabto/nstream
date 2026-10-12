import { it, expect, describe } from 'vitest'
import { locatorFor } from '../../web/src/nav/focusMemory.ts'

// Every top-level route in this app fully unmounts the page it navigates away from (react-router
// only renders the one matching <Route>), so a remembered raw DOM node is always stale by the
// time the user navigates back to it. locatorFor() instead captures a CSS selector built from a
// stable identity (the element's href) that still matches the equivalent, freshly-rendered
// element after a remount — which is what actually makes "restore focus on Back" work for
// Home/Search card browsing. Pure + duck-typed so it needs no DOM harness.
describe('locatorFor', () => {
  it('builds a selector from the href of a link-like element', () => {
    const el = { tagName: 'A', getAttribute: (name: string) => (name === 'href' ? '/movie/603' : null) }
    expect(locatorFor(el)).toBe('a[href="/movie/603"]')
  })

  it('returns null for an element with no href (e.g. a plain button)', () => {
    const el = { tagName: 'BUTTON', getAttribute: () => null }
    expect(locatorFor(el)).toBe(null)
  })

  it('returns null for null/undefined', () => {
    expect(locatorFor(null)).toBe(null)
    expect(locatorFor(undefined)).toBe(null)
  })
})
