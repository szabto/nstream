import { it, expect } from 'vitest'
import { backUrl, episodeCode, episodeTitle, playerTarget, sessionPlaysTarget, watchUrl } from '../../web/src/player/target.ts'

it('targets from route params', () => {
  expect(playerTarget({ id: '603' })).toEqual({ kind: 'movie', tmdbId: 603 })
  expect(playerTarget({ showId: '1399', season: '2', episode: '5' })).toEqual({ kind: 'episode', showId: 1399, season: 2, number: 5 })
})

it('urls', () => {
  const ep = { kind: 'episode' as const, showId: 1399, season: 2, number: 5 }
  expect(watchUrl({ kind: 'movie', tmdbId: 603 }, '42', 61.7, 'full')).toBe('/watch/603?torrent=42&t=61&storage=full')
  expect(watchUrl(ep, '42', 10)).toBe('/watch/show/1399/2/5?torrent=42&t=10')
  expect(watchUrl(ep, null)).toBe('/watch/show/1399/2/5')
  expect(backUrl(ep)).toBe('/show/1399')
  expect(backUrl({ kind: 'movie', tmdbId: 603 })).toBe('/movie/603')
})

it('labels', () => {
  expect(episodeCode(2, 5)).toBe('S02E05')
  expect(episodeCode(10, 112)).toBe('S10E112')
  expect(episodeTitle('Trónok harca', 2, 5, 'Harrenhal szelleme')).toBe('Trónok harca · S02E05 · Harrenhal szelleme')
  expect(episodeTitle('Trónok harca', 2, 5, null)).toBe('Trónok harca · S02E05')
})

it('the session plays the target episode (not the previous one still starting over)', () => {
  const ep = { kind: 'episode' as const, showId: 1399, season: 1, number: 2 }
  expect(sessionPlaysTarget({ episode: { season: 1, number: 2 } }, ep)).toBe(true)
  expect(sessionPlaysTarget({ episode: { season: 1, number: 1 } }, ep)).toBe(false)
  expect(sessionPlaysTarget(null, ep)).toBe(false)
  expect(sessionPlaysTarget({ episode: null }, { kind: 'movie', tmdbId: 603 })).toBe(false)
})
