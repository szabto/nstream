import type { Db } from '../db/index.ts'

export class SearchHistory {
  private readonly db: Db
  private readonly now: () => number

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db
    this.now = now
  }

  record(query: string): void {
    const q = query.trim().toLowerCase()
    if (!q) return
    this.db
      .prepare('INSERT INTO search_history (query, last_used_at) VALUES (?, ?) ON CONFLICT(query) DO UPDATE SET last_used_at = excluded.last_used_at')
      .run(q, this.now())
  }

  recent(limit = 10): string[] {
    const rows = this.db.prepare('SELECT query FROM search_history ORDER BY last_used_at DESC LIMIT ?').all(limit) as { query: string }[]
    return rows.map((r) => r.query)
  }
}
