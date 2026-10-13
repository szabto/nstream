import { it, expect } from 'vitest'
import { continueLabel, episodeState, heroPlayHref, knownVersion, playLabel, playTarget, seasonPillCount } from '../../web/src/episodes.ts'

const row = (o: object) => ({ number: 1, name: 'n', overview: '', stillPath: null, runtime: 50, airDate: null, rating: 0, progress: null, available: true, defaultTorrentId: 'p', sizeBytes: 1, ...o })

it('play button label', () => {
  expect(playLabel({ season: 1, number: 1, position: 0 })).toBe('Play S01E01')
  expect(playLabel({ season: 2, number: 5, position: 700 })).toBe('Resume S02E05')
  expect(playLabel({ season: 2, number: 6, position: 0 })).toBe('Play S02E06')
  expect(playLabel(null)).toBe('Watch again')
})

it('episode row state', () => {
  expect(episodeState(row({}) as never)).toEqual({ watched: false, percent: null, available: true })
  expect(episodeState(row({ progress: { position: 900, duration: 3000, watched: false } }) as never)).toEqual({ watched: false, percent: 30, available: true })
  expect(episodeState(row({ progress: { position: 2900, duration: 3000, watched: true }, available: false }) as never)).toEqual({ watched: true, percent: null, available: false })
})

it('season pill count', () => {
  expect(seasonPillCount(undefined, 10)).toBe('10')
  expect(seasonPillCount(6, 10)).toBe('6/10')
})

it('what the hero Play plays: next-up, or (all watched) the first regular episode again', () => {
  const seasons = [{ number: 0, name: 'Specials', episodeCount: 3, airYear: null, posterPath: null }, { number: 1, name: 'S1', episodeCount: 10, airYear: 2011, posterPath: null }]
  expect(playTarget({ season: 2, number: 5, position: 700 }, seasons)).toEqual({ season: 2, number: 5, position: 700 })
  expect(playTarget(null, seasons)).toEqual({ season: 1, number: 1, position: 0 })
  expect(playTarget(null, [])).toBeNull()
})

it('the hero Play uses the loaded season\'s default version when it is that season', () => {
  const season = { number: 2, episodes: [{ number: 5, defaultTorrentId: 'p' }, { number: 6, defaultTorrentId: null }] }
  expect(knownVersion(season as never, { season: 2, number: 5 })).toBe('p')
  expect(knownVersion(season as never, { season: 2, number: 6 })).toBeNull()
  expect(knownVersion(season as never, { season: 3, number: 1 })).toBeNull()
  expect(knownVersion(null, { season: 2, number: 5 })).toBeNull()
})

it('continue card label', () => {
  expect(continueLabel({ season: 2, number: 5, position: 2280, duration: 3000 })).toBe('S02E05 · 12 min left')
  expect(continueLabel({ season: 2, number: 6, position: 0, duration: 0 })).toBe('Next: S02E06')
  expect(continueLabel({ season: 2, number: 5, position: 2990, duration: 3000 })).toBe('S02E05 · 1 min left')
})

it('hero Play target', () => {
  expect(heroPlayHref({ id: 603 })).toBe('/movie/603?play=1')
  expect(heroPlayHref({ id: 1399, kind: 'show', episode: null })).toBe('/show/1399')
  expect(heroPlayHref({ id: 1399, kind: 'show', episode: { season: 2, number: 5, position: 2280, duration: 3000 } })).toBe('/watch/show/1399/2/5')
})
