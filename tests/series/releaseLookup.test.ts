import { it, expect } from 'vitest'
import { combinedReleases } from '../../src/series/releaseLookup.ts'

it('looks a torrent up among movie releases, then series releases', () => {
  const rel = (id: string) => ({ torrentId: id }) as never
  const movies = { downloadUrl: (id: string) => (id === 'm' ? 'https://ncore.pro/m' : null), find: (id: string) => (id === 'm' ? { tmdbId: 603, release: rel('m') } : null) }
  const series = { downloadUrl: (id: string) => (id === 's' ? 'https://ncore.pro/s' : null), find: (id: string) => (id === 's' ? { showId: 1399, release: rel('s') } : null) }
  const r = combinedReleases(movies, series)
  expect(r.downloadUrl('m')).toBe('https://ncore.pro/m')
  expect(r.downloadUrl('s')).toBe('https://ncore.pro/s')
  expect(r.downloadUrl('x')).toBeNull()
  expect(r.find('s')).toEqual({ tmdbId: 1399, release: { torrentId: 's' } })
  expect(r.find('x')).toBeNull()
})
