import { describe, it, expect, vi } from 'vitest'
import { openDb } from '../../src/db/index.ts'
import { ImdbScores } from '../../src/library/imdbScores.ts'

function setup(imdbFor: (id: number) => string | null | Error = (id) => `tt${id}`) {
  const db = openDb(':memory:')
  const ratings = { many: vi.fn((ids: string[]) => new Map(ids.filter((i) => i !== 'tt3').map((i) => [i, { rating: 7.5, votes: 1000 }]))) }
  let inFlight = 0
  let maxInFlight = 0
  const details = vi.fn(async (id: number) => {
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    await new Promise((r) => setTimeout(r, 5))
    inFlight--
    const v = imdbFor(id)
    if (v instanceof Error) throw v
    return { imdbId: v }
  })
  const scores = new ImdbScores({ db, ratings, details, concurrency: 2, now: () => 1 })
  return { scores, details, ratings, maxInFlight: () => maxInFlight }
}

describe('ImdbScores', () => {
  it('unknown movies come back without a score and are resolved in the background, a few at a time', async () => {
    const { scores, details, maxInFlight } = setup()
    expect(scores.forTmdb([1, 2, 3, 4, 5]).size).toBe(0)
    await scores.idle()
    expect(details).toHaveBeenCalledTimes(5)
    expect(maxInFlight()).toBeLessThanOrEqual(2)
    const m = scores.forTmdb([1, 2, 3, 4, 5])
    expect(m.get(1)).toEqual({ imdbId: 'tt1', rating: 7.5, votes: 1000 })
    expect(m.has(3)).toBe(false) // no IMDb rating for that title
  })

  it('asks TMDB once per movie, even across overlapping requests; remember() skips it entirely', async () => {
    const { scores, details } = setup()
    scores.remember(9, 'tt9')
    scores.forTmdb([1, 2])
    scores.forTmdb([2, 1, 9])
    await scores.idle()
    expect(details.mock.calls.map((c) => c[0]).sort()).toEqual([1, 2])
    expect(scores.forTmdb([9]).get(9)?.imdbId).toBe('tt9')
  })

  it('movies without an IMDb id are remembered as such; TMDB errors are retried later', async () => {
    const { scores, details } = setup((id) => (id === 1 ? null : new Error('down')))
    scores.forTmdb([1, 2])
    await scores.idle()
    scores.forTmdb([1, 2])
    await scores.idle()
    expect(details.mock.calls.filter((c) => c[0] === 1)).toHaveLength(1)
    expect(details.mock.calls.filter((c) => c[0] === 2)).toHaveLength(2)
  })

  it('forImdb looks a known IMDb id up directly', () => {
    const { scores } = setup()
    expect(scores.forImdb('tt42')).toEqual({ imdbId: 'tt42', rating: 7.5, votes: 1000 })
    expect(scores.forImdb(null)).toBeNull()
  })
  it('movie and TV mappings never collide (TMDB ids overlap across the two)', async () => {
    const db = openDb(':memory:')
    const ratings = { many: (ids: string[]) => new Map(ids.map((i) => [i, { rating: 8, votes: 10 }])) }
    const movies = new ImdbScores({ db, ratings, details: async () => ({ imdbId: 'tt-movie' }), now: () => 1 })
    const shows = new ImdbScores({ db, ratings, details: async () => ({ imdbId: 'tt-show' }), table: 'tmdb_tv_imdb', now: () => 1 })
    movies.forTmdb([1399])
    shows.forTmdb([1399])
    await movies.idle()
    await shows.idle()
    expect(movies.forTmdb([1399]).get(1399)?.imdbId).toBe('tt-movie')
    expect(shows.forTmdb([1399]).get(1399)?.imdbId).toBe('tt-show')
  })
})
