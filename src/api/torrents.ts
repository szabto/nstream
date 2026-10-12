import type { FastifyInstance } from 'fastify'
import type { CacheEntry, CacheIndex } from '../playback/cacheIndex.ts'
import type { ActiveTorrent, PlaybackManager } from '../playback/manager.ts'
import type { TmdbClient } from '../tmdb/client.ts'

const GB = 1024 ** 3

export interface CachedTorrent extends Omit<CacheEntry, 'path'> {
  title: string | null
  ratio: number
  active: boolean
}

export interface TorrentsPayload {
  active: (ActiveTorrent & { title: string | null }) | null
  cached: CachedTorrent[]
  cache: { usedBytes: number; limitBytes: number }
}

export interface TorrentsDeps {
  manager: Pick<PlaybackManager, 'activeTorrent' | 'removeCached' | 'activeDiskUsage'>
  cache: Pick<CacheIndex, 'all'>
  getSettings: () => { cacheLimitGb: number }
  tmdb: Pick<TmdbClient, 'details'>
}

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
    const entries = cache.all()
    // The active torrent's `cache_entries.bytes` row is only written on end(); while it's
    // playing, use its live on-disk usage instead so the row and the total don't show 0/stale.
    const liveUsage = active ? await manager.activeDiskUsage() : null
    const bytesFor = (e: CacheEntry): number => (liveUsage && e.torrentId === liveUsage.torrentId ? liveUsage.bytes : e.bytes)

    const [activeTitle, cached] = await Promise.all([
      active ? titleFor(active.tmdbId) : Promise.resolve(null),
      Promise.all(
        [...entries]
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
            title: await titleFor(e.tmdbId),
            ratio: e.uploadedBytes / Math.max(e.downloadedBytes, 1),
            active: e.torrentId === active?.torrentId,
          })),
      ),
    ])

    return {
      active: active ? { ...active, title: activeTitle } : null,
      cached,
      cache: { usedBytes: entries.reduce((sum, e) => sum + bytesFor(e), 0), limitBytes: getSettings().cacheLimitGb * GB },
    }
  })

  app.delete<{ Params: { torrentId: string } }>('/api/torrents/:torrentId', async (req, reply) => {
    const result = await manager.removeCached(req.params.torrentId)
    if (result === 'active') return reply.code(409).send({ error: 'active' })
    if (result === 'not_found') return reply.code(404).send({ error: 'not_found' })
    return { ok: true }
  })
}
