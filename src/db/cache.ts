import type { Db } from './index.ts'

export async function cachedJson<T>(db: Db, key: string, ttlMs: number, now: number, load: () => Promise<T>): Promise<T> {
  const row = db.prepare('SELECT json, fetched_at FROM tmdb_cache WHERE key = ?').get(key) as
    | { json: string; fetched_at: number }
    | undefined
  if (row && now - row.fetched_at < ttlMs) return JSON.parse(row.json) as T
  try {
    const value = await load()
    db.prepare(
      'INSERT INTO tmdb_cache (key, json, fetched_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json, fetched_at = excluded.fetched_at',
    ).run(key, JSON.stringify(value), now)
    return value
  } catch (err) {
    if (row) return JSON.parse(row.json) as T
    throw err
  }
}
