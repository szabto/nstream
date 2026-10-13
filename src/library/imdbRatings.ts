import readline from 'node:readline'
import { Readable } from 'node:stream'
import zlib from 'node:zlib'
import type { Db } from '../db/index.ts'
import type { FetchLike } from '../ncore/client.ts'

export const IMDB_RATINGS_URL = 'https://datasets.imdbws.com/title.ratings.tsv.gz'
const MAX_AGE_MS = 24 * 3600_000
/** Titles with fewer votes say little and only bloat the table. */
const MIN_VOTES = 10
const BATCH = 5000

export interface ImdbRating {
  rating: number
  votes: number
}

export interface ImdbRatingsOptions {
  db: Db
  fetch?: FetchLike
  now?: () => number
}

/**
 * IMDb's official ratings dataset (free for personal use, refreshed daily): every title's
 * average rating and vote count, kept in SQLite and refreshed once a day.
 */
export class ImdbRatings {
  private readonly db: Db
  private readonly fetchFn: FetchLike
  private readonly now: () => number
  private running: Promise<boolean> | null = null

  constructor(opts: ImdbRatingsOptions) {
    this.db = opts.db
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init))
    this.now = opts.now ?? Date.now
  }

  /** Downloads and imports the dataset when the last import is over a day old. True if it imported. */
  refreshIfStale(): Promise<boolean> {
    if (!this.running) this.running = this.refresh().finally(() => { this.running = null })
    return this.running
  }

  many(imdbIds: string[]): Map<string, ImdbRating> {
    const out = new Map<string, ImdbRating>()
    const ids = [...new Set(imdbIds)]
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500)
      const rows = this.db
        .prepare(`SELECT tconst, rating, votes FROM imdb_ratings WHERE tconst IN (${chunk.map(() => '?').join(',')})`)
        .all(...chunk) as { tconst: string; rating: number; votes: number }[]
      for (const r of rows) out.set(r.tconst, { rating: r.rating, votes: r.votes })
    }
    return out
  }

  private async refresh(): Promise<boolean> {
    const meta = this.db.prepare('SELECT imported_at FROM imdb_meta WHERE id = 1').get() as { imported_at: number } | undefined
    if (meta && this.now() - meta.imported_at < MAX_AGE_MS) return false
    const res = await this.fetchFn(IMDB_RATINGS_URL, { headers: { 'user-agent': 'nstream' } })
    if (!res.ok || !res.body) throw new Error(`IMDb ratings download failed: HTTP ${res.status}`)

    // Stage in short synchronous batches, then swap in one synchronous transaction: nothing else
    // can interleave with a transaction that never awaits.
    this.db.exec('DELETE FROM imdb_ratings_stage')
    const insert = this.db.prepare('INSERT OR REPLACE INTO imdb_ratings_stage (tconst, rating, votes) VALUES (?, ?, ?)')
    let batch: [string, number, number][] = []
    const flush = () => {
      this.db.exec('BEGIN')
      for (const row of batch) insert.run(...row)
      this.db.exec('COMMIT')
      batch = []
    }
    const lines = readline.createInterface({ input: Readable.fromWeb(res.body as never).pipe(zlib.createGunzip()), crlfDelay: Infinity })
    for await (const line of lines) {
      const [id, rating, votes] = line.split('\t')
      const r = Number(rating)
      const v = Number(votes)
      if (!/^tt\d+$/.test(id) || !Number.isFinite(r) || !Number.isFinite(v) || v < MIN_VOTES) continue
      batch.push([id, r, v])
      if (batch.length >= BATCH) flush()
    }
    if (batch.length) flush()

    this.db.exec('BEGIN')
    try {
      this.db.exec('DELETE FROM imdb_ratings; INSERT INTO imdb_ratings SELECT * FROM imdb_ratings_stage; DELETE FROM imdb_ratings_stage')
      this.db.prepare('INSERT INTO imdb_meta (id, imported_at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET imported_at = excluded.imported_at').run(this.now())
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
    return true
  }
}
