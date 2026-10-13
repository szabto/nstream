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

function setup(failAll = false, opts: { homePageSize?: number; imdb?: { forTmdb: (ids: number[]) => Map<number, { imdbId: string; rating: number; votes: number }> } } = {}) {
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
    collection: vi.fn(async (id: string) => { if (failAll) throw new NotConfiguredError(); return [m(id === 'gems' ? 300 : 301)] }),
    search: vi.fn(async () => [m(7)]),
    details: vi.fn(async (id: number) => ({ ...m(id), imdbId: null, runtime: 100, genres: [], cast: [], trailerKey: null as string | null })),
  }
  const app = Fastify()
  app.setErrorHandler((err, _req, reply) => reply.code(err instanceof NotConfiguredError ? 409 : (err as Error).name === 'NotFoundError' ? 404 : 500).send({ error: (err as unknown as Error).name }))
  registerBrowseRoutes(app, { tmdb, progress, history, db, getLang: () => 'hu', ...opts })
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
    const ids = body.rows.map((r: { id: string }) => r.id)
    expect(ids.slice(0, 4)).toEqual(['continue', 'trending', 'top_rated', 'now_playing'])
    expect(body.rows.find((r: { id: string }) => r.id === 'trending').seeAll).toBe('/browse/list/trending')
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

  it('home pages its rows: every genre and the curated collections, then Watched; hero only on page one', async () => {
    const { app, progress } = setup(false, { homePageSize: 3 })
    progress.save({ tmdbId: 60, position: 5900, duration: 6000 })
    const ids: string[] = []
    let offset: number | null = 0
    let pages = 0
    let hero: unknown = 'unset'
    while (offset !== null && pages < 20) {
      const body: { hero: unknown; rows: { id: string }[]; nextOffset: number | null } = (await app.inject(`/api/browse/home?offset=${offset}`)).json()
      if (pages === 1) hero = body.hero
      ids.push(...body.rows.map((r: { id: string }) => r.id))
      offset = body.nextOffset
      pages++
    }
    expect(hero).toBeNull()
    expect(ids).toEqual(expect.arrayContaining(['genre-28', 'genre-99', 'collection-gems', 'collection-decade-1980', 'collection-short']))
    expect(ids[ids.length - 1]).toBe('watched')
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('grid: list, genre and collection pages with titles and a next page', async () => {
    const { app, tmdb } = setup()
    const list = (await app.inject('/api/browse/grid/list/top_rated?page=2')).json()
    expect(list).toMatchObject({ title: 'Legjobbra értékelt', nextPage: 3 })
    expect(tmdb.list).toHaveBeenCalledWith('top_rated', 2)
    const genre = (await app.inject('/api/browse/grid/genre/28')).json()
    expect(genre.title).toBe('Akció')
    expect(genre.items[0].id).toBe(128)
    const col = (await app.inject('/api/browse/grid/collection/gems')).json()
    expect(col).toMatchObject({ title: 'Rejtett gyöngyszemek', nextPage: 2 })
    expect((await app.inject('/api/browse/grid/collection/nope')).statusCode).toBe(404)
    expect((await app.inject('/api/browse/grid/list/nope')).statusCode).toBe(404)
  })

  it('genres directory: every genre with a backdrop from its top movie', async () => {
    const { app } = setup()
    const body = (await app.inject('/api/browse/genres')).json()
    expect(body).toEqual([{ id: 28, name: 'Akció', backdropPath: '/b.jpg' }, { id: 99, name: 'Dokumentum', backdropPath: '/b.jpg' }])
  })

  it('trailer: the movie\'s YouTube key, null when it has none or TMDB fails', async () => {
    const { app, tmdb } = setup()
    tmdb.details.mockResolvedValueOnce({ ...m(5), imdbId: null, runtime: 100, genres: [], cast: [], trailerKey: 'dQw4w9WgXcQ' })
    expect((await app.inject('/api/browse/trailer/5')).json()).toEqual({ key: 'dQw4w9WgXcQ' })
    expect((await app.inject('/api/browse/trailer/6')).json()).toEqual({ key: null })
    tmdb.details.mockRejectedValueOnce(new Error('down'))
    expect((await app.inject('/api/browse/trailer/7')).json()).toEqual({ key: null })
  })

  it('cards carry the IMDb score when one is known', async () => {
    const imdb = { forTmdb: vi.fn((ids: number[]) => new Map(ids.filter((id) => id === 7).map((id) => [id, { imdbId: 'tt7', rating: 8.1, votes: 512341 }]))) }
    const { app } = setup(false, { imdb })
    const results = (await app.inject('/api/search?q=x')).json().results
    expect(results[0].imdb).toEqual({ rating: 8.1, votes: 512341 })
    const grid = (await app.inject('/api/browse/grid/genre/28')).json()
    expect(grid.items[0].imdb).toBeNull()
    expect(imdb.forTmdb).toHaveBeenCalled()
  })
})

