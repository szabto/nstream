import type { Db } from '../db/index.ts'
import type { ImdbRating, ImdbRatings } from './imdbRatings.ts'

export interface ImdbScore extends ImdbRating {
  imdbId: string
}

export interface ImdbScoresOptions {
  db: Db
  ratings: Pick<ImdbRatings, 'many'>
  /** TMDB details (cached by the TMDB client) — the only place a movie's IMDb id comes from. */
  details: (tmdbId: number) => Promise<{ imdbId: string | null }>
  /** TMDB lookups running at once while filling in unknown movies. */
  concurrency?: number
  now?: () => number
  /** Which TMDB→IMDb table: movies and TV have separate id spaces. */
  table?: 'tmdb_imdb' | 'tmdb_tv_imdb'
}

/**
 * IMDb rating + votes for TMDB movies. TMDB lists carry no IMDb id, so unknown movies are
 * resolved in the background (gently) and remembered; cards get their score once it's known.
 */
export class ImdbScores {
  private readonly opts: ImdbScoresOptions
  private readonly table: string
  private readonly queue: number[] = []
  private readonly queued = new Set<number>()
  private active = 0
  private waiters: (() => void)[] = []

  constructor(opts: ImdbScoresOptions) {
    this.opts = opts
    this.table = opts.table ?? 'tmdb_imdb'
  }

  /** Scores for the movies whose IMDb id is known (unknown ones are queued for lookup). */
  forTmdb(tmdbIds: number[]): Map<number, ImdbScore> {
    const ids = [...new Set(tmdbIds)]
    const known = new Map<number, string | null>()
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500)
      const rows = this.opts.db
        .prepare(`SELECT tmdb_id, imdb_id FROM ${this.table} WHERE tmdb_id IN (${chunk.map(() => '?').join(',')})`)
        .all(...chunk) as { tmdb_id: number; imdb_id: string | null }[]
      for (const r of rows) known.set(r.tmdb_id, r.imdb_id)
    }
    for (const id of ids) if (!known.has(id)) this.enqueue(id)
    const ratings = this.opts.ratings.many([...known.values()].filter((v): v is string => !!v))
    const out = new Map<number, ImdbScore>()
    for (const [tmdbId, imdbId] of known) {
      const r = imdbId ? ratings.get(imdbId) : undefined
      if (imdbId && r) out.set(tmdbId, { imdbId, ...r })
    }
    return out
  }

  forImdb(imdbId: string | null): ImdbScore | null {
    if (!imdbId) return null
    const r = this.opts.ratings.many([imdbId]).get(imdbId)
    return r ? { imdbId, ...r } : null
  }

  /** Records a mapping learned elsewhere (e.g. a movie page's details). */
  remember(tmdbId: number, imdbId: string | null): void {
    this.opts.db
      .prepare(`INSERT INTO ${this.table} (tmdb_id, imdb_id, fetched_at) VALUES (?, ?, ?) ON CONFLICT(tmdb_id) DO UPDATE SET imdb_id = excluded.imdb_id, fetched_at = excluded.fetched_at`)
      .run(tmdbId, imdbId, (this.opts.now ?? Date.now)())
  }

  /** Resolves once the background queue is empty (tests). */
  idle(): Promise<void> {
    if (this.active === 0 && this.queue.length === 0) return Promise.resolve()
    return new Promise((resolve) => this.waiters.push(resolve))
  }

  private enqueue(tmdbId: number): void {
    if (this.queued.has(tmdbId)) return
    this.queued.add(tmdbId)
    this.queue.push(tmdbId)
    this.pump()
  }

  private pump(): void {
    while (this.active < (this.opts.concurrency ?? 4) && this.queue.length) {
      const id = this.queue.shift()!
      this.active++
      this.opts
        .details(id)
        .then((d) => this.remember(id, d.imdbId))
        .catch(() => {}) // TMDB hiccup: not remembered, so the next request retries it
        .finally(() => {
          this.active--
          this.queued.delete(id)
          this.pump()
          if (this.active === 0 && this.queue.length === 0) for (const w of this.waiters.splice(0)) w()
        })
    }
  }
}
