import { describe, it, expect, vi } from 'vitest'
import Fastify from 'fastify'
import { registerShowRoutes } from '../../src/api/shows.ts'
import { registerErrorHandler } from '../../src/app.ts'

const show = {
  id: 1399, title: 'Trónok harca', originalTitle: 'Game of Thrones', year: 2011, overview: 'o', posterPath: null, backdropPath: '/b.jpg', rating: 8.5, genreIds: [],
  kind: 'show' as const, imdbId: 'tt0944947', genres: [], cast: [], trailerKey: null, lastYear: 2019, inProduction: false,
  seasons: [{ number: 1, name: '1. évad', episodeCount: 10, airYear: 2011, posterPath: null }],
}

function setup() {
  const tmdb = {
    showDetails: vi.fn(async (id: number) => { if (id === 404) throw new Error('TMDB request failed: HTTP 404'); return show }),
    season: vi.fn(async (id: number, n: number) => {
      if (n === 9) throw new Error('TMDB request failed: HTTP 404')
      return { showId: id, number: n, name: '1. évad', overview: '', episodes: [{ number: 1, name: 'Közeleg a tél', overview: '', stillPath: null, runtime: 62, airDate: '2011-04-17', rating: 8 }] }
    }),
  }
  const imdb = { forImdb: vi.fn((id: string | null) => (id ? { imdbId: id, rating: 9.2, votes: 2400000 } : null)), remember: vi.fn() }
  const app = Fastify()
  registerErrorHandler(app)
  registerShowRoutes(app, { tmdb, imdb })
  return { app, tmdb, imdb }
}

describe('shows API', () => {
  it('show page: details + IMDb score, remembers the TV IMDb id', async () => {
    const { app, imdb } = setup()
    const body = (await app.inject('/api/shows/1399')).json()
    expect(body.show).toMatchObject({ id: 1399, kind: 'show', seasons: [{ number: 1 }] })
    expect(body.imdb).toEqual({ rating: 9.2, votes: 2400000 })
    expect(imdb.remember).toHaveBeenCalledWith(1399, 'tt0944947')
  })

  it('season: episodes', async () => {
    const { app, tmdb } = setup()
    const body = (await app.inject('/api/shows/1399/season/1')).json()
    expect(body.episodes[0]).toMatchObject({ number: 1, name: 'Közeleg a tél', runtime: 62 })
    expect(tmdb.season).toHaveBeenCalledWith(1399, 1)
  })

  it('unknown season → 404; bad ids → 404', async () => {
    const { app } = setup()
    expect((await app.inject('/api/shows/1399/season/9')).statusCode).toBe(404)
    expect((await app.inject('/api/shows/abc')).statusCode).toBe(404)
    expect((await app.inject('/api/shows/404')).statusCode).toBe(404)
    expect((await app.inject('/api/shows/1399/season/x')).statusCode).toBe(404)
  })
})
