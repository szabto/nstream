import type { FastifyInstance } from 'fastify'
import type { CacheEntry, CacheIndex } from '../playback/cacheIndex.ts'
import type { ActiveTorrent, PlaybackManager, SeedingTorrent } from '../playback/manager.ts'
import type { TmdbClient } from '../tmdb/client.ts'

const GB = 1024 ** 3

export interface CachedTorrent extends Omit<CacheEntry, 'path'> {
  title: string | null
  ratio: number
  active: boolean
}

export interface TorrentsPayload {
  active: (ActiveTorrent & { title: string | null }) | null
  seeding: (SeedingTorrent & { title: string | null })[]
  cached: CachedTorrent[]
  cache: { usedBytes: number; limitBytes: number }
  /** Global upload limit in kbit/s; 0 = unlimited. */
  uploadLimitKbps: number
}

export interface TorrentsDeps {
  manager: Pick<PlaybackManager, 'activeTorrent' | 'removeCached' | 'liveDiskUsage' | 'seedingTorrents' | 'setSeeding'>
  cache: Pick<CacheIndex, 'all'>
  getSettings: () => { cacheLimitGb: number; uploadLimitKbps?: number }
  tmdb: Pick<TmdbClient, 'details'>
}

const seedingSchema = {
  body: { type: 'object', required: ['enabled'], additionalProperties: false, properties: { enabled: { type: 'boolean' } } },
} as const

export function registerTorrentRoutes(app: FastifyInstance, deps: TorrentsDeps): void {
  const { manager, cache, getSettings, tmdb } = deps

  const titleFor = async (tmdbId: number | null): Promise<string | null> => {
    if (tmdbId === null) return null
    try {
      return (await tmdb.details(tmdbId)).title
    } catch {
      return null
    }
  }

  app.get('/api/torrents', async (): Promise<TorrentsPayload> => {
    const active = manager.activeTorrent()
    const seeding = manager.seedingTorrents()
    const entries = cache.all()
    // The open torrents' `cache_entries.bytes` rows are only written on end()/pause; while they
    // are open, use their live on-disk usage instead so the rows and the total aren't 0/stale.
    const live = new Map((await manager.liveDiskUsage()).map((u) => [u.torrentId, u.bytes]))
    const bytesFor = (e: CacheEntry): number => live.get(e.torrentId) ?? e.bytes

    const [activeTitle, seedingRows, cached] = await Promise.all([
      active ? titleFor(active.tmdbId) : Promise.resolve(null),
      Promise.all(seeding.map(async (t) => ({ ...t, title: await titleFor(t.tmdbId) }))),
      Promise.all(
        [...entries]
          // A rolling (memory-window) session leaves no files behind; its row only carries the
          // lifetime transfer totals, so it is not listed as cache.
          .filter((e) => bytesFor(e) > 0 || e.seeding || e.torrentId === active?.torrentId)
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
            active: e.torrentId === active?.torrentId,
          })),
      ),
    ])

    const settings = getSettings()
    return {
      active: active ? { ...active, title: activeTitle } : null,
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
