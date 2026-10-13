import { it, expect } from 'vitest'
import { defaultSeason, seasonCount } from '../../web/src/showSeasons.ts'

const s = (number: number, episodeCount: number) => ({ number, name: '', episodeCount, airYear: null, posterPath: null })

it('defaultSeason: first aired regular season; specials only if nothing else; null for a show without seasons', () => {
  expect(defaultSeason([s(1, 10), s(2, 8), s(0, 3)])).toBe(1)
  expect(defaultSeason([s(1, 0), s(2, 8)])).toBe(2)
  expect(defaultSeason([s(0, 3)])).toBe(0)
  expect(defaultSeason([])).toBeNull()
})

it('seasonCount counts regular seasons that have episodes', () => {
  expect(seasonCount([s(1, 10), s(2, 0), s(0, 3)])).toBe(1)
  expect(seasonCount([])).toBe(0)
})
