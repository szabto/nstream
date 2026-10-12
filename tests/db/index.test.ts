import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDb } from '../../src/db/index.ts'

describe('openDb', () => {
  it('creates all tables and sets user_version', () => {
    const db = openDb(':memory:')
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[]).map((r) => r.name)
    expect(tables).toEqual(['availability', 'cache_entries', 'ncore_session', 'progress', 'releases', 'search_history', 'settings', 'tmdb_cache'])
    const v = db.prepare('PRAGMA user_version').get() as { user_version: number }
    expect(v.user_version).toBe(3)
    const cols = (db.prepare("PRAGMA table_info(cache_entries)").all() as { name: string }[]).map((c) => c.name)
    expect(cols).toEqual(expect.arrayContaining(['name', 'tmdb_id', 'size_bytes', 'downloaded_bytes', 'uploaded_bytes', 'seeding']))
  })

  it('is idempotent when reopened (migrations not re-run)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-db-'))
    const file = path.join(dir, 'app.db')
    openDb(file).close()
    expect(() => openDb(file).close()).not.toThrow()
  })

  it('migrates a v1 database (additive ALTER TABLE) keeping existing cache rows with new columns defaulted', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-db-migrate-'))
    const file = path.join(dir, 'app.db')
    // Build a database at user_version 1, matching exactly what the original (pre-task-17) migration produced.
    const legacy = new DatabaseSync(file)
    legacy.exec(`
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE ncore_session (id INTEGER PRIMARY KEY CHECK (id = 1), cookies TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE tmdb_cache (key TEXT PRIMARY KEY, json TEXT NOT NULL, fetched_at INTEGER NOT NULL);
      CREATE TABLE search_history (query TEXT PRIMARY KEY, last_used_at INTEGER NOT NULL);
      CREATE TABLE releases (
        torrent_id TEXT PRIMARY KEY,
        tmdb_id INTEGER NOT NULL,
        json TEXT NOT NULL,
        download_url TEXT NOT NULL,
        fetched_at INTEGER NOT NULL
      );
      CREATE INDEX releases_tmdb ON releases (tmdb_id);
      CREATE TABLE availability (
        tmdb_id INTEGER PRIMARY KEY,
        imdb_id TEXT,
        available INTEGER NOT NULL,
        best_seeders INTEGER NOT NULL,
        checked_at INTEGER NOT NULL
      );
      CREATE TABLE progress (
        tmdb_id INTEGER PRIMARY KEY,
        imdb_id TEXT,
        torrent_id TEXT,
        position_s REAL NOT NULL,
        duration_s REAL NOT NULL,
        watched INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE cache_entries (
        torrent_id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        last_access INTEGER NOT NULL
      );
    `)
    legacy.exec('PRAGMA user_version = 1')
    legacy.prepare('INSERT INTO cache_entries (torrent_id, path, bytes, last_access) VALUES (?, ?, ?, ?)').run('42', '/data/torrents/42', 12345, 99)
    legacy.close()

    const db = openDb(file)
    const v = db.prepare('PRAGMA user_version').get() as { user_version: number }
    expect(v.user_version).toBe(3)
    const row = db.prepare('SELECT * FROM cache_entries WHERE torrent_id = ?').get('42') as Record<string, unknown>
    expect(row).toMatchObject({
      torrent_id: '42',
      path: '/data/torrents/42',
      bytes: 12345,
      last_access: 99,
      name: null,
      tmdb_id: null,
      size_bytes: 0,
      downloaded_bytes: 0,
      uploaded_bytes: 0,
    })
    db.close()
  })
})
