import { it, expect, describe, vi } from 'vitest'
import { leaveSession, qualityUrl } from '../../web/src/player/sessionFlow.ts'

describe('leaveSession', () => {
  it('ends the server session only after the final progress report has settled', async () => {
    const order: string[] = []
    let resolveReport: () => void = () => {}
    const report = () => new Promise<void>((r) => (resolveReport = () => { order.push('report'); r() }))
    const end = vi.fn(() => void order.push('end'))
    const done = leaveSession(report, end)
    await Promise.resolve()
    expect(end).not.toHaveBeenCalled()
    resolveReport()
    await done
    expect(order).toEqual(['report', 'end'])
  })

  it('still ends the session when the report fails', async () => {
    const end = vi.fn()
    await leaveSession(() => Promise.reject(new Error('offline')), end)
    expect(end).toHaveBeenCalledTimes(1)
  })
})

describe('qualityUrl', () => {
  it('keeps the storage mode when switching release', () => {
    expect(qualityUrl(603, 'abc', 125.7, 'full')).toBe('/watch/603?torrent=abc&t=125&storage=full')
    expect(qualityUrl(603, 'abc', 0, 'rolling')).toBe('/watch/603?torrent=abc&t=0&storage=rolling')
  })
  it('omits storage when none was chosen', () => {
    expect(qualityUrl(603, 'abc', 10, undefined)).toBe('/watch/603?torrent=abc&t=10')
  })
})
