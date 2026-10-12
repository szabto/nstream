import fs from 'node:fs'
import path from 'node:path'
import type { Db } from '../db/index.ts'

export interface CacheEntry {
  torrentId: string
  path: string
  bytes: number
  lastAccess: number
  name: string | null
  tmdbId: number | null
  sizeBytes: number
  downloadedBytes: number
  uploadedBytes: number
  /** Full-mode torrent that keeps seeding (restored on startup); never LRU-evicted. */
  seeding: boolean
}

export interface CacheEntryMeta {
  name?: string
  tmdbId?: number
  sizeBytes?: number
}

/**
 * What may not be deleted, checked live: `isProtected` is asked again right before each removal,
 * inside `lock(torrentId)` when given (the torrent pool's lock), so a start that claims an entry
 * while eviction runs is never deleted under it.
 */
export interface EvictionGuard {
  isProtected(torrentId: string): boolean
  lock?: <T>(torrentId: string, fn: () => Promise<T>) => Promise<T>
}

const guardOf = (p: Set<string> | EvictionGuard): EvictionGuard => (p instanceof Set ? { isProtected: (id) => p.has(id) } : p)

export function chooseEvictions(entries: CacheEntry[], limitBytes: number, active: Set<string>): CacheEntry[] {
  let total = entries.reduce((sum, e) => sum + e.bytes, 0)
  const out: CacheEntry[] = []
  for (const e of [...entries].sort((a, b) => a.lastAccess - b.lastAccess)) {
    if (total <= limitBytes) break
    if (active.has(e.torrentId) || e.seeding) continue
    out.push(e)
    total -= e.bytes
  }
  return out
}

/** Allocated bytes on disk; torrent payload files are sparse so `size` would overcount. */
export async function diskUsage(dir: string): Promise<number> {
  let total = 0
  let entries: fs.Dirent[]
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const e of entries) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) total += await diskUsage(p)
    else if (e.isFile()) total += (await fs.promises.stat(p)).blocks * 512
  }
  return total
}

export class CacheIndex {
  private readonly db: Db
  private readonly now: () => number
  private readonly torrentDir: string | null

  /**
   * `torrentDir`: where the engine keeps torrents (`<torrentDir>/<torrentId>`). When given, every
   * dir is derived from it and the stored `path` column is ignored (and rewritten at construction):
   * stored absolute paths go stale when app.db is copied to another host (Mac → NAS), and a
   * remove() against them would drop the row while the real files leak forever.
   */
  constructor(db: Db, now: () => number = Date.now, torrentDir: string | null = null) {
    this.db = db
    this.now = now
    this.torrentDir = torrentDir
    if (torrentDir) {
      const rows = this.db.prepare('SELECT torrent_id, path FROM cache_entries').all() as { torrent_id: string; path: string }[]
      const update = this.db.prepare('UPDATE cache_entries SET path = ? WHERE torrent_id = ?')
      for (const r of rows) {
        const dir = this.dirFor(r.torrent_id)
        if (dir && dir !== r.path) update.run(dir, r.torrent_id)
      }
    }
  }

  /** The torrent's dir on this host; null for an id that isn't a plain directory name (never rm'd). */
  private dirFor(torrentId: string, stored?: string): string | null {
    if (!this.torrentDir) return stored ?? null
    if (!torrentId || torrentId !== path.basename(torrentId) || torrentId === '.' || torrentId === '..') return null
    return path.join(this.torrentDir, torrentId)
  }

  /** Keeps existing name/tmdbId/sizeBytes when `meta` (or a field of it) is omitted. */
  touch(torrentId: string, dir: string, bytes: number, meta?: CacheEntryMeta): void {
    const now = this.now()
    const exists = this.db.prepare('SELECT 1 FROM cache_entries WHERE torrent_id = ?').get(torrentId)
    if (exists) {
      const sets = ['path = ?', 'bytes = ?', 'last_access = ?']
      const params: unknown[] = [this.dirFor(torrentId, dir) ?? dir, bytes, now]
      if (meta?.name !== undefined) {
        sets.push('name = ?')
        params.push(meta.name)
      }
      if (meta?.tmdbId !== undefined) {
        sets.push('tmdb_id = ?')
        params.push(meta.tmdbId)
      }
      if (meta?.sizeBytes !== undefined) {
        sets.push('size_bytes = ?')
        params.push(meta.sizeBytes)
      }
      params.push(torrentId)
      this.db.prepare(`UPDATE cache_entries SET ${sets.join(', ')} WHERE torrent_id = ?`).run(...(params as never[]))
      return
    }
    this.db
      .prepare(
        `INSERT INTO cache_entries (torrent_id, path, bytes, last_access, name, tmdb_id, size_bytes, downloaded_bytes, uploaded_bytes)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0)`,
      )
      .run(torrentId, this.dirFor(torrentId, dir) ?? dir, bytes, now, meta?.name ?? null, meta?.tmdbId ?? null, meta?.sizeBytes ?? 0)
  }

  /** Adds to the lifetime download/upload totals for a torrent (a no-op if the torrent is unknown). */
  addTransfer(torrentId: string, downloaded: number, uploaded: number): void {
    this.db
      .prepare('UPDATE cache_entries SET downloaded_bytes = downloaded_bytes + ?, uploaded_bytes = uploaded_bytes + ? WHERE torrent_id = ?')
      .run(downloaded, uploaded, torrentId)
  }

  /** Returns false if the torrent has no cache row. */
  setSeeding(torrentId: string, seeding: boolean): boolean {
    const r = this.db.prepare('UPDATE cache_entries SET seeding = ? WHERE torrent_id = ?').run(seeding ? 1 : 0, torrentId)
    return Number(r.changes) > 0
  }

  seedingIds(): string[] {
    return (this.db.prepare('SELECT torrent_id FROM cache_entries WHERE seeding = 1 ORDER BY last_access ASC').all() as { torrent_id: string }[]).map((r) => r.torrent_id)
  }

  all(): CacheEntry[] {
    const rows = this.db
      .prepare('SELECT torrent_id, path, bytes, last_access, name, tmdb_id, size_bytes, downloaded_bytes, uploaded_bytes, seeding FROM cache_entries ORDER BY last_access ASC')
      .all() as unknown as {
      torrent_id: string
      path: string
      bytes: number
      last_access: number
      name: string | null
      tmdb_id: number | null
      size_bytes: number
      downloaded_bytes: number
      uploaded_bytes: number
      seeding: number
    }[]
    return rows.map((r) => ({
      torrentId: r.torrent_id,
      path: this.dirFor(r.torrent_id, r.path) ?? r.path,
      bytes: r.bytes,
      lastAccess: r.last_access,
      name: r.name,
      tmdbId: r.tmdb_id,
      sizeBytes: r.size_bytes,
      downloadedBytes: r.downloaded_bytes,
      uploadedBytes: r.uploaded_bytes,
      seeding: r.seeding === 1,
    }))
  }

  evict(limitBytes: number, protect: Set<string> | EvictionGuard): Promise<string[]> {
    const guard = guardOf(protect)
    const entries = this.all()
    return this.removeAll(chooseEvictions(entries, limitBytes, new Set(entries.map((e) => e.torrentId).filter((id) => guard.isProtected(id)))), guard)
  }

  clear(protect: Set<string> | EvictionGuard): Promise<string[]> {
    const guard = guardOf(protect)
    return this.removeAll(this.all().filter((e) => !guard.isProtected(e.torrentId) && !e.seeding), guard)
  }

  /** Removes one torrent's cache dir + row. Returns false if the torrent is not cached. */
  async remove(torrentId: string): Promise<boolean> {
    const row = this.db.prepare('SELECT path FROM cache_entries WHERE torrent_id = ?').get(torrentId) as { path: string } | undefined
    if (!row) return false
    const dir = this.dirFor(torrentId, row.path)
    if (dir) await fs.promises.rm(dir, { recursive: true, force: true })
    this.db.prepare('DELETE FROM cache_entries WHERE torrent_id = ?').run(torrentId)
    return true
  }

  private async removeAll(entries: CacheEntry[], guard: EvictionGuard): Promise<string[]> {
    const removed: string[] = []
    for (const { torrentId } of entries) {
      // Re-checked live (the list is a snapshot): claimed or set seeding since → kept.
      const run = async () => {
        if (guard.isProtected(torrentId)) return false
        const row = this.db.prepare('SELECT seeding FROM cache_entries WHERE torrent_id = ?').get(torrentId) as { seeding: number } | undefined
        if (!row || row.seeding === 1) return false
        return this.remove(torrentId)
      }
      // Checked before the lock too: a start stuck under its torrent's lock is protected, so it can't stall eviction.
      if (guard.isProtected(torrentId)) continue
      if (await (guard.lock ? guard.lock(torrentId, run) : run())) removed.push(torrentId)
    }
    return removed
  }
}
