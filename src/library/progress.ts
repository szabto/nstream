import type { Db } from '../db/index.ts'

export const WATCHED_RATIO = 0.9

export interface Progress {
  tmdbId: number
  imdbId: string | null
  torrentId: string | null
  position: number
  duration: number
  watched: boolean
  updatedAt: number
}

export interface ProgressInput {
  tmdbId: number
  imdbId?: string | null
  torrentId?: string | null
  position: number
  duration: number
}

interface Row {
  tmdb_id: number
  imdb_id: string | null
  torrent_id: string | null
  position_s: number
  duration_s: number
  watched: number
  updated_at: number
}

const toProgress = (r: Row): Progress => ({
  tmdbId: r.tmdb_id,
  imdbId: r.imdb_id,
  torrentId: r.torrent_id,
  position: r.position_s,
  duration: r.duration_s,
  watched: r.watched === 1,
  updatedAt: r.updated_at,
})

export class ProgressStore {
  private readonly db: Db
  private readonly now: () => number

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db
    this.now = now
  }

  get(tmdbId: number): Progress | null {
    const row = this.db.prepare('SELECT * FROM progress WHERE tmdb_id = ?').get(tmdbId) as Row | undefined
    return row ? toProgress(row) : null
  }

  save(p: ProgressInput): Progress {
    const prev = this.get(p.tmdbId)
    const watched = (prev?.watched ?? false) || (p.duration > 0 && p.position >= p.duration * WATCHED_RATIO)
    this.write({
      tmdbId: p.tmdbId,
      imdbId: p.imdbId ?? prev?.imdbId ?? null,
      torrentId: p.torrentId ?? prev?.torrentId ?? null,
      position: p.position,
      duration: p.duration,
      watched,
      updatedAt: this.now(),
    })
    return this.get(p.tmdbId)!
  }

  setWatched(tmdbId: number, watched: boolean): Progress {
    const prev = this.get(tmdbId)
    this.write({
      tmdbId,
      imdbId: prev?.imdbId ?? null,
      torrentId: prev?.torrentId ?? null,
      position: watched ? (prev?.position ?? 0) : 0,
      duration: prev?.duration ?? 0,
      watched,
      updatedAt: this.now(),
    })
    return this.get(tmdbId)!
  }

  continueWatching(limit = 20): Progress[] {
    const rows = this.db
      .prepare('SELECT * FROM progress WHERE watched = 0 AND position_s >= 60 ORDER BY updated_at DESC LIMIT ?')
      .all(limit) as unknown as Row[]
    return rows.map(toProgress)
  }

  watched(limit = 40): Progress[] {
    const rows = this.db
      .prepare('SELECT * FROM progress WHERE watched = 1 ORDER BY updated_at DESC LIMIT ?')
      .all(limit) as unknown as Row[]
    return rows.map(toProgress)
  }

  many(tmdbIds: number[]): Map<number, Progress> {
    const out = new Map<number, Progress>()
    if (tmdbIds.length === 0) return out
    const rows = this.db
      .prepare(`SELECT * FROM progress WHERE tmdb_id IN (${tmdbIds.map(() => '?').join(',')})`)
      .all(...tmdbIds) as unknown as Row[]
    for (const r of rows) out.set(r.tmdb_id, toProgress(r))
    return out
  }

  private write(p: Progress): void {
    this.db
      .prepare(
        `INSERT INTO progress (tmdb_id, imdb_id, torrent_id, position_s, duration_s, watched, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tmdb_id) DO UPDATE SET imdb_id = excluded.imdb_id, torrent_id = excluded.torrent_id,
           position_s = excluded.position_s, duration_s = excluded.duration_s, watched = excluded.watched, updated_at = excluded.updated_at`,
      )
      .run(p.tmdbId, p.imdbId, p.torrentId, p.position, p.duration, p.watched ? 1 : 0, p.updatedAt)
  }
}
