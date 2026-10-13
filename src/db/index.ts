import { DatabaseSync } from 'node:sqlite'

export type Db = DatabaseSync

const MIGRATIONS: string[] = [
  `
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
  `,
  `
  ALTER TABLE cache_entries ADD COLUMN name TEXT;
  ALTER TABLE cache_entries ADD COLUMN tmdb_id INTEGER;
  ALTER TABLE cache_entries ADD COLUMN size_bytes INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE cache_entries ADD COLUMN downloaded_bytes INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE cache_entries ADD COLUMN uploaded_bytes INTEGER NOT NULL DEFAULT 0;
  `,
  `
  ALTER TABLE cache_entries ADD COLUMN seeding INTEGER NOT NULL DEFAULT 0;
  `,
  // Background downloads (spec §16.2). Additive: v3 databases keep everything.
  `
  CREATE TABLE downloads (
    torrent_id TEXT PRIMARY KEY,
    tmdb_id INTEGER NOT NULL,
    state TEXT NOT NULL,
    added_at INTEGER NOT NULL,
    completed_at INTEGER,
    error TEXT,
    name TEXT,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    progress REAL NOT NULL DEFAULT 0,
    queue_seq INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX downloads_tmdb ON downloads (tmdb_id);
  `,
  // IMDb ratings (daily official dataset) and the TMDB → IMDb id map for cards. Additive.
  `
  CREATE TABLE imdb_ratings (tconst TEXT PRIMARY KEY, rating REAL NOT NULL, votes INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE imdb_ratings_stage (tconst TEXT PRIMARY KEY, rating REAL NOT NULL, votes INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE imdb_meta (id INTEGER PRIMARY KEY CHECK (id = 1), imported_at INTEGER NOT NULL);
  CREATE TABLE tmdb_imdb (tmdb_id INTEGER PRIMARY KEY, imdb_id TEXT, fetched_at INTEGER NOT NULL);
  `,
  // TMDB TV → IMDb ids (TV and movie TMDB ids overlap, so a separate table). Additive.
  `
  CREATE TABLE tmdb_tv_imdb (tmdb_id INTEGER PRIMARY KEY, imdb_id TEXT, fetched_at INTEGER NOT NULL);
  `,
  // Series (spec §4): nCore series releases per show, pack file lists (episode → file), per-episode progress. Additive.
  `
  CREATE TABLE series_releases (
    torrent_id TEXT PRIMARY KEY,
    show_id INTEGER NOT NULL,
    json TEXT NOT NULL,
    download_url TEXT NOT NULL,
    kind TEXT NOT NULL,
    seasons TEXT,
    files_checked_at INTEGER,
    fetched_at INTEGER NOT NULL
  );
  CREATE INDEX series_releases_show ON series_releases (show_id);
  CREATE TABLE series_fetch (show_id INTEGER PRIMARY KEY, fetched_at INTEGER NOT NULL);
  CREATE TABLE series_files (
    torrent_id TEXT NOT NULL,
    file_index INTEGER NOT NULL,
    season INTEGER NOT NULL,
    number INTEGER NOT NULL,
    size INTEGER NOT NULL,
    path TEXT NOT NULL,
    PRIMARY KEY (torrent_id, file_index)
  );
  CREATE INDEX series_files_episode ON series_files (season, number);
  CREATE TABLE episode_progress (
    show_id INTEGER NOT NULL,
    season INTEGER NOT NULL,
    number INTEGER NOT NULL,
    torrent_id TEXT,
    file_index INTEGER,
    position_s REAL NOT NULL,
    duration_s REAL NOT NULL,
    watched INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (show_id, season, number)
  );
  `,
]

export function openDb(file: string): Db {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL;')
  const { user_version } = db.prepare('PRAGMA user_version').get() as { user_version: number }
  for (let v = user_version; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN')
    try {
      db.exec(MIGRATIONS[v])
      db.exec(`PRAGMA user_version = ${v + 1}`)
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }
  return db
}
