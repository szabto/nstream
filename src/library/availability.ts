import type { Db } from '../db/index.ts'

export interface Availability {
  available: boolean
  bestSeeders: number
  checkedAt: number
}

export function getAvailability(db: Db, tmdbIds: number[]): Map<number, Availability> {
  const out = new Map<number, Availability>()
  if (tmdbIds.length === 0) return out
  const rows = db
    .prepare(`SELECT tmdb_id, available, best_seeders, checked_at FROM availability WHERE tmdb_id IN (${tmdbIds.map(() => '?').join(',')})`)
    .all(...tmdbIds) as unknown as { tmdb_id: number; available: number; best_seeders: number; checked_at: number }[]
  for (const r of rows) out.set(r.tmdb_id, { available: r.available === 1, bestSeeders: r.best_seeders, checkedAt: r.checked_at })
  return out
}

export function saveAvailability(
  db: Db,
  tmdbId: number,
  imdbId: string | null,
  a: { available: boolean; bestSeeders: number },
  now: number,
): void {
  db.prepare(
    `INSERT INTO availability (tmdb_id, imdb_id, available, best_seeders, checked_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(tmdb_id) DO UPDATE SET imdb_id = excluded.imdb_id, available = excluded.available,
       best_seeders = excluded.best_seeders, checked_at = excluded.checked_at`,
  ).run(tmdbId, imdbId, a.available ? 1 : 0, a.bestSeeders, now)
}
