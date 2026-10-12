/**
 * Remembers, per pathname, which element last had focus — so that navigating back (browser
 * Back, or this app's own Back handling) can restore focus to the thing that opened the next
 * page, e.g. the 3rd card in the 5th Home row you drilled into, instead of resetting to the top
 * of the page.
 *
 * Every top-level route in this app fully unmounts the page it navigates away from (react-router
 * renders only the one matching <Route>), so by the time the user comes back the original DOM
 * node is gone — holding onto it directly would never match anything "still in the DOM". Instead
 * this stores a CSS selector built from a stable identity (the element's href, which Link-based
 * Cards/Hero/Nav items keep across a remount) and re-queries the fresh DOM for a live match.
 * Elements with no such identity (e.g. a plain <button>) aren't remembered — there is nothing
 * safe to re-find after a remount, so the caller should fall back to its normal arrival autofocus.
 */
const lastFocused = new Map<string, string>()

/** Pure: the selector that identifies `el` for later restoration, or null if it has no stable
 *  identity to key off. Duck-typed so it's testable without a DOM harness. */
export function locatorFor(el: { tagName: string; getAttribute(name: string): string | null } | null | undefined): string | null {
  const href = el?.getAttribute('href')
  return href ? `a[href="${href}"]` : null
}

export function rememberFocus(pathname: string, el: Element | null): void {
  const locator = locatorFor(el)
  if (locator) lastFocused.set(pathname, locator)
  else lastFocused.delete(pathname)
}

/** Re-finds and focuses the remembered element for `pathname` in the current DOM. Returns
 *  whether it succeeded, so the caller can fall back to its normal autofocus target when there
 *  is nothing remembered, or the remembered element no longer exists on the page. */
export function restoreFocus(pathname: string): boolean {
  const locator = lastFocused.get(pathname)
  if (!locator) return false
  const el = document.querySelector<HTMLElement>(locator)
  if (!el) return false
  el.focus()
  return true
}
