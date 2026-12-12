import { it, expect } from 'vitest'
import { cardHref, cardKey, isShow, passesAvailability } from '../../web/src/media.ts'

const movie = { id: 603, kind: undefined, availability: { available: false, checkedAt: 0 } }
const show = { id: 1399, kind: 'show' as const, availability: null }

it('routes and keys cards by kind (TMDB movie and TV ids overlap)', () => {
  expect(isShow(show)).toBe(true)
  expect(isShow(movie)).toBe(false)
  expect(cardHref(movie)).toBe('/movie/603')
  expect(cardHref(show)).toBe('/show/1399')
  expect(cardKey(movie)).toBe('movie-603')
  expect(cardKey({ ...show, id: 603 })).toBe('show-603')
})

it('passesAvailability: "Only available" keeps only titles confirmed seeded (movies and series)', () => {
  expect(passesAvailability(movie, true)).toBe(false)
  expect(passesAvailability({ ...movie, availability: { available: true, checkedAt: 0 } }, true)).toBe(true)
  expect(passesAvailability(show, true)).toBe(false)
  expect(passesAvailability(show, true, { available: true })).toBe(true)
  expect(passesAvailability(movie, true, { available: true })).toBe(true)
  expect(passesAvailability(movie, false)).toBe(true)
})
