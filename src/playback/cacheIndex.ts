import fs from 'node:fs'
import path from 'node:path'
import type { Db } from '../db/index.ts'

export interface CacheEntry {
  torrentId: string
  path: string
  bytes: number
  lastAccess: number
}

export function chooseEvictions(entries: CacheEntry[], limitBytes: number, active: Set<string>): CacheEntry[] {
  let total = entries.reduce((sum, e) => sum + e.bytes, 0)
  const out: CacheEntry[] = []
  for (const e of [...entries].sort((a, b) => a.lastAccess - b.lastAccess)) {
    if (total <= limitBytes) break
    if (active.has(e.torrentId)) continue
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

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db
    this.now = now
  }

  touch(torrentId: string, dir: string, bytes: number): void {
    this.db
      .prepare(
        `INSERT INTO cache_entries (torrent_id, path, bytes, last_access) VALUES (?, ?, ?, ?)
         ON CONFLICT(torrent_id) DO UPDATE SET path = excluded.path, bytes = excluded.bytes, last_access = excluded.last_access`,
      )
      .run(torrentId, dir, bytes, this.now())
  }

  all(): CacheEntry[] {
    const rows = this.db.prepare('SELECT torrent_id, path, bytes, last_access FROM cache_entries ORDER BY last_access ASC').all() as unknown as {
      torrent_id: string
      path: string
      bytes: number
      last_access: number
    }[]
    return rows.map((r) => ({ torrentId: r.torrent_id, path: r.path, bytes: r.bytes, lastAccess: r.last_access }))
  }

  evict(limitBytes: number, active: Set<string>): Promise<string[]> {
    return this.remove(chooseEvictions(this.all(), limitBytes, active))
  }

  clear(active: Set<string>): Promise<string[]> {
    return this.remove(this.all().filter((e) => !active.has(e.torrentId)))
  }

  private async remove(entries: CacheEntry[]): Promise<string[]> {
    for (const e of entries) {
      await fs.promises.rm(e.path, { recursive: true, force: true })
      this.db.prepare('DELETE FROM cache_entries WHERE torrent_id = ?').run(e.torrentId)
    }
    return entries.map((e) => e.torrentId)
  }
}
