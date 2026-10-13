import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import Fastify from 'fastify'
import { openDb } from '../../src/db/index.ts'
import { ReleaseService } from '../../src/library/releases.ts'
import { ProgressStore } from '../../src/library/progress.ts'
import { registerMovieRoutes } from '../../src/api/movies.ts'
import { NcoreAuthError } from '../../src/errors.ts'
import { DownloadStore } from '../../src/playback/downloads.ts'
import type { NcoreResult } from '../../src/ncore/types.ts'

const fixture = JSON.parse(fs.readFileSync(new URL('../fixtures/ncore-search-matrix.json', import.meta.url), 'utf8')).results as NcoreResult[]
const details = { id: 603, title: 'Mátrix', originalTitle: 'The Matrix', year: 1999, overview: '', posterPath: null, backdropPath: null, rating: 8, genreIds: [], imdbId: 'tt0133093', runtime: 136, genres: [], cast: [], trailerKey: null }

function setup(search: () => Promise<NcoreResult[]>) {
  const db = openDb(':memory:')
  const releases = new ReleaseService(db, { search }, () => 7)
  const progress = new ProgressStore(db)
  const app = Fastify()
  app.setErrorHandler((err, _req, reply) => reply.code(err instanceof NcoreAuthError ? 401 : 500).send({ error: (err as unknown as Error).name }))
  const imdb = { forImdb: vi.fn((id: string | null) => (id ? { imdbId: id, rating: 8.7, votes: 2134567 } : null)), remember: vi.fn() }
  registerMovieRoutes(app, { tmdb: { details: vi.fn(async () => details) }, releases, progress, db, imdb, getPrefs: () => ({ lang: 'hu', maxResolution: '1080p', showAll: false }) })
  return { app, progress, db, imdb }
}

describe('movies API', () => {
  it('GET /api/movies/:id returns details with empty cached releases first', async () => {
    const { app } = setup(async () => fixture)
    const body = (await app.inject('/api/movies/603')).json()
    expect(body.movie.imdbId).toBe('tt0133093')
    expect(body.releases).toEqual({ groups: [], defaultTorrentId: null, fetchedAt: null })
    expect(body.progress).toBeNull()
    expect(body.availability).toBeNull()
    expect(body.download).toBeNull()
  })

  it('GET /api/movies/:id includes the movie\'s background download', async () => {
    const { app, db } = setup(async () => fixture)
    new DownloadStore(db, () => 1).insert({ torrentId: '42', tmdbId: 603, name: 'R', sizeBytes: 10, state: 'paused' })
    expect((await app.inject('/api/movies/603')).json().download).toEqual({ torrentId: '42', state: 'paused', progress: 0 })
  })

  it('GET /releases refreshes, groups and picks a default; never leaks passkeys', async () => {
    const { app } = setup(async () => fixture)
    const res = await app.inject('/api/movies/603/releases')
    const body = res.json()
    expect(body.groups.map((g: { resolution: string }) => g.resolution)).toEqual(['1080p', 'SD'])
    expect(body.defaultTorrentId).toBe('3951786')
    expect(body.fetchedAt).toBe(7)
    expect(res.body).not.toContain('key=')
    const again = (await app.inject('/api/movies/603')).json()
    expect(again.releases.groups).toHaveLength(2)
    expect(again.availability).toMatchObject({ available: true })
  })

  it('GET /releases returns cached data with refresh_failed on network errors', async () => {
    let fail = false
    const { app } = setup(async () => { if (fail) throw new Error('down'); return fixture })
    await app.inject('/api/movies/603/releases')
    fail = true
    const body = (await app.inject('/api/movies/603/releases')).json()
    expect(body.error).toBe('refresh_failed')
    expect(body.groups).toHaveLength(2)
  })

  it('GET /releases propagates nCore auth errors', async () => {
    const { app } = setup(async () => { throw new NcoreAuthError() })
    expect((await app.inject('/api/movies/603/releases')).statusCode).toBe(401)
  })

  it('POST /watched toggles watched state', async () => {
    const { app } = setup(async () => [])
    const res = await app.inject({ method: 'POST', url: '/api/movies/603/watched', payload: { watched: true } })
    expect(res.json()).toMatchObject({ tmdbId: 603, watched: true })
  })

  it('GET /api/movies/:id carries the IMDb score and remembers the TMDB→IMDb id', async () => {
    const { app, imdb } = setup(async () => [])
    const body = (await app.inject('/api/movies/603')).json()
    expect(body.imdb).toEqual({ rating: 8.7, votes: 2134567 })
    expect(imdb.remember).toHaveBeenCalledWith(603, 'tt0133093')
  })
})

