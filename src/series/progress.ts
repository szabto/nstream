import type { Db } from '../db/index.ts'
import { WATCHED_RATIO } from '../library/progress.ts'

export interface EpisodeKey {
  showId: number
  season: number
  number: number
}

export interface EpisodeProgress extends EpisodeKey {
  torrentId: string | null
  fileIndex: number | null
  position: number
  duration: number
  watched: boolean
  updatedAt: number
}

interface Row {
  show_id: number
  season: number
  number: number
  torrent_id: string | null
  file_index: number | null
  position_s: number
  duration_s: number
  watched: number
  updated_at: number
}

const toProgress = (r: Row): EpisodeProgress => ({
  showId: r.show_id, season: r.season, number: r.number, torrentId: r.torrent_id, fileIndex: r.file_index,
  position: r.position_s, duration: r.duration_s, watched: r.watched === 1, updatedAt: r.updated_at,
})

/** Per-episode progress (spec §4); movies keep the `progress` table. */
export class EpisodeProgressStore {
  private readonly db: Db
  private readonly now: () => number

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db
    this.now = now
  }

  get(k: EpisodeKey): EpisodeProgress | null {
    const row = this.db.prepare('SELECT * FROM episode_progress WHERE show_id = ? AND season = ? AND number = ?').get(k.showId, k.season, k.number) as Row | undefined
    return row ? toProgress(row) : null
  }

  save(p: EpisodeKey & { torrentId?: string | null; fileIndex?: number | null; position: number; duration: number }): EpisodeProgress {
    const prev = this.get(p)
    const watched = (prev?.watched ?? false) || (p.duration > 0 && p.position >= p.duration * WATCHED_RATIO)
    this.write({ ...p, torrentId: p.torrentId ?? prev?.torrentId ?? null, fileIndex: p.fileIndex ?? prev?.fileIndex ?? null, watched, updatedAt: this.now() })
    return this.get(p)!
  }

  setWatched(k: EpisodeKey, watched: boolean): EpisodeProgress {
    const prev = this.get(k)
    this.write({
      ...k, torrentId: prev?.torrentId ?? null, fileIndex: prev?.fileIndex ?? null,
      position: watched ? (prev?.position ?? 0) : 0, duration: prev?.duration ?? 0, watched,
      // Marking watched moves the show on (next-up after it); unwatching is a correction, not activity.
      updatedAt: watched ? this.now() : (prev?.updatedAt ?? 0),
    })
    return this.get(k)!
  }

  forSeason(showId: number, season: number): Map<number, EpisodeProgress> {
    const rows = this.db.prepare('SELECT * FROM episode_progress WHERE show_id = ? AND season = ?').all(showId, season) as unknown as Row[]
    return new Map(rows.map((r) => [r.number, toProgress(r)]))
  }

  /** Newest first. */
  forShow(showId: number): EpisodeProgress[] {
    const rows = this.db.prepare('SELECT * FROM episode_progress WHERE show_id = ? ORDER BY updated_at DESC').all(showId) as unknown as Row[]
    return rows.map(toProgress)
  }

  /** Season → number of watched episodes. */
  watchedCounts(showId: number): Map<number, number> {
    const rows = this.db.prepare('SELECT season, COUNT(*) AS n FROM episode_progress WHERE show_id = ? AND watched = 1 GROUP BY season').all(showId) as { season: number; n: number }[]
    return new Map(rows.map((r) => [r.season, r.n]))
  }

  /** Shows with recent activity, newest first (unwatch corrections, time 0, are not activity). */
  recentShows(limit = 20): { showId: number; updatedAt: number }[] {
    const rows = this.db.prepare('SELECT show_id, MAX(updated_at) AS at FROM episode_progress WHERE updated_at > 0 GROUP BY show_id ORDER BY at DESC LIMIT ?').all(limit) as { show_id: number; at: number }[]
    return rows.map((r) => ({ showId: r.show_id, updatedAt: r.at }))
  }

  private write(p: EpisodeProgress): void {
    this.db.prepare(
      `INSERT INTO episode_progress (show_id, season, number, torrent_id, file_index, position_s, duration_s, watched, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(show_id, season, number) DO UPDATE SET torrent_id = excluded.torrent_id, file_index = excluded.file_index,
         position_s = excluded.position_s, duration_s = excluded.duration_s, watched = excluded.watched, updated_at = excluded.updated_at`,
    ).run(p.showId, p.season, p.number, p.torrentId, p.fileIndex, p.position, p.duration, p.watched ? 1 : 0, p.updatedAt)
  }
}
