import type { Db } from '../db/index.ts'
import { CacheFullError, NcoreAuthError, NotFoundError } from '../errors.ts'
import { errText } from '../log.ts'
import type { Release } from '../ncore/types.ts'
import { diskUsage } from './cacheIndex.ts'
import type { CacheIndex } from './cacheIndex.ts'
import { SEED_USER, downloadUser } from './torrentPool.ts'
import type { TorrentPool } from './torrentPool.ts'

/**
 * Background downloads (spec §16.2): `queued` → `active` → `complete` (then seeding); `paused`;
 * `error` (with a message; resumable).
 */
export type DownloadState = 'queued' | 'active' | 'paused' | 'complete' | 'error'

export interface DownloadRow {
  torrentId: string
  tmdbId: number
  name: string | null
  sizeBytes: number
  state: DownloadState
  error: string | null
  addedAt: number
  completedAt: number | null
  /** Video file progress 0..1 (last known; live while active). */
  progress: number
}

export interface DownloadInfo extends DownloadRow {
  downloadSpeed: number
  uploadSpeed: number
  peers: number
  /** Seconds left at the current speed; null when not downloading or stalled. */
  etaSec: number | null
  /** A transient failure (nCore / network) being retried: its message and when the next try is (ms). */
  lastError: string | null
  retryAt: number | null
  /** Active but held in a viewer's memory window: it reopens on disk when that playback ends. */
  waiting: boolean
}

/** What a movie card / the movie page shows ("⬇ 45%", "Downloaded"). */
export interface DownloadBadge {
  torrentId: string
  state: DownloadState
  progress: number
}

interface DbRow {
  torrent_id: string
  tmdb_id: number
  name: string | null
  size_bytes: number
  state: DownloadState
  error: string | null
  added_at: number
  completed_at: number | null
  progress: number
}

const COLUMNS = 'torrent_id, tmdb_id, name, size_bytes, state, error, added_at, completed_at, progress'

function fromDb(r: DbRow): DownloadRow {
  return {
    torrentId: r.torrent_id,
    tmdbId: r.tmdb_id,
    name: r.name,
    sizeBytes: r.size_bytes,
    state: r.state,
    error: r.error,
    addedAt: r.added_at,
    completedAt: r.completed_at,
    progress: r.progress,
  }
}

/** The latest download of each movie (several releases of one movie: the most recently added wins). */
export function downloadBadges(db: Db, tmdbIds: number[]): Map<number, DownloadBadge> {
  const out = new Map<number, DownloadBadge>()
  if (tmdbIds.length === 0) return out
  const rows = db
    .prepare(`SELECT tmdb_id, torrent_id, state, progress FROM downloads WHERE tmdb_id IN (${tmdbIds.map(() => '?').join(',')}) ORDER BY added_at ASC, rowid ASC`)
    .all(...tmdbIds) as { tmdb_id: number; torrent_id: string; state: DownloadState; progress: number }[]
  for (const r of rows) out.set(r.tmdb_id, { torrentId: r.torrent_id, state: r.state, progress: r.progress })
  return out
}

/** The `downloads` table. Queue order is `queue_seq` (set on add and on resume: a resumed one goes to the back). */
export class DownloadStore {
  private readonly db: Db
  private readonly now: () => number

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db
    this.now = now
  }

  all(): DownloadRow[] {
    return (this.db.prepare(`SELECT ${COLUMNS} FROM downloads ORDER BY added_at ASC, rowid ASC`).all() as unknown as DbRow[]).map(fromDb)
  }

  get(torrentId: string): DownloadRow | null {
    const r = this.db.prepare(`SELECT ${COLUMNS} FROM downloads WHERE torrent_id = ?`).get(torrentId) as DbRow | undefined
    return r ? fromDb(r) : null
  }

  /** Queued downloads, first in line first. */
  queued(): DownloadRow[] {
    return (this.db.prepare(`SELECT ${COLUMNS} FROM downloads WHERE state = 'queued' ORDER BY queue_seq ASC, rowid ASC`).all() as unknown as DbRow[]).map(fromDb)
  }

  insert(d: { torrentId: string; tmdbId: number; name: string | null; sizeBytes: number; state: DownloadState }): void {
    this.db
      .prepare(
        `INSERT INTO downloads (torrent_id, tmdb_id, name, size_bytes, state, added_at, progress, queue_seq)
         VALUES (?, ?, ?, ?, ?, ?, 0, (SELECT COALESCE(MAX(queue_seq), 0) + 1 FROM downloads))`,
      )
      .run(d.torrentId, d.tmdbId, d.name, d.sizeBytes, d.state, this.now())
  }

  update(torrentId: string, patch: { state?: DownloadState; error?: string | null; progress?: number; completedAt?: number | null }): void {
    const sets: string[] = []
    const params: (string | number | null)[] = []
    const col = { state: 'state', error: 'error', progress: 'progress', completedAt: 'completed_at' } as const
    for (const [k, c] of Object.entries(col) as [keyof typeof col, string][]) {
      if (patch[k] === undefined) continue
      sets.push(`${c} = ?`)
      params.push(patch[k] as string | number | null)
    }
    if (sets.length === 0) return
    this.db.prepare(`UPDATE downloads SET ${sets.join(', ')} WHERE torrent_id = ?`).run(...params, torrentId)
  }

  /** Back into the queue, behind everything queued so far. */
  requeue(torrentId: string): void {
    this.db
      .prepare(`UPDATE downloads SET state = 'queued', error = NULL, queue_seq = (SELECT COALESCE(MAX(queue_seq), 0) + 1 FROM downloads) WHERE torrent_id = ?`)
      .run(torrentId)
  }

  /** Returns false when there was no such download. */
  delete(torrentId: string): boolean {
    return Number(this.db.prepare('DELETE FROM downloads WHERE torrent_id = ?').run(torrentId).changes) > 0
  }
}

export interface DownloadQueueDeps {
  store: DownloadStore
  pool: TorrentPool
  cache: Pick<CacheIndex, 'all' | 'touch' | 'setSeeding'>
  /** The release as last listed (its movie, name, size); null for an unknown torrent id. */
  release: (torrentId: string) => { tmdbId: number; release: Release } | null
  /** The release's .torrent from nCore. */
  fetchTorrent: (torrentId: string) => Promise<Buffer>
  /**
   * Drops a pool user under the torrent's lock (already held): closes the torrent when it was the
   * last user, reopens a rolling one on disk when only background users remain (the manager's).
   */
  releaseUserLocked: (torrentId: string, user: string) => Promise<void>
  /** Deletes a torrent's files (refused while someone watches it); also forgets its download. */
  removeFiles: (torrentId: string) => Promise<'removed' | 'active' | 'not_found'>
  /** LRU-evicts plain cache entries down to the cache limit (never downloads / seeding / in use). */
  evict: () => Promise<void>
  getSettings: () => { cacheLimitGb: number; maxActiveDownloads?: number }
  now?: () => number
  onError?: (msg: string, err: unknown) => void
}

const GB = 1024 ** 3
/** How often tick() measures an open download's files (a dir walk) and enforces the cache limit. */
export const DISK_REFRESH_MS = 30_000
/** Transient failures retry after 30 s, doubling up to 10 min. */
export const RETRY_BASE_MS = 30_000
export const RETRY_MAX_MS = 10 * 60_000
const gb = (n: number) => `${(Math.max(0, n) / GB).toFixed(1)} GB`

/**
 * A failure retrying can't fix: the release is gone (not in the listing / nCore says not found) or
 * its torrent has no playable video. Anything else (nCore down, network, login, timeouts) is transient.
 */
export function isPermanentFailure(err: unknown): boolean {
  if (err instanceof NotFoundError) return true
  const msg = err instanceof Error ? err.message : String(err)
  return /no playable video/i.test(msg)
}

/**
 * Full downloads with no viewer. An active download holds the torrent in the pool under
 * `download:<id>` in full mode (shared with any viewer of the same release; a torrent a viewer
 * streams from memory is reopened on disk when the last viewer leaves). On completion the pool
 * user switches to seeding. State lives in SQLite; every open/close runs under the torrent's lock
 * and reconciles the pool with the stored state, so pause/resume/remove can't race an open.
 */
export class DownloadQueue {
  private readonly deps: DownloadQueueDeps
  private readonly now: () => number
  /** Lock-held work in flight (whenIdle()). */
  private readonly inflight = new Set<Promise<void>>()
  /** Active downloads waiting to retry after a transient failure (in memory: a restart retries at once). */
  private readonly retries = new Map<string, { attempts: number; retryAt: number; lastError: string; running?: boolean }>()
  /** When each open download's on-disk bytes were last measured. */
  private readonly measuredAt = new Map<string, number>()
  private ticking = false
  /**
   * nCore rejected the login: no download touches nCore (no retries, no promotions) until the user
   * resumes one — repeated failed logins risk a captcha / lockout of the account.
   */
  private authBlocked = false

  constructor(deps: DownloadQueueDeps) {
    this.deps = deps
    this.now = deps.now ?? Date.now
  }

  /**
   * Queues a release for a full download (started right away while a slot is free). Throws
   * NotFoundError for an unknown release and CacheFullError when it can't fit next to what the
   * cache already keeps (downloads, seeding and playing torrents).
   */
  add(req: { tmdbId: number; torrentId: string }): DownloadInfo | 'exists' | 'tmdb_mismatch' | 'size_unknown' {
    const { store } = this.deps
    if (store.get(req.torrentId)) return 'exists'
    const found = this.deps.release(req.torrentId)
    if (!found) throw new NotFoundError(`Unknown release ${req.torrentId}`)
    // The badge / movie page key: must be the movie the release was listed under.
    if (found.tmdbId !== req.tmdbId) return 'tmdb_mismatch'
    const release = found.release
    // Without a size the free-space check (and so the cache limit promise) means nothing.
    const size = release.sizeBytes
    if (!(typeof size === 'number' && size > 0)) return 'size_unknown'
    const free = this.freeBytes(req.torrentId)
    if (size > free) {
      throw new CacheFullError(
        `Not enough cache space: this release needs ${gb(size)}, only ${gb(free)} free (cache limit ${this.deps.getSettings().cacheLimitGb} GB; downloads, seeding and playing torrents are kept). Raise the cache limit in Settings or remove a download.`,
      )
    }
    store.insert({ torrentId: req.torrentId, tmdbId: req.tmdbId, name: release.name ?? null, sizeBytes: size, state: 'queued' })
    this.pump()
    return this.info(store.get(req.torrentId)!)
  }

  async pause(torrentId: string): Promise<'ok' | 'not_found' | 'invalid_state'> {
    const row = this.deps.store.get(torrentId)
    if (!row) return 'not_found'
    if (row.state !== 'active' && row.state !== 'queued') return 'invalid_state'
    this.deps.store.update(torrentId, { state: 'paused', progress: this.liveProgress(torrentId) ?? row.progress })
    this.retries.delete(torrentId)
    this.pump()
    if (row.state === 'active') await this.sync(torrentId)
    return 'ok'
  }

  async resume(torrentId: string): Promise<'ok' | 'not_found' | 'invalid_state'> {
    const row = this.deps.store.get(torrentId)
    if (!row) return 'not_found'
    if (row.state !== 'paused' && row.state !== 'error') return 'invalid_state'
    this.authBlocked = false // the user's call: try nCore again
    this.deps.store.requeue(torrentId)
    this.pump()
    return 'ok'
  }

  /**
   * Removes a download. With files: deletes them too — refused ('active') while someone watches
   * it. Without: only stops downloading (a complete one keeps seeding; partial files stay as
   * ordinary, evictable cache).
   */
  async remove(torrentId: string, files: boolean): Promise<'removed' | 'not_found' | 'active'> {
    if (!this.deps.store.get(torrentId)) return 'not_found'
    this.retries.delete(torrentId)
    if (files) {
      if ((await this.deps.removeFiles(torrentId)) === 'active') return 'active'
      this.deps.store.delete(torrentId) // a queued one never opened has no cache row
    } else {
      this.deps.store.delete(torrentId)
      await this.sync(torrentId)
    }
    this.pump()
    return 'removed'
  }

  /** Forgets a download whose files were deleted elsewhere (Torrents page). Returns whether there was one. */
  forget(torrentId: string): boolean {
    this.retries.delete(torrentId)
    this.measuredAt.delete(torrentId)
    return this.deps.store.delete(torrentId)
  }

  /** Every download (oldest first) with live stats for the open ones. */
  list(): DownloadInfo[] {
    return this.deps.store.all().map((r) => this.info(r))
  }

  /** Every download's torrent id (protected from LRU eviction and Clear cache). */
  ids(): Set<string> {
    return new Set(this.deps.store.all().map((r) => r.torrentId))
  }

  /** Starts queued downloads (FIFO) while fewer than `maxActiveDownloads` are active. */
  pump(): void {
    if (this.authBlocked) return
    const { store } = this.deps
    const max = this.deps.getSettings().maxActiveDownloads ?? 3
    let active = store.all().filter((r) => r.state === 'active').length
    for (const row of store.queued()) {
      if (active >= max) break
      store.update(row.torrentId, { state: 'active', error: null })
      active++
      void this.sync(row.torrentId)
    }
  }

  /**
   * Periodic: persists the progress of active downloads, completes finished ones, retries transient
   * failures that are due, and — every DISK_REFRESH_MS per open download — records its on-disk
   * bytes and LRU-evicts plain cache down to the limit (a download admitted next to evictable
   * cache must make that cache go as it grows). A tick still running (e.g. on a stuck torrent
   * lock) makes the next one a no-op.
   */
  async tick(): Promise<void> {
    if (this.ticking) return
    this.ticking = true
    try {
      const { store, pool, cache } = this.deps
      const now = this.now()
      let measured = false
      for (const row of store.all()) {
        if (row.state !== 'active') continue
        const id = row.torrentId
        const retry = this.retries.get(id)
        if (retry) {
          if (now >= retry.retryAt && !retry.running && !this.authBlocked) {
            retry.running = true // one attempt at a time, however long nCore takes
            void this.sync(id)
          }
          continue
        }
        const progress = this.liveProgress(id)
        if (progress === null) continue
        store.update(id, { progress })
        if (progress >= 1) {
          await pool.withLock(id, () => this.completeLocked(id))
          continue
        }
        const last = this.measuredAt.get(id)
        if (last === undefined || now - last >= DISK_REFRESH_MS) {
          // Under the lock: a delete of this download (files and row) can't interleave with the
          // dir walk and have its cache row re-created afterwards.
          const ok = await pool.withLock(id, async () => {
            const e = pool.get(id)
            if (!e || store.get(id)?.state !== 'active' || !pool.hasUser(id, downloadUser(id))) return false
            cache.touch(id, e.torrent.dir, await diskUsage(e.torrent.dir))
            return true
          })
          if (ok) {
            this.measuredAt.set(id, now)
            measured = true
          }
        }
      }
      for (const id of this.measuredAt.keys()) if (store.get(id)?.state !== 'active') this.measuredAt.delete(id)
      if (measured) await this.deps.evict()
      this.pump()
    } finally {
      this.ticking = false
    }
  }

  /** Server start: reopens active downloads and fills free slots from the queue. Never throws. */
  async restore(): Promise<void> {
    for (const row of this.deps.store.all()) if (row.state === 'active') void this.sync(row.torrentId)
    this.pump()
    await this.whenIdle()
  }

  /** Resolves once no open/close started by the queue is in flight. */
  async whenIdle(): Promise<void> {
    while (this.inflight.size > 0) await Promise.allSettled([...this.inflight])
  }

  /** Bytes a new download may use: the limit minus downloads (full size), seeding and in-use torrents. */
  private freeBytes(torrentId: string): number {
    const downloads = this.deps.store.all().filter((d) => d.torrentId !== torrentId)
    const ids = new Set(downloads.map((d) => d.torrentId))
    const inUse = this.deps.pool.inUse()
    let reserved = downloads.reduce((sum, d) => sum + d.sizeBytes, 0)
    for (const e of this.deps.cache.all()) {
      if (e.torrentId === torrentId || ids.has(e.torrentId)) continue
      if (e.seeding || inUse.has(e.torrentId)) reserved += e.bytes
    }
    return this.deps.getSettings().cacheLimitGb * GB - reserved
  }

  /** Progress of a download's torrent while it downloads to disk; null when not open in full mode. */
  private liveProgress(torrentId: string): number | null {
    const e = this.deps.pool.get(torrentId)
    if (!e || e.torrent.mode !== 'full' || !this.deps.pool.hasUser(torrentId, downloadUser(torrentId))) return null
    return e.torrent.stats().progress
  }

  private info(r: DownloadRow): DownloadInfo {
    const e = this.deps.pool.get(r.torrentId)
    const s = e?.torrent.stats()
    // Held by a viewer's memory window: its stats are the viewer's, not this download's.
    const waiting = r.state === 'active' && e?.torrent.mode === 'rolling'
    const progress = r.state === 'active' ? (this.liveProgress(r.torrentId) ?? r.progress) : r.progress
    const downloadSpeed = waiting ? 0 : (s?.downloadSpeed ?? 0)
    const retry = r.state === 'active' ? this.retries.get(r.torrentId) : undefined
    return {
      ...r,
      progress,
      downloadSpeed,
      uploadSpeed: waiting ? 0 : (s?.uploadSpeed ?? 0),
      peers: s?.peers ?? 0,
      waiting,
      etaSec: r.state === 'active' && !waiting && downloadSpeed > 0 && progress < 1 ? ((1 - progress) * r.sizeBytes) / downloadSpeed : null,
      lastError: retry?.lastError ?? null,
      retryAt: retry?.retryAt ?? null,
    }
  }

  /**
   * Brings the pool in line with the stored state, under the torrent's lock (tracked for
   * whenIdle()). Opening an active download can fail: permanently (release gone, no video) → `error`
   * and the next queued one starts; transiently (nCore / network) → it stays active, keeping its
   * slot (nothing else is promoted for it), and tick() retries it with backoff. Never rejects.
   */
  reconcile(torrentId: string): Promise<void> {
    return this.sync(torrentId)
  }

  private sync(torrentId: string): Promise<void> {
    const p = this.deps.pool
      .withLock(torrentId, () => this.syncLocked(torrentId))
      .catch((err: unknown) => {
        const row = this.deps.store.get(torrentId)
        const message = errText(err instanceof Error ? err.message : err)
        if (row?.state === 'active') {
          if (err instanceof NcoreAuthError) {
            this.authBlocked = true
            this.retries.delete(torrentId)
            this.deps.store.update(torrentId, { state: 'error', error: 'nCore login failed — check Settings' })
          } else if (isPermanentFailure(err)) {
            this.retries.delete(torrentId)
            this.deps.store.update(torrentId, { state: 'error', error: message })
            this.pump()
          } else {
            const attempts = (this.retries.get(torrentId)?.attempts ?? 0) + 1
            const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (attempts - 1))
            this.retries.set(torrentId, { attempts, retryAt: this.now() + delay, lastError: message })
          }
        }
        this.deps.onError?.(`download ${torrentId} failed`, err)
      })
    this.inflight.add(p)
    void p.finally(() => this.inflight.delete(p))
    return p
  }

  private async syncLocked(torrentId: string): Promise<void> {
    const { pool, store } = this.deps
    const user = downloadUser(torrentId)
    const row = store.get(torrentId)
    if (row?.state !== 'active') {
      if (pool.hasUser(torrentId, user)) await this.deps.releaseUserLocked(torrentId, user)
      return
    }
    pool.addUser(torrentId, user)
    try {
      const open = pool.get(torrentId)
      if (open) {
        // Someone streams it from the memory window: it is reopened on disk when they leave.
        if (open.torrent.mode === 'rolling' && !pool.hasReaders(torrentId)) await pool.reopen(torrentId, 'full')
      } else {
        await pool.open(torrentId, await this.deps.fetchTorrent(torrentId), 'full')
      }
    } catch (err) {
      await this.deps.releaseUserLocked(torrentId, user)
      throw err
    }
    this.retries.delete(torrentId)
    const t = pool.get(torrentId)!.torrent
    this.deps.cache.touch(torrentId, t.dir, await diskUsage(t.dir), { name: row.name ?? undefined, tmdbId: row.tmdbId, sizeBytes: row.sizeBytes })
  }

  /** Finished: seeds from now on (the pool user switches), state complete. Under the torrent's lock. */
  private async completeLocked(torrentId: string): Promise<void> {
    const { pool, store, cache } = this.deps
    if (store.get(torrentId)?.state !== 'active') return
    const e = pool.get(torrentId)
    if (!e || e.torrent.mode !== 'full' || e.torrent.stats().progress < 1) return
    pool.addUser(torrentId, SEED_USER)
    pool.removeUser(torrentId, downloadUser(torrentId))
    pool.flush(torrentId)
    cache.touch(torrentId, e.torrent.dir, await diskUsage(e.torrent.dir))
    cache.setSeeding(torrentId, true)
    store.update(torrentId, { state: 'complete', progress: 1, completedAt: this.now() })
  }
}
