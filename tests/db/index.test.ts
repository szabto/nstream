import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDb } from '../../src/db/index.ts'

describe('openDb', () => {
  it('creates all tables and sets user_version', () => {
    const db = openDb(':memory:')
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[]).map((r) => r.name)
    expect(tables).toEqual(['availability', 'cache_entries', 'ncore_session', 'progress', 'releases', 'search_history', 'settings', 'tmdb_cache'])
    const v = db.prepare('PRAGMA user_version').get() as { user_version: number }
    expect(v.user_version).toBe(1)
  })

  it('is idempotent when reopened (migrations not re-run)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-db-'))
    const file = path.join(dir, 'app.db')
    openDb(file).close()
    expect(() => openDb(file).close()).not.toThrow()
  })
})
