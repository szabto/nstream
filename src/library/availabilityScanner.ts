import type { Db } from '../db/index.ts'
import { NcoreAuthError } from '../errors.ts'
import type { SeriesReleaseService } from '../series/releases.ts'
import type { TmdbClient } from '../tmdb/client.ts'
import { getAvailability } from './availability.ts'
import type { ReleaseService } from './releases.ts'

export type MediaKind = 'movie' | 'show'

export interface MediaKey {
  kind: MediaKind
  id: number
}

export interface KnownAvailability {
  available: boolean
  bestSeeders: number
  checkedAt: number
}

export interface ScannerDeps {
  db: Db
  tmdb: Pick<TmdbClient, 'details' | 'showDetails'>
  releases: Pick<ReleaseService, 'refresh'>
  series: Pick<SeriesReleaseService, 'refreshIfStale'>
  log?: { warn: (obj: object, msg: string) => void }
  /** Re-check results older than this (default 12 h). */
  maxAgeMs?: number
  /** Pause between nCore lookups (default 400 ms). */
  gapMs?: number
  now?: () => number
}

const MAX_QUEUE = 400

const keyOf = (k: MediaKey) => `${k.kind}:${k.id}`

/**
 * Background nCore availability checks for titles seen in lists, so "Only available" can filter
 * what hasn't been opened yet. One lookup at a time; the most recently requested titles go first.
 */
export class AvailabilityScanner {
  private readonly d: ScannerDeps
  private readonly maxAgeMs: number
  private readonly gapMs: number
  private readonly now: () => number
  /** Insertion order = request order; the newest is taken first. */
  private readonly queue = new Map<string, MediaKey>()
  private running = false
  private pausedUntil = 0

  constructor(deps: ScannerDeps) {
    this.d = deps
    this.maxAgeMs = deps.maxAgeMs ?? 12 * 3600_000
    this.gapMs = deps.gapMs ?? 400
    this.now = deps.now ?? Date.now
  }

  /** Known results (fresh or stale) per `kind:id`; anything missing or stale is queued for a check. */
  lookup(keys: MediaKey[]): { known: Record<string, KnownAvailability>; pending: number } {
    const known = this.known(keys)
    const now = this.now()
    for (const k of keys) {
      const hit = known[keyOf(k)]
      if (!hit || now - hit.checkedAt > this.maxAgeMs) this.enqueue(k)
    }
    this.kick()
    return { known, pending: this.queue.size }
  }

  known(keys: MediaKey[]): Record<string, KnownAvailability> {
    const out: Record<string, KnownAvailability> = {}
    const movies = getAvailability(this.d.db, keys.filter((k) => k.kind === 'movie').map((k) => k.id))
    for (const [id, a] of movies) out[`movie:${id}`] = a
    for (const [id, a] of this.showAvailability(keys.filter((k) => k.kind === 'show').map((k) => k.id))) out[`show:${id}`] = a
    return out
  }

  /** Shows: best seeders over their cached nCore series releases, as of the last search. */
  private showAvailability(ids: number[]): Map<number, KnownAvailability> {
    const out = new Map<number, KnownAvailability>()
    if (ids.length === 0) return out
    const marks = ids.map(() => '?').join(',')
    const rows = this.d.db
      .prepare(
        `SELECT f.show_id AS id, f.fetched_at AS at,
           COALESCE((SELECT MAX(CAST(json_extract(r.json, '$.seeders') AS INTEGER)) FROM series_releases r WHERE r.show_id = f.show_id), 0) AS best
         FROM series_fetch f WHERE f.show_id IN (${marks})`,
      )
      .all(...ids) as unknown as { id: number; at: number; best: number }[]
    for (const r of rows) out.set(r.id, { available: r.best > 0, bestSeeders: r.best, checkedAt: r.at })
    return out
  }

  private enqueue(k: MediaKey): void {
    const key = keyOf(k)
    this.queue.delete(key)
    this.queue.set(key, k)
    while (this.queue.size > MAX_QUEUE) this.queue.delete(this.queue.keys().next().value as string)
  }

  private kick(): void {
    if (this.running) return
    this.running = true
    void this.drain().finally(() => {
      this.running = false
    })
  }

  private async drain(): Promise<void> {
    while (this.queue.size > 0) {
      const wait = this.pausedUntil - this.now()
      if (wait > 0) await sleep(wait)
      const [key, item] = [...this.queue].at(-1)!
      this.queue.delete(key)
      try {
        await this.check(item)
      } catch (err) {
        if (err instanceof NcoreAuthError) {
          // Bad/expired credentials: don't hammer the login page.
          this.pausedUntil = this.now() + 5 * 60_000
          this.queue.set(key, item)
        }
        this.d.log?.warn({ err: String(err), item: key }, 'availability check failed')
      }
      await sleep(this.gapMs)
    }
  }

  private async check(k: MediaKey): Promise<void> {
    const fresh = this.known([k])[keyOf(k)]
    if (fresh && this.now() - fresh.checkedAt <= this.maxAgeMs) return
    if (k.kind === 'movie') {
      const m = await this.d.tmdb.details(k.id)
      await this.d.releases.refresh({ tmdbId: k.id, imdbId: m.imdbId, title: m.title, originalTitle: m.originalTitle, year: m.year })
    } else {
      const s = await this.d.tmdb.showDetails(k.id)
      await this.d.series.refreshIfStale({ id: k.id, imdbId: s.imdbId, title: s.title, originalTitle: s.originalTitle }, this.maxAgeMs)
    }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
