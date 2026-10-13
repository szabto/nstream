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
    expect(tables).toEqual(['availability', 'cache_entries', 'downloads', 'episode_progress', 'imdb_meta', 'imdb_ratings', 'imdb_ratings_stage', 'ncore_session', 'progress', 'releases', 'search_history', 'series_fetch', 'series_files', 'series_releases', 'settings', 'tmdb_cache', 'tmdb_imdb', 'tmdb_tv_imdb'])
    const v = db.prepare('PRAGMA user_version').get() as { user_version: number }
    expect(v.user_version).toBe(7)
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
    expect(v.user_version).toBe(7)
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

  it('migrates a v3 database (on the NAS) additively: cache rows kept, an empty downloads table added', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-db-v3-'))
    const file = path.join(dir, 'app.db')
    // A v3 database as Tasks 17–24 left it: run the first three migrations only.
    const v3 = openDb(file)
    v3.exec('DROP TABLE downloads')
    v3.exec('DROP TABLE imdb_ratings; DROP TABLE imdb_ratings_stage; DROP TABLE imdb_meta; DROP TABLE tmdb_imdb; DROP TABLE tmdb_tv_imdb')
    v3.exec('DROP TABLE series_releases; DROP TABLE series_fetch; DROP TABLE series_files; DROP TABLE episode_progress')
    v3.exec('PRAGMA user_version = 3')
    v3.prepare('INSERT INTO cache_entries (torrent_id, path, bytes, last_access, seeding) VALUES (?, ?, ?, ?, 1)').run('42', '/data/torrents/42', 12345, 99)
    v3.close()

    const db = openDb(file)
    expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(7)
    expect(db.prepare('SELECT torrent_id, bytes, seeding FROM cache_entries').all()).toEqual([{ torrent_id: '42', bytes: 12345, seeding: 1 }])
    const cols = (db.prepare('PRAGMA table_info(downloads)').all() as { name: string }[]).map((c) => c.name)
    expect(cols).toEqual(expect.arrayContaining(['torrent_id', 'tmdb_id', 'state', 'added_at', 'completed_at', 'error']))
    expect(db.prepare('SELECT COUNT(*) AS n FROM downloads').get()).toEqual({ n: 0 })
    db.close()
  })
})
