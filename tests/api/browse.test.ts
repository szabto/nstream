import { describe, it, expect, vi } from 'vitest'
import Fastify from 'fastify'
import { openDb } from '../../src/db/index.ts'
import { ProgressStore } from '../../src/library/progress.ts'
import { SearchHistory } from '../../src/library/searchHistory.ts'
import { saveAvailability } from '../../src/library/availability.ts'
import { registerBrowseRoutes } from '../../src/api/browse.ts'
import type { MovieSummary } from '../../src/tmdb/client.ts'
import { NotConfiguredError } from '../../src/errors.ts'
import { DownloadStore } from '../../src/playback/downloads.ts'

const m = (id: number, backdrop: string | null = '/b.jpg'): MovieSummary => ({
  id, title: `M${id}`, originalTitle: `M${id}`, year: 2020, overview: '', posterPath: '/p.jpg', backdropPath: backdrop, rating: 7, genreIds: [],
})

function setup(failAll = false) {
  const db = openDb(':memory:')
  const progress = new ProgressStore(db)
  const history = new SearchHistory(db)
  const tmdb = {
    list: vi.fn(async (kind: string) => {
      if (failAll) throw new NotConfiguredError()
      if (kind === 'popular') throw new Error('boom')
      return kind === 'trending' ? [m(1, null), m(2)] : [m(3)]
    }),
    discoverGenre: vi.fn(async (id: number) => { if (failAll) throw new NotConfiguredError(); return [m(100 + id)] }),
    genres: vi.fn(async () => { if (failAll) throw new NotConfiguredError(); return [{ id: 28, name: 'Akció' }, { id: 99, name: 'Dokumentum' }] }),
    search: vi.fn(async () => [m(7)]),
    details: vi.fn(async (id: number) => ({ ...m(id), imdbId: null, runtime: 100, genres: [], cast: [], trailerKey: null })),
  }
  const app = Fastify()
  app.setErrorHandler((err, _req, reply) => reply.code(err instanceof NotConfiguredError ? 409 : 500).send({ error: (err as unknown as Error).name }))
  registerBrowseRoutes(app, { tmdb, progress, history, db, getLang: () => 'hu' })
  return { app, db, progress, history, tmdb }
}

describe('browse API', () => {
  it('home: hero is first trending item with a backdrop; rows ordered; failed rows dropped', async () => {
    const { app, progress, db } = setup()
    progress.save({ tmdbId: 50, position: 600, duration: 6000 })
    progress.save({ tmdbId: 60, position: 5900, duration: 6000 })
    saveAvailability(db, 2, 'tt2', { available: true, bestSeeders: 10 }, 123)
    const body = (await app.inject('/api/browse/home')).json()
    expect(body.hero.id).toBe(2)
    expect(body.rows.map((r: { id: string }) => r.id)).toEqual(['continue', 'trending', 'top_rated', 'now_playing', 'genre-28', 'watched'])
    expect(body.rows[0].title).toBe('Folytatás')
    expect(body.rows[0].items[0]).toMatchObject({ id: 50, progress: { position: 600, duration: 6000, watched: false } })
    const trending = body.rows[1].items
    expect(trending[1]).toMatchObject({ id: 2, availability: { available: true, checkedAt: 123 }, progress: null })
    expect(trending[0].availability).toBeNull()
    expect(trending[0].download).toBeNull()
  })

  it('cards carry the movie\'s background download state and progress', async () => {
    const { app, db } = setup()
    const store = new DownloadStore(db, () => 1)
    store.insert({ torrentId: '42', tmdbId: 2, name: 'R', sizeBytes: 10, state: 'active' })
    store.update('42', { progress: 0.45 })
    store.insert({ torrentId: '43', tmdbId: 7, name: 'R', sizeBytes: 10, state: 'complete' })
    store.update('43', { progress: 1 })
    const trending = (await app.inject('/api/browse/home')).json().rows.find((r: { id: string }) => r.id === 'trending').items
    expect(trending[1].download).toEqual({ torrentId: '42', state: 'active', progress: 0.45 })
    expect((await app.inject('/api/search?q=x')).json().results[0].download).toEqual({ torrentId: '43', state: 'complete', progress: 1 })
  })

  it('home: surfaces configuration errors when every row fails', async () => {
    const { app } = setup(true)
    expect((await app.inject('/api/browse/home')).statusCode).toBe(409)
  })

  it('search returns annotated results and recent queries', async () => {
    const { app, history } = setup()
    history.record('dune')
    const body = (await app.inject('/api/search?q=matrix')).json()
    expect(body.results.map((r: { id: number }) => r.id)).toEqual([7])
    expect(body.recent).toEqual(['dune'])
    expect((await app.inject('/api/search?q=%20')).json().results).toEqual([])
  })

  it('POST /api/search/history records a query', async () => {
    const { app, history } = setup()
    await app.inject({ method: 'POST', url: '/api/search/history', payload: { q: 'Alien' } })
    expect(history.recent()).toEqual(['alien'])
  })

  it('genre endpoint passes page through', async () => {
    const { app, tmdb } = setup()
    await app.inject('/api/browse/genre/28?page=2')
    expect(tmdb.discoverGenre).toHaveBeenCalledWith(28, 2)
  })
})
