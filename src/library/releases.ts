import type { Db } from '../db/index.ts'
import type { NcoreClient } from '../ncore/client.ts'
import { availabilityOf } from '../ncore/ranking.ts'
import { parseReleaseName, toRelease } from '../ncore/releaseParser.ts'
import type { NcoreResult, Release } from '../ncore/types.ts'
import { saveAvailability } from './availability.ts'

export interface MovieRef {
  tmdbId: number
  imdbId: string | null
  title: string
  originalTitle: string
  year: number | null
}

export interface ReleaseSnapshot {
  releases: Release[]
  fetchedAt: number | null
}

export class ReleaseService {
  private readonly db: Db
  private readonly ncore: Pick<NcoreClient, 'search'>
  private readonly now: () => number

  constructor(db: Db, ncore: Pick<NcoreClient, 'search'>, now: () => number = Date.now) {
    this.db = db
    this.ncore = ncore
    this.now = now
  }

  cached(tmdbId: number): ReleaseSnapshot {
    const rows = this.db.prepare('SELECT json FROM releases WHERE tmdb_id = ?').all(tmdbId) as { json: string }[]
    const checked = this.db.prepare('SELECT checked_at FROM availability WHERE tmdb_id = ?').get(tmdbId) as { checked_at: number } | undefined
    return { releases: rows.map((r) => JSON.parse(r.json) as Release), fetchedAt: checked?.checked_at ?? null }
  }

  async refresh(movie: MovieRef): Promise<ReleaseSnapshot> {
    let raw: NcoreResult[] = movie.imdbId ? await this.ncore.search(movie.imdbId, 'imdb') : []
    if (raw.length === 0) {
      const byName = await this.ncore.search(movie.originalTitle || movie.title, 'name')
      raw = byName.filter((r) => {
        if (movie.imdbId && r.imdb_id) return r.imdb_id === movie.imdbId
        const y = parseReleaseName(r.release_name).year
        return movie.year === null || y === null || Math.abs(y - movie.year) <= 1
      })
    }

    const now = this.now()
    const releases = raw.map(toRelease)
    this.db.exec('BEGIN')
    try {
      this.db.prepare('DELETE FROM releases WHERE tmdb_id = ?').run(movie.tmdbId)
      const insert = this.db.prepare('INSERT OR REPLACE INTO releases (torrent_id, tmdb_id, json, download_url, fetched_at) VALUES (?, ?, ?, ?, ?)')
      raw.forEach((r, i) => insert.run(releases[i].torrentId, movie.tmdbId, JSON.stringify(releases[i]), r.download_url, now))
      saveAvailability(this.db, movie.tmdbId, movie.imdbId, availabilityOf(releases), now)
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
    return { releases, fetchedAt: now }
  }

  downloadUrl(torrentId: string): string | null {
    const row = this.db.prepare('SELECT download_url FROM releases WHERE torrent_id = ?').get(torrentId) as { download_url: string } | undefined
    return row?.download_url ?? null
  }

  find(torrentId: string): { tmdbId: number; release: Release } | null {
    const row = this.db.prepare('SELECT tmdb_id, json FROM releases WHERE torrent_id = ?').get(torrentId) as { tmdb_id: number; json: string } | undefined
    return row ? { tmdbId: row.tmdb_id, release: JSON.parse(row.json) as Release } : null
  }
}
