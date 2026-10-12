import { it, expect, describe } from 'vitest'
import { bootRoute, statusFailure } from '../../web/src/boot.ts'
import { ApiError } from '../../web/src/api.ts'

describe('bootRoute', () => {
  it('goes to the app when the server is configured', () => {
    expect(bootRoute({ isTizen: true, statusResult: { ok: true, configured: true } })).toBe('app')
    expect(bootRoute({ isTizen: false, statusResult: { ok: true, configured: true } })).toBe('app')
  })

  it('goes to Setup when the server answers but is not configured', () => {
    expect(bootRoute({ isTizen: true, statusResult: { ok: true, configured: false } })).toBe('setup')
    expect(bootRoute({ isTizen: false, statusResult: { ok: true, configured: false } })).toBe('setup')
  })

  it('on the TV, an unreachable server routes to the server address screen, not Setup', () => {
    expect(bootRoute({ isTizen: true, statusResult: { ok: false, networkError: true } })).toBe('server-setup')
  })

  it('an HTTP error from a reachable server still routes to Setup', () => {
    expect(bootRoute({ isTizen: true, statusResult: { ok: false, networkError: false } })).toBe('setup')
  })

  it('in the browser (same origin) a network error keeps the old Setup behaviour', () => {
    expect(bootRoute({ isTizen: false, statusResult: { ok: false, networkError: true } })).toBe('setup')
  })
})

describe('statusFailure', () => {
  it('treats fetch failures as network errors and ApiErrors as server answers', () => {
    expect(statusFailure(new TypeError('Failed to fetch'))).toEqual({ ok: false, networkError: true })
    expect(statusFailure(new ApiError(500, 'error', 'boom'))).toEqual({ ok: false, networkError: false })
  })
})
