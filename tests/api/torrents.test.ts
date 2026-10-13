import { describe, it, expect, vi } from 'vitest'
import Fastify from 'fastify'
import { registerTorrentRoutes } from '../../src/api/torrents.ts'
import type { TorrentsDeps } from '../../src/api/torrents.ts'
import type { ActiveSession, LiveTorrent, SeedingTorrent } from '../../src/playback/manager.ts'
import type { CacheEntry } from '../../src/playback/cacheIndex.ts'
import type { MovieDetails } from '../../src/tmdb/client.ts'

function liveTorrent(overrides: Partial<LiveTorrent> = {}): LiveTorrent {
  return {
    torrentId: '42',
    tmdbId: 603,
    name: 'Movie.2020.1080p',
    sizeBytes: 9_000_000_000,
    peers: 3,
    downloadSpeed: 1000,
    uploadSpeed: 200,
    progress: 0.4,
    downloaded: 400,
    uploaded: 40,
    pieceMap: new Array(100).fill(0.4),
    lifetimeDownloaded: 400,
    lifetimeUploaded: 40,
    ratio: 0.1,
    durationSec: 6000,
    storage: { mode: 'rolling', memoryBytes: 100, memoryLimitBytes: 1000, spilledBytes: 0, window: { fromSec: 10, playheadSec: 70, toSec: 130, durationSec: 6000 } },
    seeding: false,
    viewers: 1,
    ...overrides,
  }
}

function session(overrides: Partial<ActiveSession> = {}): ActiveSession {
  return {
    sessionId: 's1',
    clientName: 'Samsung TV',
    tmdbId: 603,
    torrentId: '42',
    fileIndex: 0,
    episode: null,
    mode: 'direct',
    position: 70,
    duration: 6000,
    encoding: false,
    paused: false,
    segmentsDone: 0,
    window: { fromSec: 10, playheadSec: 70, toSec: 130, durationSec: 6000 },
    ...overrides,
  }
}

function cacheEntry(overrides: Partial<CacheEntry> = {}): CacheEntry {
  return {
    torrentId: '7',
    path: '/secret/data/torrents/7',
    bytes: 5000,
    lastAccess: 100,
    name: 'Other.Movie.720p',
    tmdbId: 11,
    sizeBytes: 5000,
    downloadedBytes: 1000,
    uploadedBytes: 250,
    seeding: false,
    ...overrides,
  }
}

function fakeDetails(id: number, title: string): MovieDetails {
  return {
    id,
    title,
    originalTitle: title,
    year: null,
    overview: '',
    posterPath: null,
    backdropPath: null,
    rating: 0,
    genreIds: [],
    imdbId: null,
    runtime: null,
    genres: [],
    cast: [],
    trailerKey: null,
  }
}

function setup(
  opts: {
    sessions?: ActiveSession[]
    live?: LiveTorrent[]
    cached?: CacheEntry[]
    removeResult?: 'removed' | 'active' | 'not_found'
    liveDiskUsage?: { torrentId: string; bytes: number }[]
    seeding?: SeedingTorrent[]
    seedingResult?: 'ok' | 'not_found'
  } = {},
) {
  const manager: TorrentsDeps['manager'] = {
    sessions: vi.fn(() => opts.sessions ?? []),
    liveTorrents: vi.fn(() => opts.live ?? []),
    removeCached: vi.fn(async () => opts.removeResult ?? 'removed'),
    liveDiskUsage: vi.fn(async () => opts.liveDiskUsage ?? []),
    seedingTorrents: vi.fn(() => opts.seeding ?? []),
    setSeeding: vi.fn(async () => opts.seedingResult ?? 'ok'),
  }
  const cache: TorrentsDeps['cache'] = { all: vi.fn(() => opts.cached ?? []) }
  const tmdb: TorrentsDeps['tmdb'] = {
    details: vi.fn(async (id: number) => {
      if (id === 999) throw new Error('tmdb down')
      return fakeDetails(id, `Title ${id}`)
    }),
  }
  const getSettings: TorrentsDeps['getSettings'] = () => ({ cacheLimitGb: 100, uploadLimitKbps: 0 })
  const app = Fastify()
  registerTorrentRoutes(app, { manager, cache, getSettings, tmdb })
  return { app, manager, cache, tmdb }
}

describe('torrents API', () => {
  it('GET /api/torrents: empty state', async () => {
    const { app } = setup()
    const body = (await app.inject('/api/torrents')).json()
    expect(body).toEqual({ sessions: [], torrents: [], seeding: [], cached: [], cache: { usedBytes: 0, limitBytes: 100 * 1024 ** 3 }, uploadLimitKbps: 0 })
  })

  it('GET /api/torrents: one entry per session, shared torrents with their viewer count, titles', async () => {
    const sessions = [session(), session({ sessionId: 's2', clientName: 'Chrome on Mac', mode: 'transcode', position: 1200 }), session({ sessionId: 's3', tmdbId: 11, torrentId: '7' })]
    const live = [liveTorrent({ viewers: 2 }), liveTorrent({ torrentId: '7', tmdbId: 11, viewers: 1 })]
    const { app } = setup({ sessions, live })
    const body = (await app.inject('/api/torrents')).json()
    expect(body.sessions).toEqual([
      { ...sessions[0], title: 'Title 603' },
      { ...sessions[1], title: 'Title 603' },
      { ...sessions[2], title: 'Title 11' },
    ])
    expect(body.torrents.map((t: LiveTorrent & { title: string }) => [t.torrentId, t.viewers, t.title])).toEqual([['42', 2, 'Title 603'], ['7', 1, 'Title 11']])
  })

  it('GET /api/torrents: cached shape, ratio math, title lookup, sorted by lastAccess desc, path never leaked; rows being played are active', async () => {
    const live = [liveTorrent()]
    const cached = [
      cacheEntry({ torrentId: '7', tmdbId: 11, downloadedBytes: 1000, uploadedBytes: 250, lastAccess: 50 }),
      cacheEntry({ torrentId: '42', tmdbId: 603, downloadedBytes: 400, uploadedBytes: 40, lastAccess: 200 }),
    ]
    const { app } = setup({ sessions: [session()], live, cached })
    const body = (await app.inject('/api/torrents')).json()

    expect(body.torrents[0]).toMatchObject({ torrentId: '42', tmdbId: 603, title: 'Title 603' })
    expect(Object.prototype.hasOwnProperty.call(body.torrents[0], 'path')).toBe(false)

    expect(body.cached.map((c: { torrentId: string }) => c.torrentId)).toEqual(['42', '7'])
    const row7 = body.cached.find((c: { torrentId: string }) => c.torrentId === '7')
    expect(row7.ratio).toBeCloseTo(0.25)
    expect(row7.title).toBe('Title 11')
    expect(row7.active).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(row7, 'path')).toBe(false)
    const row42 = body.cached.find((c: { torrentId: string }) => c.torrentId === '42')
    expect(row42.active).toBe(true)
  })

  it('GET /api/torrents: an episode session is not looked up as a movie (TV and movie ids overlap)', async () => {
    const { app, tmdb } = setup({ sessions: [session({ tmdbId: 1399, episode: { season: 1, number: 1 } })] })
    const body = (await app.inject('/api/torrents')).json()
    expect(body.sessions[0].title).toBeNull()
    expect(tmdb.details).not.toHaveBeenCalledWith(1399)
  })

  it('GET /api/torrents: title falls back to null on tmdb failure or a null tmdbId', async () => {
    const cached = [cacheEntry({ torrentId: 'a', tmdbId: 999 }), cacheEntry({ torrentId: 'b', tmdbId: null })]
    const { app } = setup({ cached })
    const body = (await app.inject('/api/torrents')).json()
    expect(body.cached.find((c: { torrentId: string }) => c.torrentId === 'a').title).toBeNull()
    expect(body.cached.find((c: { torrentId: string }) => c.torrentId === 'b').title).toBeNull()
  })

  it('GET /api/torrents: usedBytes sums cache bytes, limitBytes from settings', async () => {
    const cached = [cacheEntry({ torrentId: 'a', bytes: 1000 }), cacheEntry({ torrentId: 'b', bytes: 2000 })]
    const { app } = setup({ cached })
    const body = (await app.inject('/api/torrents')).json()
    expect(body.cache).toEqual({ usedBytes: 3000, limitBytes: 100 * 1024 ** 3 })
  })

  it('GET /api/torrents: uses live disk usage for the active torrent row and in usedBytes, not the stale cache_entries.bytes', async () => {
    const live = [liveTorrent({ torrentId: '42' })]
    const cached = [
      cacheEntry({ torrentId: '42', bytes: 0, lastAccess: 200 }), // stale: end() hasn't run yet, DB row still shows 0
      cacheEntry({ torrentId: '7', bytes: 2000, lastAccess: 50 }),
    ]
    const { app } = setup({ sessions: [session()], live, cached, liveDiskUsage: [{ torrentId: '42', bytes: 5000 }] })
    const body = (await app.inject('/api/torrents')).json()
    const row42 = body.cached.find((c: { torrentId: string }) => c.torrentId === '42')
    expect(row42.bytes).toBe(5000)
    const row7 = body.cached.find((c: { torrentId: string }) => c.torrentId === '7')
    expect(row7.bytes).toBe(2000)
    expect(body.cache.usedBytes).toBe(5000 + 2000)
  })

  it('GET /api/torrents: lists seeding torrents with titles; live disk usage applies to their rows', async () => {
    const seeding: SeedingTorrent[] = [
      { torrentId: '7', tmdbId: 11, name: 'Other', sizeBytes: 5000, progress: 1, peers: 2, downloadSpeed: 0, uploadSpeed: 300, lifetimeDownloaded: 5000, lifetimeUploaded: 2500, ratio: 0.5, active: false },
    ]
    const cached = [cacheEntry({ torrentId: '7', bytes: 10, seeding: true })]
    const { app } = setup({ seeding, cached, liveDiskUsage: [{ torrentId: '7', bytes: 4096 }] })
    const body = (await app.inject('/api/torrents')).json()
    expect(body.seeding).toEqual([{ ...seeding[0], title: 'Title 11' }])
    expect(body.cached[0]).toMatchObject({ torrentId: '7', seeding: true, bytes: 4096 })
  })

  it('GET /api/torrents: rows without files (rolling sessions) are not listed as cache, unless active or seeding', async () => {
    const cached = [
      cacheEntry({ torrentId: 'gone', bytes: 0 }),
      cacheEntry({ torrentId: 'seed', bytes: 0, seeding: true }),
      cacheEntry({ torrentId: 'disk', bytes: 10 }),
    ]
    const { app } = setup({ cached })
    const body = (await app.inject('/api/torrents')).json()
    expect(body.cached.map((c: { torrentId: string }) => c.torrentId).sort()).toEqual(['disk', 'seed'])
  })

  it('POST /api/torrents/:id/seeding pauses/resumes; 404 unknown; 400 on a bad body', async () => {
    const { app, manager } = setup()
    const ok = await app.inject({ method: 'POST', url: '/api/torrents/42/seeding', payload: { enabled: false } })
    expect(ok.statusCode).toBe(200)
    expect(manager.setSeeding).toHaveBeenCalledWith('42', false)
    expect((await app.inject({ method: 'POST', url: '/api/torrents/42/seeding', payload: {} })).statusCode).toBe(400)
    ;(manager.setSeeding as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('ncore down'))
    expect((await app.inject({ method: 'POST', url: '/api/torrents/42/seeding', payload: { enabled: true } })).statusCode).toBe(500)
    const { app: missing } = setup({ seedingResult: 'not_found' })
    expect((await missing.inject({ method: 'POST', url: '/api/torrents/x/seeding', payload: { enabled: true } })).statusCode).toBe(404)
  })

  it('DELETE /api/torrents/:id → ok, 409 when active, 404 when unknown', async () => {
    const { app: okApp, manager: okManager } = setup({ removeResult: 'removed' })
    const ok = await okApp.inject({ method: 'DELETE', url: '/api/torrents/42' })
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toEqual({ ok: true })
    expect(okManager.removeCached).toHaveBeenCalledWith('42')

    const { app: activeApp } = setup({ removeResult: 'active' })
    const activeRes = await activeApp.inject({ method: 'DELETE', url: '/api/torrents/42' })
    expect(activeRes.statusCode).toBe(409)
    expect(activeRes.json()).toEqual({ error: 'active' })

    const { app: missingApp } = setup({ removeResult: 'not_found' })
    const missingRes = await missingApp.inject({ method: 'DELETE', url: '/api/torrents/zzz' })
    expect(missingRes.statusCode).toBe(404)
    expect(missingRes.json()).toEqual({ error: 'not_found' })
  })
})
