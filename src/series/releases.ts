import type { Db } from '../db/index.ts'
import type { NcoreClient } from '../ncore/client.ts'
import { toRelease } from '../ncore/releaseParser.ts'
import { NCORE_SERIES_CATEGORIES } from '../ncore/types.ts'
import type { NcoreResult, Release } from '../ncore/types.ts'
import { classifyRelease } from './episodes.ts'
import type { ReleaseKind } from './episodes.ts'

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
    await this.refresh(show)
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
}

/** parse-torrent's file list (torrent order — the order WebTorrent's `torrent.files` keeps). */
async function parseTorrentFiles(torrent: Buffer): Promise<{ path: string; length: number }[]> {
  const { default: parseTorrent } = await import('parse-torrent')
  const parsed = (await parseTorrent(torrent)) as { files?: { path: string; length: number }[] }
  return (parsed.files ?? []).map((f) => ({ path: f.path.replaceAll('\\', '/'), length: f.length }))
}
