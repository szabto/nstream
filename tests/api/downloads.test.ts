import { describe, it, expect, vi } from 'vitest'
import Fastify from 'fastify'
import { registerErrorHandler } from '../../src/app.ts'
import { registerDownloadRoutes } from '../../src/api/downloads.ts'
import type { DownloadsDeps } from '../../src/api/downloads.ts'
import { CacheFullError, NotFoundError } from '../../src/errors.ts'
import type { DownloadInfo } from '../../src/playback/downloads.ts'
import type { MovieDetails } from '../../src/tmdb/client.ts'

const item = (over: Partial<DownloadInfo> = {}): DownloadInfo => ({
  torrentId: '42',
  tmdbId: 603,
  name: 'Matrix.1999.1080p',
  sizeBytes: 8e9,
  state: 'active',
  error: null,
  addedAt: 1,
  completedAt: null,
  progress: 0.45,
  downloadSpeed: 1000,
  uploadSpeed: 10,
  peers: 4,
  etaSec: 100,
  lastError: null,
  retryAt: null,
  waiting: false,
  ...over,
})

function setup() {
  const downloads = {
    list: vi.fn(() => [item()]),
    add: vi.fn((req: { tmdbId: number; torrentId: string }): DownloadInfo | 'exists' | 'tmdb_mismatch' | 'size_unknown' => {
      if (req.torrentId === 'dup') return 'exists'
      if (req.torrentId === 'other') return 'tmdb_mismatch'
      if (req.torrentId === 'nosize') return 'size_unknown'
      if (req.torrentId === 'big') throw new CacheFullError('This release needs 50.0 GB but only 10.0 GB of the cache is free.')
      if (req.torrentId === 'nope') throw new NotFoundError('Unknown release nope')
      return item({ torrentId: req.torrentId, state: 'queued' })
    }),
    pause: vi.fn(async (id: string) => (id === 'nope' ? 'not_found' : id === 'done' ? 'invalid_state' : 'ok') as 'ok'),
    resume: vi.fn(async () => 'ok' as const),
    remove: vi.fn(async (id: string, files: boolean) => (id === 'watched' && files ? 'active' : id === 'nope' ? 'not_found' : 'removed') as 'removed'),
  }
  const tmdb = { details: vi.fn(async (id: number) => ({ id, title: 'The Matrix' }) as MovieDetails) }
  const app = Fastify()
  registerErrorHandler(app)
  registerDownloadRoutes(app, { downloads, tmdb } as unknown as DownloadsDeps)
  return { app, downloads }
}

describe('downloads API', () => {
  it('GET /api/downloads lists downloads with their movie title', async () => {
    const { app } = setup()
    const res = await app.inject('/api/downloads')
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual([{ ...item(), title: 'The Matrix' }])
  })

  it('POST /api/downloads validates, queues; 409 exists; 507 cache_full; 404 unknown release', async () => {
    const { app, downloads } = setup()
    const ok = await app.inject({ method: 'POST', url: '/api/downloads', payload: { tmdbId: 603, torrentId: '7' } })
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toMatchObject({ torrentId: '7', state: 'queued' })
    expect(downloads.add).toHaveBeenCalledWith({ tmdbId: 603, torrentId: '7' })
    expect((await app.inject({ method: 'POST', url: '/api/downloads', payload: { tmdbId: 'x', torrentId: '7' } })).statusCode).toBe(400)
    expect((await app.inject({ method: 'POST', url: '/api/downloads', payload: { torrentId: '7' } })).statusCode).toBe(400)
    const dup = await app.inject({ method: 'POST', url: '/api/downloads', payload: { tmdbId: 603, torrentId: 'dup' } })
    expect(dup.statusCode).toBe(409)
    expect(dup.json()).toMatchObject({ error: 'exists' })
    const big = await app.inject({ method: 'POST', url: '/api/downloads', payload: { tmdbId: 603, torrentId: 'big' } })
    expect(big.statusCode).toBe(507)
    expect(big.json()).toEqual({ error: 'cache_full', message: 'This release needs 50.0 GB but only 10.0 GB of the cache is free.' })
    expect((await app.inject({ method: 'POST', url: '/api/downloads', payload: { tmdbId: 603, torrentId: 'nope' } })).statusCode).toBe(404)
    const other = await app.inject({ method: 'POST', url: '/api/downloads', payload: { tmdbId: 603, torrentId: 'other' } })
    expect([other.statusCode, other.json().error]).toEqual([400, 'tmdb_mismatch'])
    const nosize = await app.inject({ method: 'POST', url: '/api/downloads', payload: { tmdbId: 603, torrentId: 'nosize' } })
    expect([nosize.statusCode, nosize.json().error]).toEqual([409, 'size_unknown'])
  })

  it('pause / resume', async () => {
    const { app, downloads } = setup()
    expect((await app.inject({ method: 'POST', url: '/api/downloads/42/pause' })).json()).toEqual({ ok: true })
    expect(downloads.pause).toHaveBeenCalledWith('42')
    expect((await app.inject({ method: 'POST', url: '/api/downloads/42/resume' })).json()).toEqual({ ok: true })
    expect(downloads.resume).toHaveBeenCalledWith('42')
    expect((await app.inject({ method: 'POST', url: '/api/downloads/nope/pause' })).statusCode).toBe(404)
    const bad = await app.inject({ method: 'POST', url: '/api/downloads/done/pause' })
    expect(bad.statusCode).toBe(409)
    expect(bad.json()).toMatchObject({ error: 'invalid_state' })
  })

  it('DELETE /api/downloads/:id?files=true|false (default false); a watched one with files → 409 active', async () => {
    const { app, downloads } = setup()
    expect((await app.inject({ method: 'DELETE', url: '/api/downloads/42' })).json()).toEqual({ ok: true })
    expect(downloads.remove).toHaveBeenLastCalledWith('42', false)
    await app.inject({ method: 'DELETE', url: '/api/downloads/42?files=true' })
    expect(downloads.remove).toHaveBeenLastCalledWith('42', true)
    const active = await app.inject({ method: 'DELETE', url: '/api/downloads/watched?files=true' })
    expect(active.statusCode).toBe(409)
    expect(active.json()).toMatchObject({ error: 'active' })
    expect((await app.inject({ method: 'DELETE', url: '/api/downloads/nope' })).statusCode).toBe(404)
    expect((await app.inject({ method: 'DELETE', url: '/api/downloads/42?files=maybe' })).statusCode).toBe(400)
  })
})
