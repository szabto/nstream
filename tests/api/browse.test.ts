import { describe, it, expect, vi } from 'vitest'
import Fastify from 'fastify'
import { openDb } from '../../src/db/index.ts'
import { EpisodeProgressStore } from '../../src/series/progress.ts'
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

const s = (id: number): MovieSummary => ({ id, title: `S${id}`, originalTitle: `S${id}`, year: 2011, overview: '', posterPath: '/p.jpg', backdropPath: '/b.jpg', rating: 8, genreIds: [], kind: 'show' })

function setup(failAll = false, opts: { homePageSize?: number; imdb?: { forTmdb: (ids: number[]) => Map<number, { imdbId: string; rating: number; votes: number }> }; imdbTv?: { forTmdb: (ids: number[]) => Map<number, { imdbId: string; rating: number; votes: number }> }; episodes?: Pick<EpisodeProgressStore, 'recentShows' | 'forShow'> } = {}) {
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
    tvList: vi.fn(async (kind: string) => { if (failAll) throw new NotConfiguredError(); return [s(1399), s(kind === 'popular' ? 1400 : 1401)] }),
    discoverTvGenre: vi.fn(async (id: number) => { if (failAll) throw new NotConfiguredError(); return [s(2000 + id)] }),
    tvGenres: vi.fn(async () => { if (failAll) throw new NotConfiguredError(); return [{ id: 80, name: 'Krimi' }, { id: 10763, name: 'News' }] }),
    searchMulti: vi.fn(async () => [m(7), s(1399)]),
    showDetails: vi.fn(async (id: number) => ({ ...s(id), kind: 'show' as const, imdbId: 'tt0944947', genres: [], cast: [], trailerKey: 'KPLWWIOCOOQ' as string | null, lastYear: 2019, inProduction: false, seasons: [{ number: 1, name: 'S1', episodeCount: 10, airYear: 2011, posterPath: null }] })),
    details: vi.fn(async (id: number) => ({ ...m(id), imdbId: null, runtime: 100, genres: [], cast: [], trailerKey: null as string | null })),
    // Episodes 1–9 aired; E10 is scheduled for the future (TMDB lists it in episode_count already).
    season: vi.fn(async (id: number, n: number) => ({ showId: id, number: n, name: 'S', overview: '', episodes: Array.from({ length: 10 }, (_, i) => ({ number: i + 1, name: `E${i + 1}`, overview: '', stillPath: null, runtime: 50, airDate: i < 9 ? '2011-05-01' : '2099-01-01', rating: 0 })) })),
  }
  const app = Fastify()
  app.setErrorHandler((err, _req, reply) => reply.code(err instanceof NotConfiguredError ? 409 : (err as Error).name === 'NotFoundError' ? 404 : 500).send({ error: (err as unknown as Error).name }))
  registerBrowseRoutes(app, { tmdb, progress, history, db, getLang: () => 'hu', ...opts })
  return { app, db, progress, history, tmdb }
}

describe('browse API', () => {
  it('continue watching: finished shows do not use up the 20 slots (a half-watched movie stays)', async () => {
    const db0 = openDb(':memory:')
    let t = Date.now() + 60_000
    const episodes = new EpisodeProgressStore(db0, () => t++)
    for (let i = 0; i < 25; i++) episodes.save({ showId: 5000 + i, season: 1, number: 9, position: 3000, duration: 3000 }) // E10 not aired: finished
    episodes.save({ showId: 1400, season: 1, number: 2, position: 720, duration: 3000 })
    const { app, progress } = setup(false, { episodes })
    progress.save({ tmdbId: 50, position: 600, duration: 6000 })
    const row = (await app.inject('/api/browse/home')).json().rows[0]
    expect(row.items.map((i: { id: number }) => i.id)).toEqual([1400, 50])
  })

  it('continue watching: shows (one card each, resume or next) mixed with movies by recency; finished shows leave', async () => {
    const db0 = openDb(':memory:')
    let t = Date.now() + 60_000
    const episodes = new EpisodeProgressStore(db0, () => t++) // newer than the movie, strictly increasing
    episodes.save({ showId: 1399, season: 1, number: 4, position: 3000, duration: 3000 }) // watched → next: S01E05
    episodes.save({ showId: 1400, season: 1, number: 2, position: 720, duration: 3000 }) // resume S01E02
    episodes.save({ showId: 1401, season: 1, number: 10, position: 3000, duration: 3000 }) // finale watched → leaves
    const { app, progress } = setup(false, { episodes })
    progress.save({ tmdbId: 50, position: 600, duration: 6000 })
    const row = (await app.inject('/api/browse/home')).json().rows[0]
    expect(row.id).toBe('continue')
    expect(row.items.map((i: { kind?: string; id: number }) => `${i.kind ?? 'movie'}-${i.id}`)).toEqual(['show-1400', 'show-1399', 'movie-50'])
    expect(row.items[0]).toMatchObject({ kind: 'show', episode: { season: 1, number: 2, position: 720, duration: 3000 }, progress: { position: 720, duration: 3000, watched: false }, availability: null })
    expect(row.items[1].episode).toMatchObject({ season: 1, number: 5, position: 0 })
    expect(row.items[2].episode).toBeNull()
  })

  it('a finished show leaves the row; movies and shows are ordered by recency', async () => {
    const db0 = openDb(':memory:')
    const episodes = new EpisodeProgressStore(db0, () => 1) // older than the movie (Date.now())
    episodes.save({ showId: 1399, season: 1, number: 3, position: 100, duration: 3000 })
    episodes.save({ showId: 1401, season: 1, number: 10, position: 3000, duration: 3000 })
    const { app, progress } = setup(false, { episodes })
    progress.save({ tmdbId: 50, position: 600, duration: 6000 })
    const row = (await app.inject('/api/browse/home')).json().rows[0]
    expect(row.items.map((i: { id: number }) => i.id)).toEqual([50, 1399])
  })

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
    expect(body.results.map((r: { id: number }) => r.id)).toEqual([7, 1399])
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
    expect(body).toEqual({
      movie: [{ id: 28, name: 'Akció', backdropPath: '/b.jpg' }, { id: 99, name: 'Dokumentum', backdropPath: '/b.jpg' }],
      tv: [{ id: 80, name: 'Krimi', backdropPath: '/b.jpg' }],
    })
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
  it('home: series rows follow the movie lists; tv genre rows are labelled as series', async () => {
    const { app } = setup(false, { homePageSize: 100 })
    const rows = (await app.inject('/api/browse/home')).json().rows as { id: string; title: string; seeAll: string; items: { id: number; kind?: string }[] }[]
    const ids = rows.map((r) => r.id)
    // no 'continue' (nothing in progress); the fake's movie 'popular' list throws, so that row is dropped
    expect(ids.slice(0, 6)).toEqual(['trending', 'top_rated', 'now_playing', 'tv-trending', 'tv-popular', 'tv-top_rated'])
    const tv = rows.find((r) => r.id === 'tv-popular')!
    expect(tv).toMatchObject({ title: 'Népszerű sorozatok', seeAll: '/browse/tvlist/popular' })
    expect(tv.items[0].kind).toBe('show')
    const krimi = rows.find((r) => r.id === 'tvgenre-80')!
    expect(ids).not.toContain('tvgenre-10763') // News / Talk / Soap: nothing to watch from nCore
    expect(krimi).toMatchObject({ title: 'Krimi (sorozatok)', seeAll: '/browse/tvgenre/80' })
  })

  it('shows never pick up a movie\'s progress or availability; they get their own IMDb scores', async () => {
    const imdbTv = { forTmdb: vi.fn((ids: number[]) => new Map(ids.map((id) => [id, { imdbId: 'tt0944947', rating: 9.2, votes: 2400000 }]))) }
    const { app, progress, db } = setup(false, { imdbTv })
    progress.save({ tmdbId: 1399, position: 600, duration: 6000 })
    saveAvailability(db, 1399, 'tt1', { available: true, bestSeeders: 10 }, 1)
    const results = (await app.inject('/api/search?q=x')).json().results as { id: number; kind?: string; progress: unknown; availability: unknown; imdb: unknown }[]
    const show = results.find((r) => r.kind === 'show')!
    expect(show).toMatchObject({ id: 1399, progress: null, availability: null, imdb: { rating: 9.2, votes: 2400000 } })
    expect(imdbTv.forTmdb).toHaveBeenCalledWith([1399])
  })

  it('grid: tv lists and tv genres', async () => {
    const { app, tmdb } = setup()
    expect((await app.inject('/api/browse/grid/tvlist/top_rated?page=2')).json()).toMatchObject({ title: 'Legjobbra értékelt sorozatok', nextPage: 3 })
    expect(tmdb.tvList).toHaveBeenCalledWith('top_rated', 2)
    expect((await app.inject('/api/browse/grid/tvgenre/80')).json()).toMatchObject({ title: 'Krimi (sorozatok)' })
    expect((await app.inject('/api/browse/grid/tvlist/now_playing')).statusCode).toBe(404)
  })

  it('trailer for a show', async () => {
    const { app } = setup()
    expect((await app.inject('/api/browse/trailer/1399?kind=show')).json()).toEqual({ key: 'KPLWWIOCOOQ' })
  })
})
