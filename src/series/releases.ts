import type { Db } from '../db/index.ts'
import { NcoreAuthError } from '../errors.ts'
import type { NcoreClient } from '../ncore/client.ts'
import { toRelease } from '../ncore/releaseParser.ts'
import { NCORE_SERIES_CATEGORIES } from '../ncore/types.ts'
import type { NcoreResult, Release } from '../ncore/types.ts'
import type { RankPrefs } from '../ncore/ranking.ts'
import { classifyRelease, episodeFiles } from './episodes.ts'
import type { ReleaseKind } from './episodes.ts'
import { rankCandidates } from './versions.ts'
import type { EpisodeVersion } from './versions.ts'

export interface ShowRef {
  id: number
  imdbId: string | null
  title: string
  originalTitle: string
}

export interface SeriesRelease {
  release: Release
  kind: ReleaseKind
  /** Seasons the name claims; null = unknown (all). */
  seasons: number[] | null
}

export interface SeriesReleaseOptions {
  db: Db
  ncore: Pick<NcoreClient, 'search' | 'downloadTorrent'>
  /** A .torrent's file list in torrent order (default: parse-torrent). */
  parseFiles?: (torrent: Buffer) => Promise<{ path: string; length: number }[]>
  now?: () => number
}

interface Row {
  json: string
  kind: ReleaseKind
  seasons: string | null
}

const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim()

/** A name-search hit belongs to the show when it starts with its (original or local) title. */
function sameShow(r: NcoreResult, show: ShowRef): boolean {
  if (show.imdbId && r.imdb_id) return r.imdb_id === show.imdbId
  const name = norm(r.release_name)
  return [show.originalTitle, show.title].some((t) => {
    const title = norm(t)
    return title.length > 0 && (name === title || name.startsWith(`${title} `))
  })
}

const toSeries = (row: Row): SeriesRelease => ({ release: JSON.parse(row.json) as Release, kind: row.kind, seasons: row.seasons ? (JSON.parse(row.seasons) as number[]) : null })

export class SeriesReleaseService {
  protected readonly db: Db
  protected readonly ncore: Pick<NcoreClient, 'search' | 'downloadTorrent'>
  protected readonly now: () => number
  protected readonly parseFiles: (torrent: Buffer) => Promise<{ path: string; length: number }[]>
  /** File-list reads in flight, so overlapping requests share one .torrent download. */
  private readonly reading = new Map<string, Promise<boolean>>()
  /** .torrent downloads run one at a time (gentle on nCore). */
  private downloadQueue: Promise<unknown> = Promise.resolve()
  /** Refreshes in flight per show, so overlapping page loads search nCore once. */
  private readonly refreshing = new Map<number, Promise<unknown>>()

  constructor(opts: SeriesReleaseOptions) {
    this.db = opts.db
    this.ncore = opts.ncore
    this.now = opts.now ?? Date.now
    this.parseFiles = opts.parseFiles ?? parseTorrentFiles
  }

  /** Searches nCore's series categories (IMDb id, else the name) and replaces the show's list. */
  async refresh(show: ShowRef): Promise<SeriesRelease[]> {
    let raw: NcoreResult[] = show.imdbId ? await this.ncore.search(show.imdbId, 'imdb', NCORE_SERIES_CATEGORIES) : []
    if (raw.length === 0) {
      const byName = await this.ncore.search(show.originalTitle || show.title, 'name', NCORE_SERIES_CATEGORIES)
      raw = byName.filter((r) => sameShow(r, show))
    }
    const now = this.now()
    this.db.exec('BEGIN')
    try {
      const ids = raw.map((r) => String(r.torrent_id))
      const keep = new Set(ids)
      const old = this.db.prepare('SELECT torrent_id FROM series_releases WHERE show_id = ?').all(show.id) as { torrent_id: string }[]
      const del = this.db.prepare('DELETE FROM series_releases WHERE torrent_id = ?')
      for (const o of old) if (!keep.has(o.torrent_id)) del.run(o.torrent_id)
      // Upsert: files_checked_at (the file list already read) survives a refresh.
      const upsert = this.db.prepare(
        `INSERT INTO series_releases (torrent_id, show_id, json, download_url, kind, seasons, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(torrent_id) DO UPDATE SET show_id = excluded.show_id, json = excluded.json, download_url = excluded.download_url,
           kind = excluded.kind, seasons = excluded.seasons, fetched_at = excluded.fetched_at`,
      )
      for (const r of raw) {
        const release = toRelease(r)
        const c = classifyRelease(r.release_name)
        upsert.run(release.torrentId, show.id, JSON.stringify(release), r.download_url, c.kind, c.seasons ? JSON.stringify(c.seasons) : null, now)
      }
      this.db.prepare('INSERT INTO series_fetch (show_id, fetched_at) VALUES (?, ?) ON CONFLICT(show_id) DO UPDATE SET fetched_at = excluded.fetched_at').run(show.id, now)
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
    return this.cached(show.id)
  }

  /** Refreshes when the show was never searched or its list is older than `maxAgeMs` (default 30 min). */
  async refreshIfStale(show: ShowRef, maxAgeMs = 30 * 60_000): Promise<void> {
    const row = this.db.prepare('SELECT fetched_at FROM series_fetch WHERE show_id = ?').get(show.id) as { fetched_at: number } | undefined
    if (row && this.now() - row.fetched_at < maxAgeMs) return
    let p = this.refreshing.get(show.id)
    if (!p) {
      p = this.refresh(show).finally(() => this.refreshing.delete(show.id))
      this.refreshing.set(show.id, p)
    }
    await p
  }

  cached(showId: number): SeriesRelease[] {
    const rows = this.db.prepare('SELECT json, kind, seasons FROM series_releases WHERE show_id = ? ORDER BY rowid').all(showId) as unknown as Row[]
    return rows.map(toSeries)
  }

  downloadUrl(torrentId: string): string | null {
    const row = this.db.prepare('SELECT download_url FROM series_releases WHERE torrent_id = ?').get(torrentId) as { download_url: string } | undefined
    return row?.download_url ?? null
  }

  find(torrentId: string): { showId: number; release: Release } | null {
    const row = this.db.prepare('SELECT show_id, json FROM series_releases WHERE torrent_id = ?').get(torrentId) as { show_id: number; json: string } | undefined
    return row ? { showId: row.show_id, release: JSON.parse(row.json) as Release } : null
  }
  /** Releases whose name hint covers `season` (unknown seasons = all). */
  candidates(showId: number, season: number): SeriesRelease[] {
    return this.cached(showId).filter((r) => r.seasons === null || r.seasons.includes(season))
  }

  /**
   * Reads a release's file list once (downloads its .torrent from nCore — not a tracker
   * download) and stores its episode → file map. A failure leaves it unread (retried next time).
   */
  readFiles(torrentId: string): Promise<boolean> {
    let p = this.reading.get(torrentId)
    if (!p) {
      p = this.readFilesNow(torrentId).finally(() => this.reading.delete(torrentId))
      this.reading.set(torrentId, p)
    }
    return p
  }

  private async readFilesNow(torrentId: string): Promise<boolean> {
    const row = this.db.prepare('SELECT download_url, files_checked_at FROM series_releases WHERE torrent_id = ?').get(torrentId) as { download_url: string; files_checked_at: number | null } | undefined
    if (!row) return false
    if (row.files_checked_at !== null) return true
    let files: { path: string; length: number }[]
    try {
      files = await this.parseFiles(await this.queued(() => this.ncore.downloadTorrent(row.download_url)))
    } catch (err) {
      // Login trouble must reach the user (re-login), not look like "no episodes".
      if (err instanceof NcoreAuthError) throw err
      return false
    }
    const eps = episodeFiles(files ?? [])
    this.db.exec('BEGIN')
    try {
      this.db.prepare('DELETE FROM series_files WHERE torrent_id = ?').run(torrentId)
      const ins = this.db.prepare('INSERT INTO series_files (torrent_id, file_index, season, number, size, path) VALUES (?, ?, ?, ?, ?, ?)')
      for (const e of eps) ins.run(torrentId, e.fileIndex, e.season, e.number, e.size, e.path)
      this.db.prepare('UPDATE series_releases SET files_checked_at = ? WHERE torrent_id = ?').run(this.now(), torrentId)
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
    return true
  }

  /** Runs `fn` after every earlier queued download has settled. */
  private queued<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.downloadQueue.then(fn, fn)
    this.downloadQueue = run.catch(() => {})
    return run
  }

  /** Reads the file lists of the season's best `limit` unread candidates, one at a time. */
  async prepareSeason(showId: number, season: number, prefs: RankPrefs, limit = 6): Promise<void> {
    const read = new Set((this.db.prepare('SELECT torrent_id FROM series_releases WHERE show_id = ? AND files_checked_at IS NOT NULL').all(showId) as { torrent_id: string }[]).map((r) => r.torrent_id))
    const todo = rankCandidates(this.candidates(showId, season), prefs).filter((r) => !read.has(r.release.torrentId)).slice(0, limit)
    for (const r of todo) await this.readFiles(r.release.torrentId)
  }

  /** Every release of the show whose file list has this episode (seeded or not), in list order. */
  versions(showId: number, season: number, number: number): EpisodeVersion[] {
    return this.seasonVersions(showId, season).get(number) ?? []
  }

  /** Episode number → its versions, for one season. */
  seasonVersions(showId: number, season: number): Map<number, EpisodeVersion[]> {
    const rows = this.db.prepare(
      `SELECT f.number, f.file_index, f.size, r.json, r.kind, r.seasons FROM series_files f JOIN series_releases r ON r.torrent_id = f.torrent_id
       WHERE r.show_id = ? AND f.season = ? ORDER BY r.rowid, f.number`,
    ).all(showId, season) as unknown as (Row & { number: number; file_index: number; size: number })[]
    const out = new Map<number, EpisodeVersion[]>()
    for (const row of rows) {
      const s = toSeries(row)
      const list = out.get(row.number) ?? []
      list.push({ release: s.release, kind: s.kind, fileIndex: row.file_index, sizeBytes: row.size })
      out.set(row.number, list)
    }
    return out
  }

  /** The file of (season, number) in a release, or null. */
  fileFor(torrentId: string, season: number, number: number): number | null {
    const row = this.db.prepare('SELECT file_index FROM series_files WHERE torrent_id = ? AND season = ? AND number = ?').get(torrentId, season, number) as { file_index: number } | undefined
    return row?.file_index ?? null
  }

}

/** parse-torrent's file list (torrent order — the order WebTorrent's `torrent.files` keeps). */
async function parseTorrentFiles(torrent: Buffer): Promise<{ path: string; length: number }[]> {
  const { default: parseTorrent } = await import('parse-torrent')
  const parsed = (await parseTorrent(torrent)) as { files?: { path: string; length: number }[] }
  return (parsed.files ?? []).map((f) => ({ path: f.path.replaceAll('\\', '/'), length: f.length }))
}
