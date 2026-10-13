import { it, expect } from 'vitest'
import { episodeState, playLabel, seasonPillCount } from '../../web/src/episodes.ts'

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
