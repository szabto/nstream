import type { FastifyInstance } from 'fastify'
import type { CacheEntry, CacheIndex } from '../playback/cacheIndex.ts'
import type { ActiveSession, LiveTorrent, PlaybackManager, SeedingTorrent } from '../playback/manager.ts'
import type { TmdbClient } from '../tmdb/client.ts'

const GB = 1024 ** 3

export interface CachedTorrent extends Omit<CacheEntry, 'path'> {
  title: string | null
  ratio: number
  active: boolean
}

/**
 * GET /api/torrents.
 * - `sessions`: one entry per live playback session (client name, movie, mode, position).
 * - `torrents`: live stats of every torrent being played, with how many sessions (`viewers`) share it.
 * - `seeding`: full-mode torrents kept open to seed (`active` when also being played).
 * - `cached`: the disk cache (rows without files — rolling sessions — only while played or seeding).
 */
export interface TorrentsPayload {
  sessions: (ActiveSession & { title: string | null })[]
  torrents: (LiveTorrent & { title: string | null })[]
  seeding: (SeedingTorrent & { title: string | null })[]
  cached: CachedTorrent[]
  cache: { usedBytes: number; limitBytes: number }
  /** Global upload limit in kbit/s; 0 = unlimited. */
  uploadLimitKbps: number
}

export interface TorrentsDeps {
  manager: Pick<PlaybackManager, 'sessions' | 'liveTorrents' | 'removeCached' | 'liveDiskUsage' | 'seedingTorrents' | 'setSeeding'>
  cache: Pick<CacheIndex, 'all'>
  getSettings: () => { cacheLimitGb: number; uploadLimitKbps?: number }
  tmdb: Pick<TmdbClient, 'details'>
}

const seedingSchema = {
  body: { type: 'object', required: ['enabled'], additionalProperties: false, properties: { enabled: { type: 'boolean' } } },
} as const

export function registerTorrentRoutes(app: FastifyInstance, deps: TorrentsDeps): void {
  const { manager, cache, getSettings, tmdb } = deps

  app.get('/api/torrents', async (): Promise<TorrentsPayload> => {
    // One lookup per movie per request (several sessions / rows usually share one).
    const titles = new Map<number, Promise<string | null>>()
    const titleFor = (tmdbId: number | null): Promise<string | null> => {
      if (tmdbId === null) return Promise.resolve(null)
      let t = titles.get(tmdbId)
      if (!t) {
        t = tmdb.details(tmdbId).then((d) => d.title, () => null)
        titles.set(tmdbId, t)
      }
      return t
    }
    const sessions = manager.sessions()
    const liveTorrents = manager.liveTorrents()
    const playing = new Set(liveTorrents.map((t) => t.torrentId))
    const seeding = manager.seedingTorrents()
    const entries = cache.all()
    // The open torrents' `cache_entries.bytes` rows are only written on end()/pause; while they
    // are open, use their live on-disk usage instead so the rows and the total aren't 0/stale.
    const live = new Map((await manager.liveDiskUsage()).map((u) => [u.torrentId, u.bytes]))
    const bytesFor = (e: CacheEntry): number => live.get(e.torrentId) ?? e.bytes

    const [sessionRows, torrentRows, seedingRows, cached] = await Promise.all([
      // An episode session carries a TV id: not a movie to look up (the release name shows instead).
      Promise.all(sessions.map(async (x) => ({ ...x, title: await titleFor(x.episode ? null : x.tmdbId) }))),
      Promise.all(liveTorrents.map(async (t) => ({ ...t, title: await titleFor(t.tmdbId) }))),
      Promise.all(seeding.map(async (t) => ({ ...t, title: await titleFor(t.tmdbId) }))),
      Promise.all(
        [...entries]
          // A rolling (memory-window) session leaves no files behind; its row only carries the
          // lifetime transfer totals, so it is not listed as cache.
          .filter((e) => bytesFor(e) > 0 || e.seeding || playing.has(e.torrentId))
          .sort((a, b) => b.lastAccess - a.lastAccess)
          .map(async (e): Promise<CachedTorrent> => ({
            torrentId: e.torrentId,
            bytes: bytesFor(e),
            lastAccess: e.lastAccess,
            name: e.name,
            tmdbId: e.tmdbId,
            sizeBytes: e.sizeBytes,
            downloadedBytes: e.downloadedBytes,
            uploadedBytes: e.uploadedBytes,
            seeding: e.seeding,
            title: await titleFor(e.tmdbId),
            ratio: e.uploadedBytes / Math.max(e.downloadedBytes, 1),
            active: playing.has(e.torrentId),
          })),
      ),
    ])

    const settings = getSettings()
    return {
      sessions: sessionRows,
      torrents: torrentRows,
      seeding: seedingRows,
      cached,
      cache: { usedBytes: entries.reduce((sum, e) => sum + bytesFor(e), 0), limitBytes: settings.cacheLimitGb * GB },
      uploadLimitKbps: settings.uploadLimitKbps ?? 0,
    }
  })

  // Pause (enabled: false) or resume (enabled: true) seeding a cached torrent.
  app.post<{ Params: { torrentId: string }; Body: { enabled: boolean } }>('/api/torrents/:torrentId/seeding', { schema: seedingSchema }, async (req, reply) => {
    const result = await manager.setSeeding(req.params.torrentId, req.body.enabled)
    if (result === 'not_found') return reply.code(404).send({ error: 'not_found' })
    return { ok: true }
  })

  app.delete<{ Params: { torrentId: string } }>('/api/torrents/:torrentId', async (req, reply) => {
    const result = await manager.removeCached(req.params.torrentId)
    if (result === 'active') return reply.code(409).send({ error: 'active' })
    if (result === 'not_found') return reply.code(404).send({ error: 'not_found' })
    return { ok: true }
  })
}
