# nCore Streamer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A local Netflix-style web app that browses movies via TMDB, finds nCore releases on demand, and streams any release instantly by downloading torrent pieces on demand and transcoding them to HLS with ffmpeg.

**Architecture:** One Node 25 process (TypeScript run natively via type stripping) with Fastify. Modules: `ncore/` (login, JSON search, release parsing), `tmdb/` (catalogue + SQLite cache), `library/` (releases/availability/progress), `torrent/` (WebTorrent wrapper + HTTP range handler), `transcode/` (ffprobe, ffmpeg args, on-demand HLS sessions), `playback/` (ties torrent → transcode → API). React + Vite + hls.js frontend in `web/`, served by Fastify in production.

**Tech Stack:** Node 25.8 (`node:sqlite`, native TS), Fastify 5, WebTorrent 3, ffmpeg/ffprobe 8.1 (VideoToolbox), Vitest 3, React 19, React Router 7, Vite, hls.js.

**Spec:** `docs/superpowers/specs/2026-10-12-ncore-streamer-design.md` (read it first; §4 contains the verified nCore protocol details).

## Global Constraints

- Node `>=25`; server code runs with plain `node src/main.ts` — **erasable TypeScript only**: no `enum`, no constructor parameter properties, no `namespace`; always `import type` for types; relative imports end in `.ts`.
- `"type": "module"` everywhere. No transpile step for the server.
- SQLite via built-in `node:sqlite` (`DatabaseSync`) — no native DB packages.
- ffmpeg pipeline (verified on this machine, M5 Pro, ffmpeg 8.1):
  - local ffmpeg has **no libass / `subtitles` filter, no zscale, no libplacebo**; it has `scale_vt`, `hwdownload`, `overlay`, `h264_videotoolbox`.
  - HDR→SDR = `scale_vt=w=W:h=H:color_matrix=bt709:color_primaries=bt709:color_transfer=bt709` on VideoToolbox frames.
  - HLS restart at segment S uses: `-ss S*6 -copyts -start_at_zero`, `-force_key_frames expr:gte(t,(n_forced+S)*6)`, `-muxdelay 0 -muxpreload 0`, `-start_number S` → segment S starts at PTS S*6 (verified).
  - Text subtitles are **not burned**: emitted as WebVTT side outputs and rendered by the browser. Image subtitles (PGS/VobSub/DVB) are burned with `overlay`.
- Segment length is exactly `SEGMENT_SECONDS = 6`.
- nCore: base `https://ncore.pro`; categories `hd_hun,hd,xvid_hun,xvid`; passkey / `download_url` / password must never be logged or sent to the browser.
- nCore password stored only in macOS Keychain (service `ncore-streamer`, account = nCore username).
- Private torrents: WebTorrent client created with `dht: false, lsd: false, natUpnp: false, natPmp: false, webSeeds: false`.
- Defaults: port `8080` bound to `0.0.0.0`, data dir `./data`, cache limit `100` GB, preferred language `hu`, max default resolution `1080p`.
- Only one active playback session at a time.

## Review Focus

1. **Seeking far ahead before the torrent has data** — playback must start at the new point (ffmpeg restart + piece priority), never hang forever: segment wait times out after 90 s with a visible error. Test: Task 9 `times out when no segment appears`.
2. **nCore session expired mid-use** — a search that redirects to `login.php` must re-login silently once with the Keychain password and retry; a second failure surfaces `ncore_auth` (401) and the UI routes to Setup. Test: Task 3 `relogs in once when session expired, then retries` + `throws NcoreAuthError when relogin fails`.
3. **Release names that don't follow scene format** (`Mátrix 2160p UHD Bluray`, `Dűne 1080p`, `imdb_id: false`) — must still parse to a resolution and never crash ranking. Test: Task 2 parser table includes these.
4. **Audio track switch / release switch during playback** — must resume at the current position, reuse the already-open torrent when the release is unchanged, and not leak ffmpeg processes. Test: Task 11 `switching audio on the same torrent reuses torrent and probe, replaces HLS session` + Task 9 `stop kills ffmpeg and removes the directory`.
5. **Encoder racing far ahead of the viewer** (fast hardware encode filling disk for a paused movie) — ffmpeg is paused (SIGSTOP) when > 20 segments ahead of the last requested segment and resumed within 10. Test: Task 8 `throttle` unit tests + Task 9 `pauses the encoder when far ahead and resumes when the viewer catches up`.

## File Structure

```
package.json, tsconfig.json, vitest.config.ts, .gitignore, README.md
src/
  main.ts                 process wiring (config → db → services → app.listen)
  app.ts                  buildApp(deps): Fastify instance, error handler, route registration, static web
  config.ts               loadConfig(env)
  log.ts                  redact()
  errors.ts               NcoreAuthError, TmdbAuthError, NotConfiguredError, TranscodeError, NotFoundError
  db/index.ts             openDb(), migrations
  db/cache.ts             cachedJson()
  shared/vtt.ts           parseVtt(), serializeVtt(), mergeCues()  (also imported by web)
  ncore/types.ts          NcoreResult, Release, ParsedRelease, Lang, Resolution
  ncore/releaseParser.ts  parseReleaseName(), toRelease()
  ncore/ranking.ts        visibleReleases(), groupByResolution(), pickDefault()
  ncore/client.ts         NcoreClient
  tmdb/client.ts          TmdbClient
  settings/keychain.ts    SecretStore, macKeychain(), memorySecretStore()
  settings/settings.ts    SettingsStore, ncore cookie persistence
  library/progress.ts     ProgressStore
  library/availability.ts getAvailability(), saveAvailability()
  library/searchHistory.ts SearchHistory
  library/releases.ts     ReleaseService
  torrent/engine.ts       TorrentEngine, pickVideoFile()
  torrent/range.ts        parseRange(), sendRange()
  transcode/probe.ts      parseProbe(), probe()
  transcode/tracks.ts     pickAudio()
  transcode/ffmpegArgs.ts buildFfmpegArgs(), SEGMENT_SECONDS
  transcode/playlist.ts   buildVodPlaylist(), segmentCount()
  transcode/scheduler.ts  decideSegment(), throttle()
  transcode/hlsSession.ts HlsSession
  playback/cacheIndex.ts  CacheIndex, chooseEvictions()
  playback/manager.ts     PlaybackManager
  api/health.ts, api/setup.ts, api/browse.ts, api/movies.ts, api/sessions.ts
  types/webtorrent.d.ts
tests/                    mirrors src/ (unit + integration), tests/fixtures/
web/
  index.html, vite.config.ts, tsconfig.json
  src/main.tsx, App.tsx, api.ts, styles.css, format.ts, filter.tsx, releaseLabel.ts, useDebounced.ts
  src/pages/Setup.tsx, Settings.tsx, Home.tsx, Search.tsx, Movie.tsx, Player.tsx
  src/components/Nav.tsx, Row.tsx, Card.tsx, Hero.tsx, ReleasePicker.tsx
  src/player/subtitles.ts, src/player/labels.ts, src/player/Controls.tsx
```

---
### Task 1: Project scaffold, config, database, health endpoint

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `src/config.ts`, `src/log.ts`, `src/errors.ts`, `src/db/index.ts`, `src/db/cache.ts`, `src/api/health.ts`, `src/app.ts`, `src/main.ts`
- Modify: `.gitignore`
- Test: `tests/db/index.test.ts`, `tests/db/cache.test.ts`, `tests/api/health.test.ts`, `tests/log.test.ts`

**Interfaces:**
- Produces:
  - `loadConfig(env?: NodeJS.ProcessEnv): Config` with `Config = { port: number; host: string; dataDir: string; dbPath: string; torrentDir: string; hlsDir: string; webDist: string }`
  - `openDb(file: string): Db` (`Db = DatabaseSync`), tables listed below
  - `cachedJson<T>(db: Db, key: string, ttlMs: number, now: number, load: () => Promise<T>): Promise<T>`
  - `redact(text: string): string`
  - error classes `NcoreAuthError`, `TmdbAuthError`, `NotConfiguredError`, `TranscodeError` (all `extends Error`, each sets `name`)
  - `registerHealthRoutes(app: FastifyInstance): void` → `GET /api/health` → `{ ok: true }`
  - `buildApp(deps: AppDeps): FastifyInstance` — `AppDeps` grows in later tasks; starts as `{ config: Config }`

- [ ] **Step 1: Create package.json and install dependencies**

```json
{
  "name": "ncore-streamer",
  "private": true,
  "type": "module",
  "engines": { "node": ">=25" },
  "scripts": {
    "dev": "node --watch src/main.ts",
    "dev:web": "vite --config web/vite.config.ts",
    "build": "vite build --config web/vite.config.ts",
    "start": "npm run build && node src/main.ts",
    "test": "vitest run",
    "typecheck": "tsc -p tsconfig.json"
  }
}
```

Run:
```bash
npm i fastify@5 @fastify/static@8 webtorrent@3
npm i -D typescript@5 vitest@3 @types/node
```

- [ ] **Step 2: Create tsconfig.json, vitest.config.ts, .gitignore**

`tsconfig.json`:
```json
{
  "compilerOptions": {
    "target": "ES2024",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "erasableSyntaxOnly": true,
    "verbatimModuleSyntax": true,
    "skipLibCheck": true,
    "types": ["node"]
  },
  "include": ["src", "tests"],
  "exclude": ["tests/web"]
}
```

`vitest.config.ts`:
```ts
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: { include: ['tests/**/*.test.ts'], testTimeout: 30000 },
})
```

`.gitignore` (replace contents):
```
node_modules/
data/
dist/
web/dist/
.env
```

- [ ] **Step 3: Write failing tests for db, cache, log, health**

`tests/db/index.test.ts`:
```ts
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
```

`tests/db/cache.test.ts`:
```ts
import { describe, it, expect, vi } from 'vitest'
import { openDb } from '../../src/db/index.ts'
import { cachedJson } from '../../src/db/cache.ts'

describe('cachedJson', () => {
  it('loads once and serves from cache within ttl', async () => {
    const db = openDb(':memory:')
    const load = vi.fn(async () => ({ n: 1 }))
    expect(await cachedJson(db, 'k', 1000, 0, load)).toEqual({ n: 1 })
    expect(await cachedJson(db, 'k', 1000, 500, load)).toEqual({ n: 1 })
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('reloads after ttl', async () => {
    const db = openDb(':memory:')
    let n = 0
    const load = async () => ({ n: ++n })
    await cachedJson(db, 'k', 1000, 0, load)
    expect(await cachedJson(db, 'k', 1000, 2000, load)).toEqual({ n: 2 })
  })

  it('returns stale value when reload fails', async () => {
    const db = openDb(':memory:')
    await cachedJson(db, 'k', 1000, 0, async () => ({ n: 1 }))
    const v = await cachedJson(db, 'k', 1000, 5000, async () => { throw new Error('down') })
    expect(v).toEqual({ n: 1 })
  })

  it('throws when nothing cached and load fails', async () => {
    const db = openDb(':memory:')
    await expect(cachedJson(db, 'k', 1000, 0, async () => { throw new Error('down') })).rejects.toThrow('down')
  })
})
```

`tests/log.test.ts`:
```ts
import { it, expect } from 'vitest'
import { redact } from '../src/log.ts'

it('redacts passkeys', () => {
  expect(redact('https://ncore.pro/torrents.php?action=download&id=1&key=abcDEF0123456789abcdef0123456789')).toBe('https://ncore.pro/torrents.php?action=download&id=1&key=***')
})
```

`tests/api/health.test.ts`:
```ts
import { it, expect } from 'vitest'
import Fastify from 'fastify'
import { registerHealthRoutes } from '../../src/api/health.ts'

it('GET /api/health returns ok', async () => {
  const app = Fastify()
  registerHealthRoutes(app)
  const res = await app.inject('/api/health')
  expect(res.statusCode).toBe(200)
  expect(res.json()).toEqual({ ok: true })
})
```

- [ ] **Step 4: Run tests to verify they fail**

Run: `npx vitest run`
Expected: FAIL — cannot resolve `../../src/db/index.ts` etc.

- [ ] **Step 5: Implement config, log, errors, db, cache, health, app, main**

`src/config.ts`:
```ts
import path from 'node:path'

export interface Config {
  port: number
  host: string
  dataDir: string
  dbPath: string
  torrentDir: string
  hlsDir: string
  webDist: string
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dataDir = path.resolve(env.DATA_DIR ?? 'data')
  return {
    port: Number(env.PORT ?? 8080),
    host: env.HOST ?? '0.0.0.0',
    dataDir,
    dbPath: path.join(dataDir, 'app.db'),
    torrentDir: path.join(dataDir, 'torrents'),
    hlsDir: path.join(dataDir, 'hls'),
    webDist: path.resolve('web/dist'),
  }
}
```

`src/log.ts`:
```ts
export function redact(text: string): string {
  return text.replace(/key=[A-Za-z0-9]+/g, 'key=***')
}
```

`src/errors.ts`:
```ts
export class NcoreAuthError extends Error {
  constructor(message = 'nCore login failed') {
    super(message)
    this.name = 'NcoreAuthError'
  }
}

export class TmdbAuthError extends Error {
  constructor(message = 'TMDB API key rejected') {
    super(message)
    this.name = 'TmdbAuthError'
  }
}

export class NotConfiguredError extends Error {
  constructor(message = 'App is not configured') {
    super(message)
    this.name = 'NotConfiguredError'
  }
}

export class TranscodeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TranscodeError'
  }
}
```

`src/db/index.ts`:
```ts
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
```

`src/db/cache.ts`:
```ts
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
```

`src/api/health.ts`:
```ts
import type { FastifyInstance } from 'fastify'

export function registerHealthRoutes(app: FastifyInstance): void {
  app.get('/api/health', async () => ({ ok: true }))
}
```

`src/app.ts`:
```ts
import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'
import type { Config } from './config.ts'
import { registerHealthRoutes } from './api/health.ts'
import { NcoreAuthError, NotConfiguredError, TmdbAuthError, TranscodeError } from './errors.ts'
import { redact } from './log.ts'

export interface AppDeps {
  config: Config
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({ logger: { level: 'info' } })

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof NcoreAuthError) return reply.code(401).send({ error: 'ncore_auth', message: err.message })
    if (err instanceof TmdbAuthError) return reply.code(401).send({ error: 'tmdb_auth', message: err.message })
    if (err instanceof NotConfiguredError) return reply.code(409).send({ error: 'not_configured', message: err.message })
    if (err instanceof TranscodeError) return reply.code(500).send({ error: 'transcode', message: err.message })
    const status = (err as { statusCode?: number }).statusCode ?? 500
    req.log.error({ err: redact(String(err.stack ?? err.message)) }, 'request failed')
    return reply.code(status).send({ error: 'internal', message: redact(err.message) })
  })

  registerHealthRoutes(app)
  void deps
  return app
}
```

`src/main.ts`:
```ts
import fs from 'node:fs'
import { loadConfig } from './config.ts'
import { openDb } from './db/index.ts'
import { buildApp } from './app.ts'

const config = loadConfig()
for (const dir of [config.dataDir, config.torrentDir, config.hlsDir]) fs.mkdirSync(dir, { recursive: true })
const db = openDb(config.dbPath)
void db

const app = buildApp({ config })
await app.listen({ port: config.port, host: config.host })
```

- [ ] **Step 6: Run tests and the server**

Run: `npx vitest run`
Expected: all PASS.

Run: `node src/main.ts &` then `curl -s localhost:8080/api/health` → `{"ok":true}`; then `kill %1`.

Run: `npx tsc -p tsconfig.json`
Expected: no errors.

- [ ] **Step 7: Commit**

```bash
git add -A
git commit -m "feat: scaffold server, sqlite migrations, cache helper, health endpoint"
```

---
### Task 2: Release-name parser and ranking

**Files:**
- Create: `src/ncore/types.ts`, `src/ncore/releaseParser.ts`, `src/ncore/ranking.ts`
- Test: `tests/ncore/releaseParser.test.ts`, `tests/ncore/ranking.test.ts`

**Interfaces:**
- Produces (`src/ncore/types.ts`):
```ts
export type Lang = 'hu' | 'en'
export type Resolution = '2160p' | '1080p' | '720p' | 'SD'
export const NCORE_MOVIE_CATEGORIES = ['hd_hun', 'hd', 'xvid_hun', 'xvid'] as const
export interface NcoreResult { torrent_id: string; category: string; release_name: string; details_url: string; download_url: string; freeleech: boolean; imdb_id: string | false; imdb_rating: string | null; size: string; type: string; leechers: string; seeders: string }
export interface ParsedRelease { resolution: Resolution; source: string | null; videoCodec: string | null; hdr: string[]; audio: string[]; flags: string[]; foreignLanguage: string | null; group: string | null; year: number | null; discImage: boolean }
export interface Release { torrentId: string; name: string; category: string; lang: Lang; sizeBytes: number; seeders: number; leechers: number; freeleech: boolean; imdbId: string | null; parsed: ParsedRelease }
```
- Produces: `parseReleaseName(name: string, currentYear?: number): ParsedRelease`, `toRelease(r: NcoreResult): Release`
- Produces (`ranking.ts`): `RESOLUTION_ORDER`, `RankPrefs = { lang: Lang; maxResolution: Resolution; showAll: boolean }`, `ReleaseGroup = { resolution: Resolution; releases: Release[] }`, `matchesLang(r, lang): boolean`, `visibleReleases(rs, showAll): Release[]`, `groupByResolution(rs, prefs): ReleaseGroup[]`, `pickDefault(rs, prefs): Release | null`, `availabilityOf(rs): { available: boolean; bestSeeders: number }`

- [ ] **Step 1: Write the types file**

`src/ncore/types.ts`:
```ts
export type Lang = 'hu' | 'en'
export type Resolution = '2160p' | '1080p' | '720p' | 'SD'

export const NCORE_MOVIE_CATEGORIES = ['hd_hun', 'hd', 'xvid_hun', 'xvid'] as const

/** Raw row of nCore's `torrents.php?...&jsons=true` response. Numbers arrive as strings. */
export interface NcoreResult {
  torrent_id: string
  category: string
  release_name: string
  details_url: string
  download_url: string
  freeleech: boolean
  imdb_id: string | false
  imdb_rating: string | null
  size: string
  type: string
  leechers: string
  seeders: string
}

export interface ParsedRelease {
  resolution: Resolution
  source: string | null
  videoCodec: string | null
  hdr: string[]
  audio: string[]
  flags: string[]
  foreignLanguage: string | null
  group: string | null
  year: number | null
  discImage: boolean
}

/** Browser-safe release (no download URL / passkey). */
export interface Release {
  torrentId: string
  name: string
  category: string
  lang: Lang
  sizeBytes: number
  seeders: number
  leechers: number
  freeleech: boolean
  imdbId: string | null
  parsed: ParsedRelease
}
```

- [ ] **Step 2: Write failing parser tests (real nCore names observed 2026-10-12)**

`tests/ncore/releaseParser.test.ts`:
```ts
import { describe, it, expect } from 'vitest'
import { parseReleaseName, toRelease } from '../../src/ncore/releaseParser.ts'
import type { NcoreResult } from '../../src/ncore/types.ts'

const Y = 2026

describe('parseReleaseName', () => {
  const cases: [string, Record<string, unknown>][] = [
    ['The.Matrix.1999.1080p.UHD.BluRay.DDP.7.1.DoVi-HDR.x265.HuN-GOODWILL',
      { resolution: '1080p', source: 'BluRay', videoCodec: 'HEVC', hdr: ['DV', 'HDR'], audio: ['DD+', '7.1'], group: 'GOODWILL', year: 1999, discImage: false }],
    ['The.Matrix.1999.UHD.BD50.2160p.HDR10.DV.DTSHD.5.1.x265.HUN-Hellwalker',
      { resolution: '2160p', hdr: ['DV', 'HDR'], audio: ['DTS-HD', '5.1'], discImage: true }],
    ['The.Matrix.1999.REPACK.UHD.BluRay.2160p.REMUX.Dolby.Vision.SL.TrueHD.7.1.Atmos.HEVC.HUN-TRiNiTY',
      { resolution: '2160p', source: 'REMUX', videoCodec: 'HEVC', hdr: ['DV'], audio: ['TrueHD', 'Atmos', '7.1'], flags: ['REPACK'] }],
    ['The.Matrix.1999.Open.Matte.1080p.WEB-DL.DTS.x264.HuN-TRiNiTY',
      { resolution: '1080p', source: 'WEB-DL', videoCodec: 'H.264', audio: ['DTS'], flags: ['Open Matte'] }],
    ['The.Matrix.1999.REMASTERED.BDRip.x264.HuN-prldm',
      { resolution: 'SD', source: 'BDRip', flags: ['REMASTERED'], group: 'prldm' }],
    ['Mátrix 2160p UHD Bluray', { resolution: '2160p', source: 'BluRay', group: null, year: null, discImage: false }],
    ['Dűne 1080p', { resolution: '1080p', source: null, videoCodec: null }],
    ['Mátrix BD50', { discImage: true }],
    ['Dune.Part.Two.2024.German.DL.1080p.BluRay.x264-DETAiLS', { foreignLanguage: 'German', year: 2024, group: 'DETAiLS' }],
    ['Dune.Part.One.2021.3D.1080p.BluRay.x264-PussyFoot', { flags: ['3D'] }],
    ['Dune.Part.One.2021.EXTRAS.1080p.Bluray.REMUX.DD2.0.AVC.HuNSUB-MiNER',
      { flags: ['EXTRAS'], source: 'REMUX', audio: ['DD', '2.0'], videoCodec: 'H.264' }],
    ['Matrix.1999.PAL.ENGDTS.DVD9-ATES26', { discImage: true }],
    ['Blade.Runner.2049.2017.1080p.BluRay.x264-SPARKS', { year: 2017 }],
    ['The.Dune.People.2025.1080P.WEB.H264-GRASHOPR', { resolution: '1080p', source: 'WEB', videoCodec: 'H.264' }],
  ]

  for (const [name, expected] of cases) {
    it(name, () => {
      expect(parseReleaseName(name, Y)).toMatchObject(expected)
    })
  }
})

describe('toRelease', () => {
  const raw: NcoreResult = {
    torrent_id: '3951786', category: 'hd_hun', release_name: 'The.Matrix.1999.1080p.UHD.BluRay.DDP.7.1.DoVi-HDR.x265.HuN-GOODWILL',
    details_url: 'https://ncore.pro/torrents.php?action=details&id=3951786',
    download_url: 'https://ncore.pro/torrents.php?action=download&id=3951786&key=00000000000000000000000000000000',
    freeleech: true, imdb_id: 'tt0133093', imdb_rating: '8.7', size: '24443440997', type: 'movie', leechers: '1', seeders: '161',
  }

  it('converts numbers and language, and never carries the download url', () => {
    const r = toRelease(raw)
    expect(r).toMatchObject({ torrentId: '3951786', lang: 'hu', sizeBytes: 24443440997, seeders: 161, leechers: 1, imdbId: 'tt0133093', freeleech: true })
    expect(JSON.stringify(r)).not.toContain('key=')
  })

  it('maps imdb_id false to null and english category to en', () => {
    expect(toRelease({ ...raw, imdb_id: false, category: 'hd' })).toMatchObject({ imdbId: null, lang: 'en' })
  })

  it('treats dvd categories as disc images', () => {
    expect(toRelease({ ...raw, category: 'dvd_hun' }).parsed.discImage).toBe(true)
  })
})
```

- [ ] **Step 3: Run to verify failure**

Run: `npx vitest run tests/ncore/releaseParser.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 4: Implement the parser**

`src/ncore/releaseParser.ts`:
```ts
import type { NcoreResult, ParsedRelease, Release, Resolution } from './types.ts'

type Rule = [RegExp, string]

const SOURCE_RULES: Rule[] = [
  [/\bremux\b/i, 'REMUX'],
  [/web-?dl/i, 'WEB-DL'],
  [/web-?rip/i, 'WEBRip'],
  [/\bweb\b/i, 'WEB'],
  [/bd-?rip/i, 'BDRip'],
  [/br-?rip/i, 'BRRip'],
  [/blu-?ray|\bbd(25|50|66|100)\b/i, 'BluRay'],
  [/hdtv/i, 'HDTV'],
  [/dvd-?rip/i, 'DVDRip'],
  [/\b(tc|telecine)\b/i, 'TC'],
  [/\b(cam|hdcam)\b/i, 'CAM'],
]

const CODEC_RULES: Rule[] = [
  [/x265|hevc|h\.?265/i, 'HEVC'],
  [/x264|h\.?264|\bavc\b/i, 'H.264'],
  [/vc-?1\b/i, 'VC-1'],
  [/\bav1\b/i, 'AV1'],
  [/xvid/i, 'XviD'],
]

const AUDIO_RULES: Rule[] = [
  [/truehd/i, 'TrueHD'],
  [/atmos/i, 'Atmos'],
  [/dts-?hd|dts-?x\b/i, 'DTS-HD'],
  [/dts(?!-?(hd|x\b))/i, 'DTS'],
  [/ddp|dd\+|e-?ac-?3/i, 'DD+'],
  [/\bdd(?=\d|\b)|\bac-?3\b/i, 'DD'],
  [/\baac/i, 'AAC'],
]

const FLAG_RULES: Rule[] = [
  [/\brepack\b/i, 'REPACK'],
  [/\bproper\b/i, 'PROPER'],
  [/remaster/i, 'REMASTERED'],
  [/\bextras?\b/i, 'EXTRAS'],
  [/\b3d\b/i, '3D'],
  [/open\.?matte/i, 'Open Matte'],
  [/\bimax\b/i, 'IMAX'],
  [/\bextended\b/i, 'EXTENDED'],
  [/directors?'?\.?cut/i, "Director's Cut"],
]

const FOREIGN = /\b(german|french|spanish|italian|russian|polish|czech|turkish)\b/i
const DISC = /\b(bd(25|50|66|100)|dvd[59]|complete\.?blu-?ray|iso)\b/i

function first(name: string, rules: Rule[]): string | null {
  for (const [re, label] of rules) if (re.test(name)) return label
  return null
}

function all(name: string, rules: Rule[]): string[] {
  return rules.filter(([re]) => re.test(name)).map(([, label]) => label)
}

function resolutionOf(name: string): Resolution {
  if (/2160p/i.test(name)) return '2160p'
  if (/1080[pi]/i.test(name)) return '1080p'
  if (/720p/i.test(name)) return '720p'
  if (/\b(uhd|4k)\b/i.test(name)) return '2160p'
  return 'SD'
}

export function parseReleaseName(name: string, currentYear: number = new Date().getFullYear()): ParsedRelease {
  const hdr: string[] = []
  if (/\b(dv|dovi)\b|dolby\.?vision/i.test(name)) hdr.push('DV')
  if (/hdr10(\+|plus)/i.test(name)) hdr.push('HDR10+')
  else if (/\bhdr(10)?\b/i.test(name)) hdr.push('HDR')

  const audio = all(name, AUDIO_RULES)
  const channels = name.match(/(?<!\d)([12578])\.([01])(?!\d)/)
  if (channels) audio.push(`${channels[1]}.${channels[2]}`)

  const foreign = name.match(FOREIGN)
  const group = name.trim().match(/-([A-Za-z0-9]+)$/)
  const years = [...name.matchAll(/(?:^|[.\s(_])((?:19|20)\d{2})(?=$|[.\s)_])/g)]
    .map((m) => Number(m[1]))
    .filter((y) => y <= currentYear + 1)

  return {
    resolution: resolutionOf(name),
    source: first(name, SOURCE_RULES),
    videoCodec: first(name, CODEC_RULES),
    hdr,
    audio,
    flags: all(name, FLAG_RULES),
    foreignLanguage: foreign ? foreign[1][0].toUpperCase() + foreign[1].slice(1).toLowerCase() : null,
    group: group ? group[1] : null,
    year: years.length ? years[years.length - 1] : null,
    discImage: DISC.test(name),
  }
}

export function toRelease(r: NcoreResult): Release {
  const parsed = parseReleaseName(r.release_name)
  if (r.category.startsWith('dvd')) parsed.discImage = true
  return {
    torrentId: String(r.torrent_id),
    name: r.release_name,
    category: r.category,
    lang: r.category.endsWith('_hun') ? 'hu' : 'en',
    sizeBytes: Number(r.size) || 0,
    seeders: Number(r.seeders) || 0,
    leechers: Number(r.leechers) || 0,
    freeleech: Boolean(r.freeleech),
    imdbId: r.imdb_id ? r.imdb_id : null,
    parsed,
  }
}
```

- [ ] **Step 5: Run parser tests**

Run: `npx vitest run tests/ncore/releaseParser.test.ts`
Expected: PASS. If a case fails, fix the regex in the rule table — do not weaken the test.

- [ ] **Step 6: Write failing ranking tests**

`tests/ncore/ranking.test.ts`:
```ts
import { describe, it, expect } from 'vitest'
import { availabilityOf, groupByResolution, pickDefault, visibleReleases } from '../../src/ncore/ranking.ts'
import { parseReleaseName } from '../../src/ncore/releaseParser.ts'
import type { Release } from '../../src/ncore/types.ts'

function rel(id: string, name: string, lang: 'hu' | 'en', seeders: number): Release {
  return { torrentId: id, name, category: lang === 'hu' ? 'hd_hun' : 'hd', lang, sizeBytes: 1, seeders, leechers: 0, freeleech: false, imdbId: 'tt1', parsed: parseReleaseName(name, 2026) }
}

const rs: Release[] = [
  rel('1', 'Movie.2020.2160p.BluRay.x265.HUN-A', 'hu', 50),
  rel('2', 'Movie.2020.1080p.BluRay.x264.HUN-B', 'hu', 10),
  rel('3', 'Movie.2020.1080p.BluRay.x264-C', 'en', 300),
  rel('4', 'Movie.2020.1080p.BluRay.x264.HUN-D', 'hu', 40),
  rel('5', 'Movie.2020.UHD.BD50.2160p.HUN-E', 'hu', 99),
  rel('6', 'Movie.2020.EXTRAS.1080p.BluRay.x264.HUN-F', 'hu', 500),
  rel('7', 'Movie.2020.German.DL.1080p.BluRay.x264-G', 'en', 800),
  rel('8', 'Movie.2020.720p.BluRay.x264.HUN-H', 'hu', 0),
]

describe('visibleReleases', () => {
  it('always drops disc images, drops EXTRAS/3D unless showAll', () => {
    expect(visibleReleases(rs, false).map((r) => r.torrentId)).toEqual(['1', '2', '3', '4', '7', '8'])
    expect(visibleReleases(rs, true).map((r) => r.torrentId)).toEqual(['1', '2', '3', '4', '6', '7', '8'])
  })
})

describe('groupByResolution', () => {
  it('groups in resolution order, preferred language first then seeders', () => {
    const groups = groupByResolution(rs, { lang: 'hu', maxResolution: '1080p', showAll: false })
    expect(groups.map((g) => g.resolution)).toEqual(['2160p', '1080p', '720p'])
    expect(groups[1].releases.map((r) => r.torrentId)).toEqual(['4', '2', '7', '3'])
  })

  it('english preference puts foreign dubs after real english', () => {
    const groups = groupByResolution(rs, { lang: 'en', maxResolution: '1080p', showAll: false })
    expect(groups[1].releases.map((r) => r.torrentId)).toEqual(['3', '7', '4', '2'])
  })
})

describe('pickDefault', () => {
  it('prefers language, then highest resolution within max, then seeders', () => {
    expect(pickDefault(rs, { lang: 'hu', maxResolution: '1080p', showAll: false })?.torrentId).toBe('4')
    expect(pickDefault(rs, { lang: 'hu', maxResolution: '2160p', showAll: false })?.torrentId).toBe('1')
    expect(pickDefault(rs, { lang: 'en', maxResolution: '1080p', showAll: false })?.torrentId).toBe('3')
  })

  it('never picks unseeded, extras or disc images', () => {
    expect(pickDefault([rs[4], rs[5], rs[7]], { lang: 'hu', maxResolution: '1080p', showAll: true })).toBeNull()
  })

  it('falls back above max resolution if nothing seeded within it', () => {
    expect(pickDefault([rs[0]], { lang: 'hu', maxResolution: '720p', showAll: false })?.torrentId).toBe('1')
  })
})

describe('availabilityOf', () => {
  it('available when any non-disc release has seeders', () => {
    expect(availabilityOf(rs)).toEqual({ available: true, bestSeeders: 800 })
    expect(availabilityOf([rs[4], rs[7]])).toEqual({ available: false, bestSeeders: 0 })
    expect(availabilityOf([])).toEqual({ available: false, bestSeeders: 0 })
  })
})
```

- [ ] **Step 7: Run to verify failure**

Run: `npx vitest run tests/ncore/ranking.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 8: Implement ranking**

`src/ncore/ranking.ts`:
```ts
import type { Lang, Release, Resolution } from './types.ts'

export const RESOLUTION_ORDER: Resolution[] = ['2160p', '1080p', '720p', 'SD']

export interface RankPrefs {
  lang: Lang
  maxResolution: Resolution
  showAll: boolean
}

export interface ReleaseGroup {
  resolution: Resolution
  releases: Release[]
}

const resRank = (r: Resolution): number => RESOLUTION_ORDER.indexOf(r)

export function matchesLang(r: Release, lang: Lang): boolean {
  return r.lang === lang && !r.parsed.foreignLanguage
}

export function visibleReleases(rs: Release[], showAll: boolean): Release[] {
  return rs.filter(
    (r) => !r.parsed.discImage && (showAll || (!r.parsed.flags.includes('EXTRAS') && !r.parsed.flags.includes('3D'))),
  )
}

export function groupByResolution(rs: Release[], prefs: RankPrefs): ReleaseGroup[] {
  const visible = visibleReleases(rs, prefs.showAll)
  return RESOLUTION_ORDER.map((resolution) => ({
    resolution,
    releases: visible
      .filter((r) => r.parsed.resolution === resolution)
      .sort((a, b) => Number(matchesLang(b, prefs.lang)) - Number(matchesLang(a, prefs.lang)) || b.seeders - a.seeders),
  })).filter((g) => g.releases.length > 0)
}

export function pickDefault(rs: Release[], prefs: RankPrefs): Release | null {
  const seeded = visibleReleases(rs, false).filter((r) => r.seeders > 0)
  if (seeded.length === 0) return null
  const withinMax = seeded.filter((r) => resRank(r.parsed.resolution) >= resRank(prefs.maxResolution))
  const pool = withinMax.length > 0 ? withinMax : seeded
  return [...pool].sort(
    (a, b) =>
      Number(matchesLang(b, prefs.lang)) - Number(matchesLang(a, prefs.lang)) ||
      resRank(a.parsed.resolution) - resRank(b.parsed.resolution) ||
      b.seeders - a.seeders,
  )[0]
}

export function availabilityOf(rs: Release[]): { available: boolean; bestSeeders: number } {
  const bestSeeders = visibleReleases(rs, true).reduce((max, r) => Math.max(max, r.seeders), 0)
  return { available: bestSeeders > 0, bestSeeders }
}
```

- [ ] **Step 9: Run tests**

Run: `npx vitest run tests/ncore`
Expected: PASS.

- [ ] **Step 10: Commit**

```bash
git add src/ncore tests/ncore
git commit -m "feat(ncore): release-name parser and release ranking"
```

---
### Task 3: nCore HTTP client (login, cookie jar, search, torrent download)

**Files:**
- Create: `src/ncore/client.ts`, `tests/fixtures/ncore-search-matrix.json`
- Test: `tests/ncore/client.test.ts`

**Interfaces:**
- Consumes: `NcoreResult`, `NCORE_MOVIE_CATEGORIES` (Task 2), `NcoreAuthError` (Task 1)
- Produces:
```ts
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>
export interface NcoreCredentials { user: string; pass: string }
export interface NcoreClientOptions {
  baseUrl?: string                       // default 'https://ncore.pro'
  fetch?: FetchLike                      // default global fetch
  loadCookies: () => string | null       // persisted "a=b; c=d"
  saveCookies: (cookies: string) => void
  getCredentials: () => Promise<NcoreCredentials | null>
}
export class NcoreClient {
  constructor(opts: NcoreClientOptions)
  login(user: string, pass: string): Promise<void>                // throws NcoreAuthError
  search(query: string, by: 'imdb' | 'name'): Promise<NcoreResult[]>
  downloadTorrent(downloadUrl: string): Promise<Buffer>
}
```

- [ ] **Step 1: Create the fixture (fake passkey)**

`tests/fixtures/ncore-search-matrix.json`:
```json
{
  "results": [
    { "torrent_id": "3951786", "category": "hd_hun", "release_name": "The.Matrix.1999.1080p.UHD.BluRay.DDP.7.1.DoVi-HDR.x265.HuN-GOODWILL", "details_url": "https://ncore.pro/torrents.php?action=details&id=3951786", "download_url": "https://ncore.pro/torrents.php?action=download&id=3951786&key=00000000000000000000000000000000", "freeleech": true, "imdb_id": "tt0133093", "imdb_rating": "8.7", "size": "24443440997", "type": "movie", "leechers": "1", "seeders": "161" },
    { "torrent_id": "3337485", "category": "xvid_hun", "release_name": "The.Matrix.1999.REMASTERED.BDRip.x264.HuN-prldm", "details_url": "https://ncore.pro/torrents.php?action=details&id=3337485", "download_url": "https://ncore.pro/torrents.php?action=download&id=3337485&key=00000000000000000000000000000000", "freeleech": false, "imdb_id": "tt0133093", "imdb_rating": "8.7", "size": "2100000000", "type": "movie", "leechers": "15", "seeders": "482" },
    { "torrent_id": "1111111", "category": "hd", "release_name": "The.Matrix.1999.BDRip.x264-boOk", "details_url": "https://ncore.pro/torrents.php?action=details&id=1111111", "download_url": "https://ncore.pro/torrents.php?action=download&id=1111111&key=00000000000000000000000000000000", "freeleech": false, "imdb_id": false, "imdb_rating": null, "size": "1400000000", "type": "movie", "leechers": "2", "seeders": "27" }
  ],
  "total_results": "3",
  "onpage": 3,
  "perpage": "100"
}
```

- [ ] **Step 2: Write failing tests**

`tests/ncore/client.test.ts`:
```ts
import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import { NcoreClient } from '../../src/ncore/client.ts'
import type { FetchLike } from '../../src/ncore/client.ts'
import { NcoreAuthError } from '../../src/errors.ts'

const fixture = fs.readFileSync(new URL('../fixtures/ncore-search-matrix.json', import.meta.url), 'utf8')

interface Call { url: string; method: string; body: string | null; cookie: string | null }

function fakeFetch(responses: (() => Response)[]): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = []
  const fetch: FetchLike = async (url, init) => {
    const headers = new Headers(init?.headers)
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? String(init.body) : null, cookie: headers.get('cookie') })
    const next = responses.shift()
    if (!next) throw new Error(`unexpected request ${url}`)
    return next()
  }
  return { fetch, calls }
}

const redirect = (location: string, cookies: string[] = []) => () =>
  new Response(null, { status: 302, headers: [['location', location], ...cookies.map((c) => ['set-cookie', c] as [string, string])] })
const json = (body: string) => () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })
const html = (body: string) => () => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } })

function client(responses: (() => Response)[], creds: { user: string; pass: string } | null = { user: 'u', pass: 'p' }) {
  const { fetch, calls } = fakeFetch(responses)
  let saved: string | null = null
  const getCredentials = vi.fn(async () => creds)
  const c = new NcoreClient({ fetch, loadCookies: () => saved, saveCookies: (s) => { saved = s }, getCredentials })
  return { c, calls, getCredentials, saved: () => saved }
}

describe('NcoreClient.login', () => {
  it('posts the login form and stores the session cookie', async () => {
    const { c, calls, saved } = client([redirect('index.php', ['PHPSESSID=abc123; path=/; HttpOnly'])])
    await c.login('user1', 'secret')
    expect(calls[0].url).toBe('https://ncore.pro/login.php')
    expect(calls[0].method).toBe('POST')
    const form = new URLSearchParams(calls[0].body!)
    expect(Object.fromEntries(form)).toEqual({ set_lang: 'hu', submitted: '1', nev: 'user1', pass: 'secret', ne_leptessen_ki: '1' })
    expect(saved()).toBe('PHPSESSID=abc123')
  })

  it('throws NcoreAuthError when redirected back to login', async () => {
    const { c } = client([redirect('login.php?problema_belepes=1')])
    await expect(c.login('u', 'bad')).rejects.toBeInstanceOf(NcoreAuthError)
  })

  it('throws NcoreAuthError when the login page is re-rendered', async () => {
    const { c } = client([html('<form action="login.php"><input name="nev"></form>')])
    await expect(c.login('u', 'bad')).rejects.toBeInstanceOf(NcoreAuthError)
  })
})

describe('NcoreClient.search', () => {
  it('queries by imdb across movie categories and returns results', async () => {
    const { c, calls } = client([redirect('index.php', ['PHPSESSID=s1']), json(fixture)])
    await c.login('u', 'p')
    const results = await c.search('tt0133093', 'imdb')
    expect(results).toHaveLength(3)
    expect(results[0].torrent_id).toBe('3951786')
    const url = new URL(calls[1].url)
    expect(url.pathname).toBe('/torrents.php')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      mire: 'tt0133093', miben: 'imdb', tipus: 'kivalasztottak_kozott', kivalasztott_tipus: 'hd_hun,hd,xvid_hun,xvid', jsons: 'true',
    })
    expect(calls[1].cookie).toBe('PHPSESSID=s1')
  })

  it('returns [] when nCore answers with no results / non-JSON', async () => {
    const { c } = client([json('{"results":[]}'), html('<p>Nincs találat</p>')])
    expect(await c.search('x', 'name')).toEqual([])
    expect(await c.search('y', 'name')).toEqual([])
  })

  it('relogs in once when session expired, then retries', async () => {
    const { c, calls, getCredentials } = client([
      redirect('login.php'),
      redirect('index.php', ['PHPSESSID=fresh']),
      json(fixture),
    ])
    const results = await c.search('tt0133093', 'imdb')
    expect(results).toHaveLength(3)
    expect(getCredentials).toHaveBeenCalledTimes(1)
    expect(calls.map((x) => x.method)).toEqual(['GET', 'POST', 'GET'])
    expect(calls[2].cookie).toBe('PHPSESSID=fresh')
  })

  it('throws NcoreAuthError when relogin fails', async () => {
    const { c } = client([redirect('login.php'), redirect('login.php?problema_belepes=1')])
    await expect(c.search('tt1', 'imdb')).rejects.toBeInstanceOf(NcoreAuthError)
  })

  it('throws NcoreAuthError when no credentials are stored', async () => {
    const { c } = client([redirect('login.php')], null)
    await expect(c.search('tt1', 'imdb')).rejects.toBeInstanceOf(NcoreAuthError)
  })
})

describe('NcoreClient.downloadTorrent', () => {
  it('returns the bencoded torrent bytes', async () => {
    const { c, calls } = client([() => new Response(Buffer.from('d8:announce3:urle'), { status: 200 })])
    const buf = await c.downloadTorrent('https://ncore.pro/torrents.php?action=download&id=1&key=00000000000000000000000000000000')
    expect(buf.toString()).toBe('d8:announce3:urle')
    expect(calls[0].url).toBe('https://ncore.pro/torrents.php?action=download&id=1&key=00000000000000000000000000000000')
  })

  it('refuses non-nCore hosts', async () => {
    const { c } = client([])
    await expect(c.downloadTorrent('https://evil.example/x.torrent')).rejects.toThrow(/nCore/)
  })

  it('rejects responses that are not torrent files', async () => {
    const { c } = client([html('<html>error</html>')])
    await expect(c.downloadTorrent('https://ncore.pro/torrents.php?action=download&id=1&key=0')).rejects.toThrow(/torrent file/)
  })
})
```

- [ ] **Step 3: Run to verify failure**

Run: `npx vitest run tests/ncore/client.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 4: Implement the client**

`src/ncore/client.ts`:
```ts
import { NcoreAuthError } from '../errors.ts'
import { NCORE_MOVIE_CATEGORIES } from './types.ts'
import type { NcoreResult } from './types.ts'

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export interface NcoreCredentials {
  user: string
  pass: string
}

export interface NcoreClientOptions {
  baseUrl?: string
  fetch?: FetchLike
  loadCookies: () => string | null
  saveCookies: (cookies: string) => void
  getCredentials: () => Promise<NcoreCredentials | null>
}

interface RawResponse {
  status: number
  location: string
  contentType: string
  body: Buffer
}

function parseCookieHeader(header: string): Map<string, string> {
  const jar = new Map<string, string>()
  for (const part of header.split(';')) {
    const i = part.indexOf('=')
    if (i > 0) jar.set(part.slice(0, i).trim(), part.slice(i + 1).trim())
  }
  return jar
}

function serializeCookies(jar: Map<string, string>): string {
  return [...jar].map(([k, v]) => `${k}=${v}`).join('; ')
}

export class NcoreClient {
  private readonly baseUrl: string
  private readonly fetchFn: FetchLike
  private readonly opts: NcoreClientOptions
  private readonly jar: Map<string, string>

  constructor(opts: NcoreClientOptions) {
    this.opts = opts
    this.baseUrl = opts.baseUrl ?? 'https://ncore.pro'
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init))
    this.jar = parseCookieHeader(opts.loadCookies() ?? '')
  }

  async login(user: string, pass: string): Promise<void> {
    this.jar.clear()
    const body = new URLSearchParams({ set_lang: 'hu', submitted: '1', nev: user, pass, ne_leptessen_ki: '1' })
    const res = await this.request('/login.php', {
      method: 'POST',
      body: body.toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    })
    const redirected = res.status >= 300 && res.status < 400
    if (!redirected || res.location.includes('login.php')) throw new NcoreAuthError()
    this.opts.saveCookies(serializeCookies(this.jar))
  }

  async search(query: string, by: 'imdb' | 'name'): Promise<NcoreResult[]> {
    const params = new URLSearchParams({
      mire: query,
      miben: by,
      tipus: 'kivalasztottak_kozott',
      kivalasztott_tipus: NCORE_MOVIE_CATEGORIES.join(','),
      jsons: 'true',
    })
    const res = await this.authed(`/torrents.php?${params}`)
    let data: unknown
    try {
      data = JSON.parse(res.body.toString('utf8'))
    } catch {
      return []
    }
    const results = (data as { results?: unknown }).results
    return Array.isArray(results) ? (results as NcoreResult[]) : []
  }

  async downloadTorrent(downloadUrl: string): Promise<Buffer> {
    const url = new URL(downloadUrl)
    if (url.host !== new URL(this.baseUrl).host) throw new Error('Refusing to download a torrent from a non-nCore host')
    const res = await this.authed(url.pathname + url.search)
    if (res.body[0] !== 0x64) throw new Error('nCore did not return a torrent file')
    return res.body
  }

  private isLoginResponse(res: RawResponse): boolean {
    if (res.status >= 300 && res.status < 400) return res.location.includes('login.php')
    if (!res.contentType.includes('text/html')) return false
    const text = res.body.toString('utf8')
    return text.includes('name="nev"') && text.includes('login.php')
  }

  private async authed(path: string): Promise<RawResponse> {
    let res = await this.request(path)
    if (this.isLoginResponse(res)) {
      const creds = await this.opts.getCredentials()
      if (!creds) throw new NcoreAuthError('No stored nCore credentials')
      await this.login(creds.user, creds.pass)
      res = await this.request(path)
      if (this.isLoginResponse(res)) throw new NcoreAuthError('nCore session could not be restored')
    }
    if (res.status >= 400) throw new Error(`nCore request failed: HTTP ${res.status}`)
    return res
  }

  private async request(path: string, init: RequestInit = {}): Promise<RawResponse> {
    const headers = new Headers(init.headers)
    if (this.jar.size > 0) headers.set('cookie', serializeCookies(this.jar))
    headers.set('user-agent', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ncore-streamer')
    const res = await this.fetchFn(this.baseUrl + path, { ...init, headers, redirect: 'manual' })
    const setCookies = res.headers.getSetCookie()
    for (const sc of setCookies) {
      const pair = sc.split(';')[0]
      const i = pair.indexOf('=')
      if (i <= 0) continue
      const name = pair.slice(0, i).trim()
      const value = pair.slice(i + 1).trim()
      if (value === '' || value === 'deleted') this.jar.delete(name)
      else this.jar.set(name, value)
    }
    if (setCookies.length > 0) this.opts.saveCookies(serializeCookies(this.jar))
    return {
      status: res.status,
      location: res.headers.get('location') ?? '',
      contentType: res.headers.get('content-type') ?? '',
      body: Buffer.from(await res.arrayBuffer()),
    }
  }
}
```

- [ ] **Step 5: Run tests**

Run: `npx vitest run tests/ncore`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/ncore/client.ts tests/ncore/client.test.ts tests/fixtures/ncore-search-matrix.json
git commit -m "feat(ncore): HTTP client with cookie jar, silent relogin, JSON search, torrent download"
```

---
### Task 4: TMDB client with SQLite cache

**Files:**
- Create: `src/tmdb/client.ts`
- Test: `tests/tmdb/client.test.ts`

**Interfaces:**
- Consumes: `Db`, `cachedJson` (Task 1), `FetchLike` (Task 3), `Lang` (Task 2), `TmdbAuthError`, `NotConfiguredError` (Task 1)
- Produces:
```ts
export interface MovieSummary { id: number; title: string; originalTitle: string; year: number | null; overview: string; posterPath: string | null; backdropPath: string | null; rating: number; genreIds: number[] }
export interface CastMember { name: string; character: string; profilePath: string | null }
export interface Genre { id: number; name: string }
export interface MovieDetails extends MovieSummary { imdbId: string | null; runtime: number | null; genres: Genre[]; cast: CastMember[]; trailerKey: string | null }
export type ListKind = 'trending' | 'popular' | 'top_rated' | 'now_playing'
export interface TmdbClientOptions { db: Db; getKey: () => string | null; getLang: () => Lang; fetch?: FetchLike; now?: () => number; baseUrl?: string }
export class TmdbClient {
  constructor(opts: TmdbClientOptions)
  validateKey(key: string): Promise<boolean>
  list(kind: ListKind, page?: number): Promise<MovieSummary[]>
  discoverGenre(genreId: number, page?: number): Promise<MovieSummary[]>
  search(query: string, page?: number): Promise<MovieSummary[]>
  genres(): Promise<Genre[]>
  details(id: number): Promise<MovieDetails>
}
```
TTLs: lists 6 h, search 24 h, details & genres 7 days. Cache keys include the language. Key auth: a key longer than 40 chars is a v4 read-access token (`Authorization: Bearer`), otherwise a v3 key (`api_key` query param).

- [ ] **Step 1: Write failing tests**

`tests/tmdb/client.test.ts`:
```ts
import { describe, it, expect } from 'vitest'
import { openDb } from '../../src/db/index.ts'
import { TmdbClient } from '../../src/tmdb/client.ts'
import type { FetchLike } from '../../src/ncore/client.ts'
import { NotConfiguredError, TmdbAuthError } from '../../src/errors.ts'

const movieRaw = {
  id: 603, title: 'Mátrix', original_title: 'The Matrix', release_date: '1999-03-31', overview: '',
  poster_path: '/p.jpg', backdrop_path: '/b.jpg', vote_average: 8.2, genres: [{ id: 28, name: 'Akció' }],
  imdb_id: 'tt0133093', runtime: 136,
  credits: { cast: [{ name: 'Keanu Reeves', character: 'Neo', profile_path: '/k.jpg' }] },
  videos: { results: [{ site: 'YouTube', type: 'Teaser', key: 'tz' }, { site: 'YouTube', type: 'Trailer', key: 'tr' }] },
}

function setup(key: string | null = 'abc', routes: Record<string, unknown> = {}, status = 200) {
  const urls: URL[] = []
  const headers: Headers[] = []
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input)
    urls.push(url)
    headers.push(new Headers(init?.headers))
    const body = routes[`${url.pathname}|${url.searchParams.get('language')}`] ?? routes[url.pathname]
    return new Response(JSON.stringify(body ?? {}), { status })
  }
  let now = 0
  const db = openDb(':memory:')
  const client = new TmdbClient({ db, getKey: () => key, getLang: () => 'hu', fetch, now: () => now })
  return { client, urls, headers, advance: (ms: number) => { now += ms } }
}

describe('TmdbClient', () => {
  it('maps list results and caches them', async () => {
    const { client, urls } = setup('abc', {
      '/3/trending/movie/week': { results: [{ id: 1, title: 'A', original_title: 'A', release_date: '2020-01-02', overview: 'o', poster_path: null, backdrop_path: null, vote_average: 7, genre_ids: [1] }] },
    })
    const a = await client.list('trending')
    const b = await client.list('trending')
    expect(a).toEqual([{ id: 1, title: 'A', originalTitle: 'A', year: 2020, overview: 'o', posterPath: null, backdropPath: null, rating: 7, genreIds: [1] }])
    expect(b).toEqual(a)
    expect(urls).toHaveLength(1)
    expect(urls[0].searchParams.get('language')).toBe('hu-HU')
    expect(urls[0].searchParams.get('api_key')).toBe('abc')
  })

  it('refetches lists after 6 hours', async () => {
    const { client, urls, advance } = setup('abc', { '/3/movie/popular': { results: [] } })
    await client.list('popular')
    advance(6 * 3600_000 + 1)
    await client.list('popular')
    expect(urls).toHaveLength(2)
  })

  it('uses bearer auth for long v4 tokens', async () => {
    const token = 'x'.repeat(60)
    const { client, urls, headers } = setup(token, { '/3/movie/popular': { results: [] } })
    await client.list('popular')
    expect(urls[0].searchParams.has('api_key')).toBe(false)
    expect(headers[0].get('authorization')).toBe(`Bearer ${token}`)
  })

  it('details: maps imdb id, cast, trailer and falls back to english overview', async () => {
    const { client } = setup('abc', {
      '/3/movie/603|hu-HU': movieRaw,
      '/3/movie/603|en-US': { ...movieRaw, overview: 'A hacker learns the truth.' },
    })
    const d = await client.details(603)
    expect(d).toMatchObject({
      id: 603, title: 'Mátrix', originalTitle: 'The Matrix', year: 1999, imdbId: 'tt0133093', runtime: 136,
      overview: 'A hacker learns the truth.', trailerKey: 'tr', genreIds: [28], genres: [{ id: 28, name: 'Akció' }],
      cast: [{ name: 'Keanu Reeves', character: 'Neo', profilePath: '/k.jpg' }],
    })
  })

  it('normalizes search queries for caching', async () => {
    const { client, urls } = setup('abc', { '/3/search/movie': { results: [] } })
    await client.search('  Matrix ')
    await client.search('matrix')
    expect(urls).toHaveLength(1)
    expect(urls[0].searchParams.get('query')).toBe('matrix')
  })

  it('throws NotConfiguredError without a key and TmdbAuthError on 401', async () => {
    await expect(setup(null).client.list('popular')).rejects.toBeInstanceOf(NotConfiguredError)
    await expect(setup('bad', {}, 401).client.list('popular')).rejects.toBeInstanceOf(TmdbAuthError)
  })

  it('validateKey reflects HTTP status', async () => {
    expect(await setup('abc', {}, 200).client.validateKey('abc')).toBe(true)
    expect(await setup('abc', {}, 401).client.validateKey('bad')).toBe(false)
  })
})
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run tests/tmdb`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement**

`src/tmdb/client.ts`:
```ts
import type { Db } from '../db/index.ts'
import { cachedJson } from '../db/cache.ts'
import { NotConfiguredError, TmdbAuthError } from '../errors.ts'
import type { FetchLike } from '../ncore/client.ts'
import type { Lang } from '../ncore/types.ts'

export interface MovieSummary {
  id: number
  title: string
  originalTitle: string
  year: number | null
  overview: string
  posterPath: string | null
  backdropPath: string | null
  rating: number
  genreIds: number[]
}

export interface CastMember {
  name: string
  character: string
  profilePath: string | null
}

export interface Genre {
  id: number
  name: string
}

export interface MovieDetails extends MovieSummary {
  imdbId: string | null
  runtime: number | null
  genres: Genre[]
  cast: CastMember[]
  trailerKey: string | null
}

export type ListKind = 'trending' | 'popular' | 'top_rated' | 'now_playing'

export interface TmdbClientOptions {
  db: Db
  getKey: () => string | null
  getLang: () => Lang
  fetch?: FetchLike
  now?: () => number
  baseUrl?: string
}

const HOUR = 3600_000
const LIST_TTL = 6 * HOUR
const SEARCH_TTL = 24 * HOUR
const LONG_TTL = 7 * 24 * HOUR

// Raw TMDB payloads are loosely typed on purpose; they're mapped immediately.
type Raw = Record<string, any>

const langTag = (lang: Lang): string => (lang === 'hu' ? 'hu-HU' : 'en-US')

function toSummary(r: Raw): MovieSummary {
  return {
    id: r.id,
    title: r.title ?? r.original_title ?? '',
    originalTitle: r.original_title ?? r.title ?? '',
    year: r.release_date ? Number(String(r.release_date).slice(0, 4)) : null,
    overview: r.overview ?? '',
    posterPath: r.poster_path ?? null,
    backdropPath: r.backdrop_path ?? null,
    rating: r.vote_average ?? 0,
    genreIds: r.genre_ids ?? (r.genres ?? []).map((g: Genre) => g.id),
  }
}

function toDetails(r: Raw, overview: string): MovieDetails {
  const trailer = (r.videos?.results ?? []).find((v: Raw) => v.site === 'YouTube' && v.type === 'Trailer')
  return {
    ...toSummary(r),
    overview,
    imdbId: r.imdb_id ?? null,
    runtime: r.runtime ?? null,
    genres: (r.genres ?? []).map((g: Raw) => ({ id: g.id, name: g.name })),
    cast: (r.credits?.cast ?? []).slice(0, 12).map((c: Raw) => ({ name: c.name, character: c.character ?? '', profilePath: c.profile_path ?? null })),
    trailerKey: trailer?.key ?? null,
  }
}

export class TmdbClient {
  private readonly opts: TmdbClientOptions
  private readonly fetchFn: FetchLike
  private readonly baseUrl: string
  private readonly now: () => number

  constructor(opts: TmdbClientOptions) {
    this.opts = opts
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init))
    this.baseUrl = opts.baseUrl ?? 'https://api.themoviedb.org'
    this.now = opts.now ?? Date.now
  }

  async validateKey(key: string): Promise<boolean> {
    const res = await this.raw('/3/configuration', {}, key)
    return res.ok
  }

  list(kind: ListKind, page = 1): Promise<MovieSummary[]> {
    const path = kind === 'trending' ? '/3/trending/movie/week' : `/3/movie/${kind}`
    return this.cachedList(`list:${kind}:${page}`, path, { page: String(page) }, LIST_TTL)
  }

  discoverGenre(genreId: number, page = 1): Promise<MovieSummary[]> {
    return this.cachedList(
      `genre:${genreId}:${page}`,
      '/3/discover/movie',
      { with_genres: String(genreId), sort_by: 'popularity.desc', 'vote_count.gte': '100', page: String(page) },
      LIST_TTL,
    )
  }

  search(query: string, page = 1): Promise<MovieSummary[]> {
    const q = query.trim().toLowerCase()
    return this.cachedList(`search:${q}:${page}`, '/3/search/movie', { query: q, include_adult: 'false', page: String(page) }, SEARCH_TTL)
  }

  genres(): Promise<Genre[]> {
    const lang = this.opts.getLang()
    return cachedJson(this.opts.db, `genres:${lang}`, LONG_TTL, this.now(), async () => {
      const raw = await this.get('/3/genre/movie/list', {})
      return (raw.genres ?? []).map((g: Raw) => ({ id: g.id, name: g.name }))
    })
  }

  details(id: number): Promise<MovieDetails> {
    const lang = this.opts.getLang()
    return cachedJson(this.opts.db, `details:${id}:${lang}`, LONG_TTL, this.now(), async () => {
      const raw = await this.get(`/3/movie/${id}`, { append_to_response: 'credits,videos', include_video_language: `${lang},en,null` })
      let overview: string = raw.overview ?? ''
      if (!overview && lang !== 'en') overview = (await this.get(`/3/movie/${id}`, {}, 'en-US')).overview ?? ''
      return toDetails(raw, overview)
    })
  }

  private cachedList(key: string, path: string, params: Record<string, string>, ttl: number): Promise<MovieSummary[]> {
    const lang = this.opts.getLang()
    return cachedJson(this.opts.db, `${key}:${lang}`, ttl, this.now(), async () => {
      const raw = await this.get(path, params)
      return (raw.results ?? []).map(toSummary)
    })
  }

  private async get(path: string, params: Record<string, string>, language = langTag(this.opts.getLang())): Promise<Raw> {
    const key = this.opts.getKey()
    if (!key) throw new NotConfiguredError('TMDB API key missing')
    const res = await this.raw(path, { ...params, language }, key)
    if (res.status === 401) throw new TmdbAuthError()
    if (!res.ok) throw new Error(`TMDB request failed: HTTP ${res.status}`)
    return (await res.json()) as Raw
  }

  private raw(path: string, params: Record<string, string>, key: string): Promise<Response> {
    const url = new URL(this.baseUrl + path)
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
    const headers: Record<string, string> = { accept: 'application/json' }
    if (key.length > 40) headers.authorization = `Bearer ${key}`
    else url.searchParams.set('api_key', key)
    return this.fetchFn(url.toString(), { headers })
  }
}
```

- [ ] **Step 4: Run tests**

Run: `npx vitest run tests/tmdb`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/tmdb tests/tmdb
git commit -m "feat(tmdb): TMDB client with cached lists, search, details and genres"
```

---
### Task 5: Settings, Keychain secret store, setup & settings API

**Files:**
- Create: `src/settings/keychain.ts`, `src/settings/settings.ts`, `src/api/setup.ts`
- Modify: `src/app.ts`, `src/main.ts`
- Test: `tests/settings/keychain.test.ts`, `tests/settings/settings.test.ts`, `tests/api/setup.test.ts`

**Interfaces:**
- Consumes: `Db` (Task 1), `NcoreClient.login` (Task 3), `TmdbClient.validateKey` (Task 4), `Lang`, `Resolution` (Task 2)
- Produces:
```ts
// keychain.ts
export interface SecretStore { get(account: string): Promise<string | null>; set(account: string, secret: string): Promise<void>; delete(account: string): Promise<void> }
export type Runner = (cmd: string, args: string[]) => Promise<{ stdout: string; code: number }>
export function macKeychain(service?: string, run?: Runner): SecretStore     // service default 'ncore-streamer'
export function memorySecretStore(): SecretStore
// settings.ts
export interface Settings { tmdbKey: string | null; lang: Lang; maxResolution: Resolution; cacheLimitGb: number; showAllReleases: boolean; ncoreUser: string | null }
export const DEFAULT_SETTINGS: Settings
export class SettingsStore { constructor(db: Db); get(): Settings; update(patch: Partial<Settings>): Settings }
export function loadNcoreCookies(db: Db): string | null
export function saveNcoreCookies(db: Db, cookies: string, now?: number): void
export function clearNcoreCookies(db: Db): void
// api/setup.ts
export interface SetupDeps { settings: SettingsStore; secrets: SecretStore; ncore: Pick<NcoreClient, 'login'>; tmdb: Pick<TmdbClient, 'validateKey'>; db: Db }
export function registerSetupRoutes(app: FastifyInstance, deps: SetupDeps): void
```
- HTTP:
  - `GET /api/status` → `{ configured: boolean; ncoreUser: string | null }` (configured = tmdbKey && ncoreUser && keychain has password)
  - `POST /api/setup` body `{ ncoreUser, ncorePass, tmdbKey, lang }` → 200 `{ ok: true }` | 400 `{ error: 'tmdb_key_invalid' }` | 401 `{ error: 'ncore_auth' }`
  - `GET /api/settings` → `Settings` with `tmdbKey` masked to `'••••' + last 4` (never the full key)
  - `PUT /api/settings` body `Partial<Omit<Settings,'ncoreUser'>>` → masked `Settings`; a new `tmdbKey` is validated first (400 `tmdb_key_invalid`)
  - `POST /api/logout` → deletes Keychain password + cookies, clears `ncoreUser` → `{ ok: true }`

- [ ] **Step 1: Write failing keychain tests**

`tests/settings/keychain.test.ts`:
```ts
import { describe, it, expect } from 'vitest'
import { macKeychain, memorySecretStore } from '../../src/settings/keychain.ts'
import type { Runner } from '../../src/settings/keychain.ts'

describe('macKeychain', () => {
  it('reads, writes and deletes via the security CLI', async () => {
    const calls: string[][] = []
    const run: Runner = async (cmd, args) => {
      calls.push([cmd, ...args])
      if (args[0] === 'find-generic-password') return { stdout: 'pw\n', code: 0 }
      return { stdout: '', code: 0 }
    }
    const kc = macKeychain('svc', run)
    await kc.set('alice', 's3cret')
    expect(await kc.get('alice')).toBe('pw')
    await kc.delete('alice')
    expect(calls).toEqual([
      ['security', 'add-generic-password', '-U', '-s', 'svc', '-a', 'alice', '-w', 's3cret'],
      ['security', 'find-generic-password', '-s', 'svc', '-a', 'alice', '-w'],
      ['security', 'delete-generic-password', '-s', 'svc', '-a', 'alice'],
    ])
  })

  it('returns null when the item is missing (exit 44)', async () => {
    const kc = macKeychain('svc', async () => ({ stdout: '', code: 44 }))
    expect(await kc.get('bob')).toBeNull()
  })

  it('throws when writing fails', async () => {
    const kc = macKeychain('svc', async () => ({ stdout: '', code: 1 }))
    await expect(kc.set('a', 'b')).rejects.toThrow(/Keychain/)
  })
})

describe('memorySecretStore', () => {
  it('stores secrets in memory', async () => {
    const s = memorySecretStore()
    await s.set('a', '1')
    expect(await s.get('a')).toBe('1')
    await s.delete('a')
    expect(await s.get('a')).toBeNull()
  })
})
```

- [ ] **Step 2: Write failing settings tests**

`tests/settings/settings.test.ts`:
```ts
import { describe, it, expect } from 'vitest'
import { openDb } from '../../src/db/index.ts'
import { DEFAULT_SETTINGS, SettingsStore, clearNcoreCookies, loadNcoreCookies, saveNcoreCookies } from '../../src/settings/settings.ts'

describe('SettingsStore', () => {
  it('returns defaults, then persisted patches', () => {
    const db = openDb(':memory:')
    const s = new SettingsStore(db)
    expect(s.get()).toEqual(DEFAULT_SETTINGS)
    expect(DEFAULT_SETTINGS).toEqual({ tmdbKey: null, lang: 'hu', maxResolution: '1080p', cacheLimitGb: 100, showAllReleases: false, ncoreUser: null })
    s.update({ lang: 'en', cacheLimitGb: 50 })
    expect(new SettingsStore(db).get()).toMatchObject({ lang: 'en', cacheLimitGb: 50, maxResolution: '1080p' })
  })

  it('ignores unknown keys', () => {
    const s = new SettingsStore(openDb(':memory:'))
    s.update({ bogus: 1 } as never)
    expect(s.get()).toEqual(DEFAULT_SETTINGS)
  })
})

describe('nCore cookies', () => {
  it('saves, loads and clears', () => {
    const db = openDb(':memory:')
    expect(loadNcoreCookies(db)).toBeNull()
    saveNcoreCookies(db, 'PHPSESSID=a', 1)
    saveNcoreCookies(db, 'PHPSESSID=b', 2)
    expect(loadNcoreCookies(db)).toBe('PHPSESSID=b')
    clearNcoreCookies(db)
    expect(loadNcoreCookies(db)).toBeNull()
  })
})
```

- [ ] **Step 3: Write failing API tests**

`tests/api/setup.test.ts`:
```ts
import { describe, it, expect, vi } from 'vitest'
import Fastify from 'fastify'
import { openDb } from '../../src/db/index.ts'
import { SettingsStore, loadNcoreCookies, saveNcoreCookies } from '../../src/settings/settings.ts'
import { memorySecretStore } from '../../src/settings/keychain.ts'
import { registerSetupRoutes } from '../../src/api/setup.ts'
import { NcoreAuthError } from '../../src/errors.ts'

function setup(opts: { loginOk?: boolean; keyOk?: boolean } = {}) {
  const db = openDb(':memory:')
  const settings = new SettingsStore(db)
  const secrets = memorySecretStore()
  const ncore = { login: vi.fn(async () => { if (opts.loginOk === false) throw new NcoreAuthError() }) }
  const tmdb = { validateKey: vi.fn(async () => opts.keyOk !== false) }
  const app = Fastify()
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof NcoreAuthError) return reply.code(401).send({ error: 'ncore_auth' })
    return reply.code((err as { statusCode?: number }).statusCode ?? 500).send({ error: String(err) })
  })
  registerSetupRoutes(app, { settings, secrets, ncore, tmdb, db })
  return { app, settings, secrets, ncore, tmdb, db }
}

const body = { ncoreUser: 'alice', ncorePass: 'pw', tmdbKey: 'abcd1234efgh', lang: 'hu' }

describe('setup API', () => {
  it('status is unconfigured initially', async () => {
    const { app } = setup()
    expect((await app.inject('/api/status')).json()).toEqual({ configured: false, ncoreUser: null })
  })

  it('setup logs in, stores password in secret store and becomes configured', async () => {
    const { app, secrets, ncore } = setup()
    const res = await app.inject({ method: 'POST', url: '/api/setup', payload: body })
    expect(res.statusCode).toBe(200)
    expect(ncore.login).toHaveBeenCalledWith('alice', 'pw')
    expect(await secrets.get('alice')).toBe('pw')
    expect((await app.inject('/api/status')).json()).toEqual({ configured: true, ncoreUser: 'alice' })
  })

  it('rejects an invalid TMDB key before logging in', async () => {
    const { app, ncore } = setup({ keyOk: false })
    const res = await app.inject({ method: 'POST', url: '/api/setup', payload: body })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toEqual({ error: 'tmdb_key_invalid' })
    expect(ncore.login).not.toHaveBeenCalled()
  })

  it('returns ncore_auth on bad nCore credentials and stores nothing', async () => {
    const { app, secrets } = setup({ loginOk: false })
    const res = await app.inject({ method: 'POST', url: '/api/setup', payload: body })
    expect(res.statusCode).toBe(401)
    expect(await secrets.get('alice')).toBeNull()
  })

  it('rejects missing fields with 400', async () => {
    const { app } = setup()
    const res = await app.inject({ method: 'POST', url: '/api/setup', payload: { ncoreUser: 'a' } })
    expect(res.statusCode).toBe(400)
  })

  it('settings masks the TMDB key and PUT validates a new one', async () => {
    const { app, tmdb } = setup()
    await app.inject({ method: 'POST', url: '/api/setup', payload: body })
    expect((await app.inject('/api/settings')).json().tmdbKey).toBe('••••efgh')
    const put = await app.inject({ method: 'PUT', url: '/api/settings', payload: { lang: 'en', maxResolution: '2160p' } })
    expect(put.json()).toMatchObject({ lang: 'en', maxResolution: '2160p', tmdbKey: '••••efgh' })
    tmdb.validateKey.mockResolvedValueOnce(false)
    const bad = await app.inject({ method: 'PUT', url: '/api/settings', payload: { tmdbKey: 'nope' } })
    expect(bad.statusCode).toBe(400)
  })

  it('logout removes password and cookies', async () => {
    const { app, secrets, db } = setup()
    await app.inject({ method: 'POST', url: '/api/setup', payload: body })
    saveNcoreCookies(db, 'PHPSESSID=x')
    await app.inject({ method: 'POST', url: '/api/logout' })
    expect(await secrets.get('alice')).toBeNull()
    expect(loadNcoreCookies(db)).toBeNull()
    expect((await app.inject('/api/status')).json()).toEqual({ configured: false, ncoreUser: null })
  })
})
```

- [ ] **Step 4: Run to verify failure**

Run: `npx vitest run tests/settings tests/api/setup.test.ts`
Expected: FAIL — modules not found.

- [ ] **Step 5: Implement keychain**

`src/settings/keychain.ts`:
```ts
import { execFile } from 'node:child_process'

export interface SecretStore {
  get(account: string): Promise<string | null>
  set(account: string, secret: string): Promise<void>
  delete(account: string): Promise<void>
}

export type Runner = (cmd: string, args: string[]) => Promise<{ stdout: string; code: number }>

const defaultRunner: Runner = (cmd, args) =>
  new Promise((resolve) => {
    execFile(cmd, args, (err, stdout) => {
      const code = err ? Number((err as { code?: number }).code ?? 1) : 0
      resolve({ stdout: String(stdout), code })
    })
  })

export function macKeychain(service = 'ncore-streamer', run: Runner = defaultRunner): SecretStore {
  return {
    async get(account) {
      const r = await run('security', ['find-generic-password', '-s', service, '-a', account, '-w'])
      if (r.code !== 0) return null
      return r.stdout.replace(/\n$/, '')
    },
    async set(account, secret) {
      const r = await run('security', ['add-generic-password', '-U', '-s', service, '-a', account, '-w', secret])
      if (r.code !== 0) throw new Error(`Keychain write failed (exit ${r.code})`)
    },
    async delete(account) {
      await run('security', ['delete-generic-password', '-s', service, '-a', account])
    },
  }
}

export function memorySecretStore(): SecretStore {
  const m = new Map<string, string>()
  return {
    async get(account) {
      return m.get(account) ?? null
    },
    async set(account, secret) {
      m.set(account, secret)
    },
    async delete(account) {
      m.delete(account)
    },
  }
}
```

- [ ] **Step 6: Implement settings store**

`src/settings/settings.ts`:
```ts
import type { Db } from '../db/index.ts'
import type { Lang, Resolution } from '../ncore/types.ts'

export interface Settings {
  tmdbKey: string | null
  lang: Lang
  maxResolution: Resolution
  cacheLimitGb: number
  showAllReleases: boolean
  ncoreUser: string | null
}

export const DEFAULT_SETTINGS: Settings = {
  tmdbKey: null,
  lang: 'hu',
  maxResolution: '1080p',
  cacheLimitGb: 100,
  showAllReleases: false,
  ncoreUser: null,
}

const KEYS = Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[]

export class SettingsStore {
  private readonly db: Db

  constructor(db: Db) {
    this.db = db
  }

  get(): Settings {
    const rows = this.db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[]
    const out: Settings = { ...DEFAULT_SETTINGS }
    for (const { key, value } of rows) {
      if ((KEYS as string[]).includes(key)) (out as unknown as Record<string, unknown>)[key] = JSON.parse(value)
    }
    return out
  }

  update(patch: Partial<Settings>): Settings {
    const stmt = this.db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    for (const [key, value] of Object.entries(patch)) {
      if ((KEYS as string[]).includes(key) && value !== undefined) stmt.run(key, JSON.stringify(value))
    }
    return this.get()
  }
}

export function loadNcoreCookies(db: Db): string | null {
  const row = db.prepare('SELECT cookies FROM ncore_session WHERE id = 1').get() as { cookies: string } | undefined
  return row?.cookies ?? null
}

export function saveNcoreCookies(db: Db, cookies: string, now: number = Date.now()): void {
  db.prepare(
    'INSERT INTO ncore_session (id, cookies, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET cookies = excluded.cookies, updated_at = excluded.updated_at',
  ).run(cookies, now)
}

export function clearNcoreCookies(db: Db): void {
  db.prepare('DELETE FROM ncore_session').run()
}
```

- [ ] **Step 7: Implement setup routes**

`src/api/setup.ts`:
```ts
import type { FastifyInstance } from 'fastify'
import type { Db } from '../db/index.ts'
import type { NcoreClient } from '../ncore/client.ts'
import type { TmdbClient } from '../tmdb/client.ts'
import type { SecretStore } from '../settings/keychain.ts'
import { clearNcoreCookies } from '../settings/settings.ts'
import type { Settings, SettingsStore } from '../settings/settings.ts'

export interface SetupDeps {
  settings: SettingsStore
  secrets: SecretStore
  ncore: Pick<NcoreClient, 'login'>
  tmdb: Pick<TmdbClient, 'validateKey'>
  db: Db
}

const setupSchema = {
  body: {
    type: 'object',
    required: ['ncoreUser', 'ncorePass', 'tmdbKey', 'lang'],
    properties: {
      ncoreUser: { type: 'string', minLength: 1 },
      ncorePass: { type: 'string', minLength: 1 },
      tmdbKey: { type: 'string', minLength: 1 },
      lang: { type: 'string', enum: ['hu', 'en'] },
    },
  },
} as const

const settingsSchema = {
  body: {
    type: 'object',
    additionalProperties: false,
    properties: {
      tmdbKey: { type: 'string', minLength: 1 },
      lang: { type: 'string', enum: ['hu', 'en'] },
      maxResolution: { type: 'string', enum: ['2160p', '1080p', '720p', 'SD'] },
      cacheLimitGb: { type: 'number', minimum: 5, maximum: 10000 },
      showAllReleases: { type: 'boolean' },
    },
  },
} as const

function masked(s: Settings): Settings {
  return { ...s, tmdbKey: s.tmdbKey ? `••••${s.tmdbKey.slice(-4)}` : null }
}

export function registerSetupRoutes(app: FastifyInstance, deps: SetupDeps): void {
  const { settings, secrets, ncore, tmdb, db } = deps

  app.get('/api/status', async () => {
    const s = settings.get()
    const pass = s.ncoreUser ? await secrets.get(s.ncoreUser) : null
    return { configured: Boolean(s.tmdbKey && s.ncoreUser && pass), ncoreUser: s.ncoreUser }
  })

  app.post('/api/setup', { schema: setupSchema }, async (req, reply) => {
    const { ncoreUser, ncorePass, tmdbKey, lang } = req.body as { ncoreUser: string; ncorePass: string; tmdbKey: string; lang: 'hu' | 'en' }
    if (!(await tmdb.validateKey(tmdbKey))) return reply.code(400).send({ error: 'tmdb_key_invalid' })
    await ncore.login(ncoreUser, ncorePass)
    await secrets.set(ncoreUser, ncorePass)
    settings.update({ ncoreUser, tmdbKey, lang })
    return { ok: true }
  })

  app.get('/api/settings', async () => masked(settings.get()))

  app.put('/api/settings', { schema: settingsSchema }, async (req, reply) => {
    const patch = req.body as Partial<Settings>
    if (patch.tmdbKey && !(await tmdb.validateKey(patch.tmdbKey))) return reply.code(400).send({ error: 'tmdb_key_invalid' })
    return masked(settings.update(patch))
  })

  app.post('/api/logout', async () => {
    const user = settings.get().ncoreUser
    if (user) await secrets.delete(user)
    clearNcoreCookies(db)
    settings.update({ ncoreUser: null })
    return { ok: true }
  })
}
```

Note: `settings.update({ ncoreUser: null })` must store JSON `null` (the `value !== undefined` check allows `null`).

- [ ] **Step 8: Wire into app and main**

Modify `src/app.ts` — extend `AppDeps` and register:
```ts
import { registerSetupRoutes } from './api/setup.ts'
import type { SetupDeps } from './api/setup.ts'

export interface AppDeps {
  config: Config
  setup: SetupDeps
}
// inside buildApp, after registerHealthRoutes(app):
registerSetupRoutes(app, deps.setup)
```
(remove the `void deps` line.)

Modify `src/main.ts` — after `openDb`, construct services:
```ts
import { SettingsStore, loadNcoreCookies, saveNcoreCookies } from './settings/settings.ts'
import { macKeychain } from './settings/keychain.ts'
import { NcoreClient } from './ncore/client.ts'
import { TmdbClient } from './tmdb/client.ts'

const settings = new SettingsStore(db)
const secrets = macKeychain()
const ncore = new NcoreClient({
  loadCookies: () => loadNcoreCookies(db),
  saveCookies: (c) => saveNcoreCookies(db, c),
  getCredentials: async () => {
    const user = settings.get().ncoreUser
    const pass = user ? await secrets.get(user) : null
    return user && pass ? { user, pass } : null
  },
})
const tmdb = new TmdbClient({ db, getKey: () => settings.get().tmdbKey, getLang: () => settings.get().lang })

const app = buildApp({ config, setup: { settings, secrets, ncore, tmdb, db } })
```
(remove `void db`.)

- [ ] **Step 9: Run tests and typecheck**

Run: `npx vitest run && npx tsc -p tsconfig.json`
Expected: PASS, no type errors.

- [ ] **Step 10: Commit**

```bash
git add -A
git commit -m "feat: settings store, macOS Keychain secrets, setup/settings/logout API"
```

---
### Task 6: Progress, availability & search-history stores; browse/search API

**Files:**
- Create: `src/library/progress.ts`, `src/library/availability.ts`, `src/library/searchHistory.ts`, `src/api/browse.ts`
- Modify: `src/app.ts`, `src/main.ts`
- Test: `tests/library/progress.test.ts`, `tests/library/searchHistory.test.ts`, `tests/api/browse.test.ts`

**Interfaces:**
- Consumes: `Db` (Task 1), `TmdbClient`, `MovieSummary` (Task 4), `Lang` (Task 2)
- Produces:
```ts
// progress.ts
export const WATCHED_RATIO = 0.9
export interface Progress { tmdbId: number; imdbId: string | null; torrentId: string | null; position: number; duration: number; watched: boolean; updatedAt: number }
export interface ProgressInput { tmdbId: number; imdbId?: string | null; torrentId?: string | null; position: number; duration: number }
export class ProgressStore {
  constructor(db: Db, now?: () => number)
  get(tmdbId: number): Progress | null
  save(p: ProgressInput): Progress           // watched becomes true at >= 90 %, stays true
  setWatched(tmdbId: number, watched: boolean): Progress   // false also resets position to 0
  continueWatching(limit?: number): Progress[]  // not watched, position >= 60 s, newest first
  watched(limit?: number): Progress[]            // watched, newest first
  many(tmdbIds: number[]): Map<number, Progress>
}
// availability.ts
export interface Availability { available: boolean; bestSeeders: number; checkedAt: number }
export function getAvailability(db: Db, tmdbIds: number[]): Map<number, Availability>
export function saveAvailability(db: Db, tmdbId: number, imdbId: string | null, a: { available: boolean; bestSeeders: number }, now: number): void
// searchHistory.ts
export class SearchHistory { constructor(db: Db, now?: () => number); record(query: string): void; recent(limit?: number): string[] }
// api/browse.ts
export interface CardMovie extends MovieSummary { progress: { position: number; duration: number; watched: boolean } | null; availability: { available: boolean; checkedAt: number } | null }
export interface Row { id: string; title: string; items: CardMovie[] }
export interface BrowseDeps { tmdb: Pick<TmdbClient, 'list' | 'discoverGenre' | 'genres' | 'search' | 'details'>; progress: ProgressStore; history: SearchHistory; db: Db; getLang: () => Lang }
export function annotate(db: Db, progress: ProgressStore, items: MovieSummary[]): CardMovie[]
export function registerBrowseRoutes(app: FastifyInstance, deps: BrowseDeps): void
```
- HTTP:
  - `GET /api/browse/home` → `{ hero: CardMovie | null; rows: Row[] }` rows in order: `continue` (if any), `trending`, `popular`, `top_rated`, `now_playing`, genre rows for ids `[28, 878, 53, 35, 18, 16, 27, 10749]` that exist in `genres()`, `watched` (if any). Failing rows are dropped; if *every* TMDB row fails, the first error is thrown (so `not_configured` / `tmdb_auth` surface).
  - `GET /api/browse/genre/:id?page=N` → `CardMovie[]`
  - `GET /api/search?q=...&page=N` → `{ results: CardMovie[]; recent: string[] }` (empty/whitespace `q` → `results: []`)
  - `POST /api/search/history` body `{ q }` → `{ ok: true }` (client calls this when a search result is opened)

- [ ] **Step 1: Write failing store tests**

`tests/library/progress.test.ts`:
```ts
import { describe, it, expect } from 'vitest'
import { openDb } from '../../src/db/index.ts'
import { ProgressStore } from '../../src/library/progress.ts'

function store() {
  let t = 1000
  const s = new ProgressStore(openDb(':memory:'), () => t)
  return { s, tick: () => { t += 1000 } }
}

describe('ProgressStore', () => {
  it('saves and reads progress', () => {
    const { s } = store()
    s.save({ tmdbId: 1, imdbId: 'tt1', torrentId: '9', position: 120, duration: 6000 })
    expect(s.get(1)).toEqual({ tmdbId: 1, imdbId: 'tt1', torrentId: '9', position: 120, duration: 6000, watched: false, updatedAt: 1000 })
    expect(s.get(2)).toBeNull()
  })

  it('marks watched at 90 % and keeps it watched', () => {
    const { s } = store()
    expect(s.save({ tmdbId: 1, position: 5400, duration: 6000 }).watched).toBe(true)
    expect(s.save({ tmdbId: 1, position: 10, duration: 6000 }).watched).toBe(true)
  })

  it('keeps imdb/torrent ids when later saves omit them', () => {
    const { s } = store()
    s.save({ tmdbId: 1, imdbId: 'tt1', torrentId: '9', position: 1, duration: 10 })
    expect(s.save({ tmdbId: 1, position: 2, duration: 10 })).toMatchObject({ imdbId: 'tt1', torrentId: '9' })
  })

  it('setWatched toggles; unwatching resets position', () => {
    const { s } = store()
    expect(s.setWatched(5, true)).toMatchObject({ tmdbId: 5, watched: true })
    s.save({ tmdbId: 5, position: 300, duration: 6000 })
    expect(s.setWatched(5, false)).toMatchObject({ watched: false, position: 0 })
  })

  it('continueWatching lists unfinished items >= 60 s, newest first; watched lists finished', () => {
    const { s, tick } = store()
    s.save({ tmdbId: 1, position: 30, duration: 6000 }); tick()
    s.save({ tmdbId: 2, position: 600, duration: 6000 }); tick()
    s.save({ tmdbId: 3, position: 900, duration: 6000 }); tick()
    s.save({ tmdbId: 4, position: 5900, duration: 6000 })
    expect(s.continueWatching().map((p) => p.tmdbId)).toEqual([3, 2])
    expect(s.watched().map((p) => p.tmdbId)).toEqual([4])
    expect([...s.many([1, 4, 99]).keys()].sort()).toEqual([1, 4])
  })
})
```

`tests/library/searchHistory.test.ts`:
```ts
import { it, expect } from 'vitest'
import { openDb } from '../../src/db/index.ts'
import { SearchHistory } from '../../src/library/searchHistory.ts'

it('records normalized queries, most recent first, ignores blanks', () => {
  let t = 0
  const h = new SearchHistory(openDb(':memory:'), () => ++t)
  h.record('Matrix')
  h.record('dune')
  h.record('  matrix ')
  h.record('   ')
  expect(h.recent()).toEqual(['matrix', 'dune'])
  expect(h.recent(1)).toEqual(['matrix'])
})
```

- [ ] **Step 2: Write failing browse API tests**

`tests/api/browse.test.ts`:
```ts
import { describe, it, expect, vi } from 'vitest'
import Fastify from 'fastify'
import { openDb } from '../../src/db/index.ts'
import { ProgressStore } from '../../src/library/progress.ts'
import { SearchHistory } from '../../src/library/searchHistory.ts'
import { saveAvailability } from '../../src/library/availability.ts'
import { registerBrowseRoutes } from '../../src/api/browse.ts'
import type { MovieSummary } from '../../src/tmdb/client.ts'
import { NotConfiguredError } from '../../src/errors.ts'

const m = (id: number, backdrop: string | null = '/b.jpg'): MovieSummary => ({
  id, title: `M${id}`, originalTitle: `M${id}`, year: 2020, overview: '', posterPath: '/p.jpg', backdropPath: backdrop, rating: 7, genreIds: [],
})

function setup(failAll = false) {
  const db = openDb(':memory:')
  const progress = new ProgressStore(db)
  const history = new SearchHistory(db)
  const tmdb = {
    list: vi.fn(async (kind: string) => {
      if (failAll) throw new NotConfiguredError()
      if (kind === 'popular') throw new Error('boom')
      return kind === 'trending' ? [m(1, null), m(2)] : [m(3)]
    }),
    discoverGenre: vi.fn(async (id: number) => { if (failAll) throw new NotConfiguredError(); return [m(100 + id)] }),
    genres: vi.fn(async () => { if (failAll) throw new NotConfiguredError(); return [{ id: 28, name: 'Akció' }, { id: 99, name: 'Dokumentum' }] }),
    search: vi.fn(async () => [m(7)]),
    details: vi.fn(async (id: number) => ({ ...m(id), imdbId: null, runtime: 100, genres: [], cast: [], trailerKey: null })),
  }
  const app = Fastify()
  app.setErrorHandler((err, _req, reply) => reply.code(err instanceof NotConfiguredError ? 409 : 500).send({ error: err.name }))
  registerBrowseRoutes(app, { tmdb, progress, history, db, getLang: () => 'hu' })
  return { app, db, progress, history, tmdb }
}

describe('browse API', () => {
  it('home: hero is first trending item with a backdrop; rows ordered; failed rows dropped', async () => {
    const { app, progress, db } = setup()
    progress.save({ tmdbId: 50, position: 600, duration: 6000 })
    progress.save({ tmdbId: 60, position: 5900, duration: 6000 })
    saveAvailability(db, 2, 'tt2', { available: true, bestSeeders: 10 }, 123)
    const body = (await app.inject('/api/browse/home')).json()
    expect(body.hero.id).toBe(2)
    expect(body.rows.map((r: { id: string }) => r.id)).toEqual(['continue', 'trending', 'top_rated', 'now_playing', 'genre-28', 'watched'])
    expect(body.rows[0].title).toBe('Folytatás')
    expect(body.rows[0].items[0]).toMatchObject({ id: 50, progress: { position: 600, duration: 6000, watched: false } })
    const trending = body.rows[1].items
    expect(trending[1]).toMatchObject({ id: 2, availability: { available: true, checkedAt: 123 }, progress: null })
    expect(trending[0].availability).toBeNull()
  })

  it('home: surfaces configuration errors when every row fails', async () => {
    const { app } = setup(true)
    expect((await app.inject('/api/browse/home')).statusCode).toBe(409)
  })

  it('search returns annotated results and recent queries', async () => {
    const { app, history } = setup()
    history.record('dune')
    const body = (await app.inject('/api/search?q=matrix')).json()
    expect(body.results.map((r: { id: number }) => r.id)).toEqual([7])
    expect(body.recent).toEqual(['dune'])
    expect((await app.inject('/api/search?q=%20')).json().results).toEqual([])
  })

  it('POST /api/search/history records a query', async () => {
    const { app, history } = setup()
    await app.inject({ method: 'POST', url: '/api/search/history', payload: { q: 'Alien' } })
    expect(history.recent()).toEqual(['alien'])
  })

  it('genre endpoint passes page through', async () => {
    const { app, tmdb } = setup()
    await app.inject('/api/browse/genre/28?page=2')
    expect(tmdb.discoverGenre).toHaveBeenCalledWith(28, 2)
  })
})
```

- [ ] **Step 3: Run to verify failure**

Run: `npx vitest run tests/library tests/api/browse.test.ts`
Expected: FAIL — modules not found.

- [ ] **Step 4: Implement stores**

`src/library/progress.ts`:
```ts
import type { Db } from '../db/index.ts'

export const WATCHED_RATIO = 0.9

export interface Progress {
  tmdbId: number
  imdbId: string | null
  torrentId: string | null
  position: number
  duration: number
  watched: boolean
  updatedAt: number
}

export interface ProgressInput {
  tmdbId: number
  imdbId?: string | null
  torrentId?: string | null
  position: number
  duration: number
}

interface Row {
  tmdb_id: number
  imdb_id: string | null
  torrent_id: string | null
  position_s: number
  duration_s: number
  watched: number
  updated_at: number
}

const toProgress = (r: Row): Progress => ({
  tmdbId: r.tmdb_id,
  imdbId: r.imdb_id,
  torrentId: r.torrent_id,
  position: r.position_s,
  duration: r.duration_s,
  watched: r.watched === 1,
  updatedAt: r.updated_at,
})

export class ProgressStore {
  private readonly db: Db
  private readonly now: () => number

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db
    this.now = now
  }

  get(tmdbId: number): Progress | null {
    const row = this.db.prepare('SELECT * FROM progress WHERE tmdb_id = ?').get(tmdbId) as Row | undefined
    return row ? toProgress(row) : null
  }

  save(p: ProgressInput): Progress {
    const prev = this.get(p.tmdbId)
    const watched = (prev?.watched ?? false) || (p.duration > 0 && p.position >= p.duration * WATCHED_RATIO)
    this.write({
      tmdbId: p.tmdbId,
      imdbId: p.imdbId ?? prev?.imdbId ?? null,
      torrentId: p.torrentId ?? prev?.torrentId ?? null,
      position: p.position,
      duration: p.duration,
      watched,
      updatedAt: this.now(),
    })
    return this.get(p.tmdbId)!
  }

  setWatched(tmdbId: number, watched: boolean): Progress {
    const prev = this.get(tmdbId)
    this.write({
      tmdbId,
      imdbId: prev?.imdbId ?? null,
      torrentId: prev?.torrentId ?? null,
      position: watched ? (prev?.position ?? 0) : 0,
      duration: prev?.duration ?? 0,
      watched,
      updatedAt: this.now(),
    })
    return this.get(tmdbId)!
  }

  continueWatching(limit = 20): Progress[] {
    const rows = this.db
      .prepare('SELECT * FROM progress WHERE watched = 0 AND position_s >= 60 ORDER BY updated_at DESC LIMIT ?')
      .all(limit) as unknown as Row[]
    return rows.map(toProgress)
  }

  watched(limit = 40): Progress[] {
    const rows = this.db
      .prepare('SELECT * FROM progress WHERE watched = 1 ORDER BY updated_at DESC LIMIT ?')
      .all(limit) as unknown as Row[]
    return rows.map(toProgress)
  }

  many(tmdbIds: number[]): Map<number, Progress> {
    const out = new Map<number, Progress>()
    if (tmdbIds.length === 0) return out
    const rows = this.db
      .prepare(`SELECT * FROM progress WHERE tmdb_id IN (${tmdbIds.map(() => '?').join(',')})`)
      .all(...tmdbIds) as unknown as Row[]
    for (const r of rows) out.set(r.tmdb_id, toProgress(r))
    return out
  }

  private write(p: Progress): void {
    this.db
      .prepare(
        `INSERT INTO progress (tmdb_id, imdb_id, torrent_id, position_s, duration_s, watched, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tmdb_id) DO UPDATE SET imdb_id = excluded.imdb_id, torrent_id = excluded.torrent_id,
           position_s = excluded.position_s, duration_s = excluded.duration_s, watched = excluded.watched, updated_at = excluded.updated_at`,
      )
      .run(p.tmdbId, p.imdbId, p.torrentId, p.position, p.duration, p.watched ? 1 : 0, p.updatedAt)
  }
}
```

`src/library/availability.ts`:
```ts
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
```

`src/library/searchHistory.ts`:
```ts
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
```

- [ ] **Step 5: Implement browse routes**

`src/api/browse.ts`:
```ts
import type { FastifyInstance } from 'fastify'
import type { Db } from '../db/index.ts'
import { getAvailability } from '../library/availability.ts'
import type { ProgressStore } from '../library/progress.ts'
import type { SearchHistory } from '../library/searchHistory.ts'
import type { Lang } from '../ncore/types.ts'
import type { MovieSummary, TmdbClient } from '../tmdb/client.ts'

export interface CardMovie extends MovieSummary {
  progress: { position: number; duration: number; watched: boolean } | null
  availability: { available: boolean; checkedAt: number } | null
}

export interface Row {
  id: string
  title: string
  items: CardMovie[]
}

export interface BrowseDeps {
  tmdb: Pick<TmdbClient, 'list' | 'discoverGenre' | 'genres' | 'search' | 'details'>
  progress: ProgressStore
  history: SearchHistory
  db: Db
  getLang: () => Lang
}

const GENRE_ROWS = [28, 878, 53, 35, 18, 16, 27, 10749]

const TITLES: Record<Lang, Record<string, string>> = {
  hu: { continue: 'Folytatás', trending: 'Felkapott', popular: 'Népszerű', top_rated: 'Legjobbra értékelt', now_playing: 'Most a mozikban', watched: 'Megnézted' },
  en: { continue: 'Continue watching', trending: 'Trending now', popular: 'Popular', top_rated: 'Top rated', now_playing: 'In cinemas', watched: 'Watched' },
}

export function annotate(db: Db, progress: ProgressStore, items: MovieSummary[]): CardMovie[] {
  const ids = items.map((i) => i.id)
  const prog = progress.many(ids)
  const avail = getAvailability(db, ids)
  return items.map((item) => {
    const p = prog.get(item.id)
    const a = avail.get(item.id)
    return {
      ...item,
      progress: p ? { position: p.position, duration: p.duration, watched: p.watched } : null,
      availability: a ? { available: a.available, checkedAt: a.checkedAt } : null,
    }
  })
}

export function registerBrowseRoutes(app: FastifyInstance, deps: BrowseDeps): void {
  const { tmdb, progress, history, db } = deps

  const summariesFor = async (tmdbIds: number[]): Promise<MovieSummary[]> => {
    const settled = await Promise.allSettled(tmdbIds.map((id) => tmdb.details(id)))
    return settled.flatMap((s) => (s.status === 'fulfilled' ? [s.value] : []))
  }

  app.get('/api/browse/home', async () => {
    const t = TITLES[deps.getLang()]
    const genres = await tmdb.genres().catch(() => [])
    const genreRows = GENRE_ROWS.map((id) => genres.find((g) => g.id === id)).filter((g) => g !== undefined)

    const specs: { id: string; title: string; load: () => Promise<MovieSummary[]> }[] = [
      ...(['trending', 'popular', 'top_rated', 'now_playing'] as const).map((kind) => ({ id: kind, title: t[kind], load: () => tmdb.list(kind) })),
      ...genreRows.map((g) => ({ id: `genre-${g.id}`, title: g.name, load: () => tmdb.discoverGenre(g.id) })),
    ]
    const settled = await Promise.allSettled(specs.map((s) => s.load()))
    if (settled.every((s) => s.status === 'rejected')) throw (settled[0] as PromiseRejectedResult).reason

    const rows: Row[] = []
    const cont = progress.continueWatching()
    if (cont.length) rows.push({ id: 'continue', title: t.continue, items: annotate(db, progress, await summariesFor(cont.map((p) => p.tmdbId))) })
    specs.forEach((s, i) => {
      const r = settled[i]
      if (r.status === 'fulfilled' && r.value.length) rows.push({ id: s.id, title: s.title, items: annotate(db, progress, r.value) })
    })
    const watched = progress.watched()
    if (watched.length) rows.push({ id: 'watched', title: t.watched, items: annotate(db, progress, await summariesFor(watched.map((p) => p.tmdbId))) })

    const trending = rows.find((r) => r.id === 'trending')
    const hero = trending?.items.find((i) => i.backdropPath) ?? null
    return { hero, rows }
  })

  app.get<{ Params: { id: string }; Querystring: { page?: string } }>('/api/browse/genre/:id', async (req) => {
    const items = await tmdb.discoverGenre(Number(req.params.id), Number(req.query.page ?? 1))
    return annotate(db, progress, items)
  })

  app.get<{ Querystring: { q?: string; page?: string } }>('/api/search', async (req) => {
    const q = (req.query.q ?? '').trim()
    const results = q ? annotate(db, progress, await tmdb.search(q, Number(req.query.page ?? 1))) : []
    return { results, recent: history.recent() }
  })

  app.post<{ Body: { q: string } }>(
    '/api/search/history',
    { schema: { body: { type: 'object', required: ['q'], properties: { q: { type: 'string' } } } } },
    async (req) => {
      history.record(req.body.q)
      return { ok: true }
    },
  )
}
```

- [ ] **Step 6: Wire into app and main**

Modify `src/app.ts`:
```ts
import { registerBrowseRoutes } from './api/browse.ts'
import type { BrowseDeps } from './api/browse.ts'
// AppDeps gains:
  browse: BrowseDeps
// buildApp: after registerSetupRoutes:
registerBrowseRoutes(app, deps.browse)
```

Modify `src/main.ts`:
```ts
import { ProgressStore } from './library/progress.ts'
import { SearchHistory } from './library/searchHistory.ts'

const progress = new ProgressStore(db)
const history = new SearchHistory(db)
// buildApp deps gain:
  browse: { tmdb, progress, history, db, getLang: () => settings.get().lang },
```

- [ ] **Step 7: Run tests and typecheck**

Run: `npx vitest run && npx tsc -p tsconfig.json`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add -A
git commit -m "feat: progress/availability/search-history stores and browse + search API"
```

---
### Task 7: Release service (nCore lookup + cache + availability) and movie API

**Files:**
- Create: `src/library/releases.ts`, `src/api/movies.ts`
- Modify: `src/app.ts`, `src/main.ts`
- Test: `tests/library/releases.test.ts`, `tests/api/movies.test.ts`

**Interfaces:**
- Consumes: `NcoreClient.search` (Task 3), `toRelease`, `parseReleaseName` (Task 2), `groupByResolution`, `pickDefault`, `availabilityOf`, `RankPrefs`, `ReleaseGroup` (Task 2), `saveAvailability`, `getAvailability`, `ProgressStore` (Task 6), `TmdbClient.details` (Task 4), `NcoreAuthError` (Task 1)
- Produces:
```ts
// library/releases.ts
export interface MovieRef { tmdbId: number; imdbId: string | null; title: string; originalTitle: string; year: number | null }
export interface ReleaseSnapshot { releases: Release[]; fetchedAt: number | null }
export class ReleaseService {
  constructor(db: Db, ncore: Pick<NcoreClient, 'search'>, now?: () => number)
  cached(tmdbId: number): ReleaseSnapshot
  refresh(movie: MovieRef): Promise<ReleaseSnapshot>     // replaces cached rows, writes availability
  downloadUrl(torrentId: string): string | null           // server-side only
  find(torrentId: string): { tmdbId: number; release: Release } | null
}
// api/movies.ts
export interface ReleasesPayload { groups: ReleaseGroup[]; defaultTorrentId: string | null; fetchedAt: number | null; error?: 'refresh_failed' }
export interface MoviesDeps { tmdb: Pick<TmdbClient, 'details'>; releases: ReleaseService; progress: ProgressStore; db: Db; getPrefs: () => RankPrefs }
export function registerMovieRoutes(app: FastifyInstance, deps: MoviesDeps): void
```
- HTTP:
  - `GET /api/movies/:id` → `{ movie: MovieDetails; releases: ReleasesPayload; progress: Progress | null; availability: Availability | null }` (cached releases only — fast)
  - `GET /api/movies/:id/releases` → fresh nCore lookup → `ReleasesPayload`; on non-auth failure returns cached payload with `error: 'refresh_failed'`; `NcoreAuthError` propagates (401 `ncore_auth`).
  - `POST /api/movies/:id/watched` body `{ watched: boolean }` → `Progress`

- [ ] **Step 1: Write failing ReleaseService tests**

`tests/library/releases.test.ts`:
```ts
import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import { openDb } from '../../src/db/index.ts'
import { ReleaseService } from '../../src/library/releases.ts'
import { getAvailability } from '../../src/library/availability.ts'
import type { NcoreResult } from '../../src/ncore/types.ts'

const fixture = JSON.parse(fs.readFileSync(new URL('../fixtures/ncore-search-matrix.json', import.meta.url), 'utf8')).results as NcoreResult[]
const matrix = { tmdbId: 603, imdbId: 'tt0133093', title: 'Mátrix', originalTitle: 'The Matrix', year: 1999 }

describe('ReleaseService', () => {
  it('refresh searches by imdb, stores releases and availability', async () => {
    const db = openDb(':memory:')
    const search = vi.fn(async () => fixture)
    const svc = new ReleaseService(db, { search }, () => 42)
    const snap = await svc.refresh(matrix)
    expect(search).toHaveBeenCalledWith('tt0133093', 'imdb')
    expect(snap.fetchedAt).toBe(42)
    expect(snap.releases.map((r) => r.torrentId).sort()).toEqual(['1111111', '3337485', '3951786'])
    expect(svc.cached(603).releases).toHaveLength(3)
    expect(getAvailability(db, [603]).get(603)).toEqual({ available: true, bestSeeders: 482, checkedAt: 42 })
    expect(svc.downloadUrl('3951786')).toContain('action=download&id=3951786')
    expect(svc.find('3337485')).toMatchObject({ tmdbId: 603, release: { torrentId: '3337485' } })
  })

  it('falls back to name search filtered by year and imdb id', async () => {
    const db = openDb(':memory:')
    const other: NcoreResult = { ...fixture[0], torrent_id: '9', release_name: 'The.Matrix.Resurrections.2021.1080p.WEB-DL.x264-X', imdb_id: 'tt10838180' }
    const noImdbWrongYear: NcoreResult = { ...fixture[0], torrent_id: '10', release_name: 'The.Matrix.Fan.Edit.2010.1080p-X', imdb_id: false }
    const search = vi.fn(async (_q: string, by: string) => (by === 'imdb' ? [] : [fixture[2], other, noImdbWrongYear]))
    const svc = new ReleaseService(db, { search }, () => 1)
    const snap = await svc.refresh(matrix)
    expect(search).toHaveBeenNthCalledWith(2, 'The Matrix', 'name')
    expect(snap.releases.map((r) => r.torrentId)).toEqual(['1111111'])
  })

  it('records unavailable when nothing found and replaces stale rows', async () => {
    const db = openDb(':memory:')
    let results: NcoreResult[] = fixture
    const svc = new ReleaseService(db, { search: async () => results }, () => 5)
    await svc.refresh(matrix)
    results = []
    const snap = await svc.refresh({ ...matrix, imdbId: null })
    expect(snap.releases).toEqual([])
    expect(svc.cached(603).releases).toEqual([])
    expect(getAvailability(db, [603]).get(603)?.available).toBe(false)
  })

  it('cached() reports null fetchedAt for never-checked movies', () => {
    const svc = new ReleaseService(openDb(':memory:'), { search: async () => [] })
    expect(svc.cached(1)).toEqual({ releases: [], fetchedAt: null })
  })
})
```

- [ ] **Step 2: Write failing movie API tests**

`tests/api/movies.test.ts`:
```ts
import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import Fastify from 'fastify'
import { openDb } from '../../src/db/index.ts'
import { ReleaseService } from '../../src/library/releases.ts'
import { ProgressStore } from '../../src/library/progress.ts'
import { registerMovieRoutes } from '../../src/api/movies.ts'
import { NcoreAuthError } from '../../src/errors.ts'
import type { NcoreResult } from '../../src/ncore/types.ts'

const fixture = JSON.parse(fs.readFileSync(new URL('../fixtures/ncore-search-matrix.json', import.meta.url), 'utf8')).results as NcoreResult[]
const details = { id: 603, title: 'Mátrix', originalTitle: 'The Matrix', year: 1999, overview: '', posterPath: null, backdropPath: null, rating: 8, genreIds: [], imdbId: 'tt0133093', runtime: 136, genres: [], cast: [], trailerKey: null }

function setup(search: () => Promise<NcoreResult[]>) {
  const db = openDb(':memory:')
  const releases = new ReleaseService(db, { search }, () => 7)
  const progress = new ProgressStore(db)
  const app = Fastify()
  app.setErrorHandler((err, _req, reply) => reply.code(err instanceof NcoreAuthError ? 401 : 500).send({ error: err.name }))
  registerMovieRoutes(app, { tmdb: { details: vi.fn(async () => details) }, releases, progress, db, getPrefs: () => ({ lang: 'hu', maxResolution: '1080p', showAll: false }) })
  return { app, progress }
}

describe('movies API', () => {
  it('GET /api/movies/:id returns details with empty cached releases first', async () => {
    const { app } = setup(async () => fixture)
    const body = (await app.inject('/api/movies/603')).json()
    expect(body.movie.imdbId).toBe('tt0133093')
    expect(body.releases).toEqual({ groups: [], defaultTorrentId: null, fetchedAt: null })
    expect(body.progress).toBeNull()
    expect(body.availability).toBeNull()
  })

  it('GET /releases refreshes, groups and picks a default; never leaks passkeys', async () => {
    const { app } = setup(async () => fixture)
    const res = await app.inject('/api/movies/603/releases')
    const body = res.json()
    expect(body.groups.map((g: { resolution: string }) => g.resolution)).toEqual(['1080p', 'SD'])
    expect(body.defaultTorrentId).toBe('3951786')
    expect(body.fetchedAt).toBe(7)
    expect(res.body).not.toContain('key=')
    const again = (await app.inject('/api/movies/603')).json()
    expect(again.releases.groups).toHaveLength(2)
    expect(again.availability).toMatchObject({ available: true })
  })

  it('GET /releases returns cached data with refresh_failed on network errors', async () => {
    let fail = false
    const { app } = setup(async () => { if (fail) throw new Error('down'); return fixture })
    await app.inject('/api/movies/603/releases')
    fail = true
    const body = (await app.inject('/api/movies/603/releases')).json()
    expect(body.error).toBe('refresh_failed')
    expect(body.groups).toHaveLength(2)
  })

  it('GET /releases propagates nCore auth errors', async () => {
    const { app } = setup(async () => { throw new NcoreAuthError() })
    expect((await app.inject('/api/movies/603/releases')).statusCode).toBe(401)
  })

  it('POST /watched toggles watched state', async () => {
    const { app } = setup(async () => [])
    const res = await app.inject({ method: 'POST', url: '/api/movies/603/watched', payload: { watched: true } })
    expect(res.json()).toMatchObject({ tmdbId: 603, watched: true })
  })
})
```

- [ ] **Step 3: Run to verify failure**

Run: `npx vitest run tests/library/releases.test.ts tests/api/movies.test.ts`
Expected: FAIL — modules not found.

- [ ] **Step 4: Implement ReleaseService**

`src/library/releases.ts`:
```ts
import type { Db } from '../db/index.ts'
import type { NcoreClient } from '../ncore/client.ts'
import { availabilityOf } from '../ncore/ranking.ts'
import { parseReleaseName, toRelease } from '../ncore/releaseParser.ts'
import type { NcoreResult, Release } from '../ncore/types.ts'
import { saveAvailability } from './availability.ts'

export interface MovieRef {
  tmdbId: number
  imdbId: string | null
  title: string
  originalTitle: string
  year: number | null
}

export interface ReleaseSnapshot {
  releases: Release[]
  fetchedAt: number | null
}

export class ReleaseService {
  private readonly db: Db
  private readonly ncore: Pick<NcoreClient, 'search'>
  private readonly now: () => number

  constructor(db: Db, ncore: Pick<NcoreClient, 'search'>, now: () => number = Date.now) {
    this.db = db
    this.ncore = ncore
    this.now = now
  }

  cached(tmdbId: number): ReleaseSnapshot {
    const rows = this.db.prepare('SELECT json FROM releases WHERE tmdb_id = ?').all(tmdbId) as { json: string }[]
    const checked = this.db.prepare('SELECT checked_at FROM availability WHERE tmdb_id = ?').get(tmdbId) as { checked_at: number } | undefined
    return { releases: rows.map((r) => JSON.parse(r.json) as Release), fetchedAt: checked?.checked_at ?? null }
  }

  async refresh(movie: MovieRef): Promise<ReleaseSnapshot> {
    let raw: NcoreResult[] = movie.imdbId ? await this.ncore.search(movie.imdbId, 'imdb') : []
    if (raw.length === 0) {
      const byName = await this.ncore.search(movie.originalTitle || movie.title, 'name')
      raw = byName.filter((r) => {
        if (movie.imdbId && r.imdb_id) return r.imdb_id === movie.imdbId
        const y = parseReleaseName(r.release_name).year
        return movie.year === null || y === null || Math.abs(y - movie.year) <= 1
      })
    }

    const now = this.now()
    const releases = raw.map(toRelease)
    this.db.exec('BEGIN')
    try {
      this.db.prepare('DELETE FROM releases WHERE tmdb_id = ?').run(movie.tmdbId)
      const insert = this.db.prepare('INSERT OR REPLACE INTO releases (torrent_id, tmdb_id, json, download_url, fetched_at) VALUES (?, ?, ?, ?, ?)')
      raw.forEach((r, i) => insert.run(releases[i].torrentId, movie.tmdbId, JSON.stringify(releases[i]), r.download_url, now))
      saveAvailability(this.db, movie.tmdbId, movie.imdbId, availabilityOf(releases), now)
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
    return { releases, fetchedAt: now }
  }

  downloadUrl(torrentId: string): string | null {
    const row = this.db.prepare('SELECT download_url FROM releases WHERE torrent_id = ?').get(torrentId) as { download_url: string } | undefined
    return row?.download_url ?? null
  }

  find(torrentId: string): { tmdbId: number; release: Release } | null {
    const row = this.db.prepare('SELECT tmdb_id, json FROM releases WHERE torrent_id = ?').get(torrentId) as { tmdb_id: number; json: string } | undefined
    return row ? { tmdbId: row.tmdb_id, release: JSON.parse(row.json) as Release } : null
  }
}
```

- [ ] **Step 5: Implement movie routes**

`src/api/movies.ts`:
```ts
import type { FastifyInstance } from 'fastify'
import type { Db } from '../db/index.ts'
import { NcoreAuthError } from '../errors.ts'
import { getAvailability } from '../library/availability.ts'
import type { ProgressStore } from '../library/progress.ts'
import type { ReleaseService, ReleaseSnapshot } from '../library/releases.ts'
import { groupByResolution, pickDefault } from '../ncore/ranking.ts'
import type { RankPrefs, ReleaseGroup } from '../ncore/ranking.ts'
import type { TmdbClient } from '../tmdb/client.ts'

export interface ReleasesPayload {
  groups: ReleaseGroup[]
  defaultTorrentId: string | null
  fetchedAt: number | null
  error?: 'refresh_failed'
}

export interface MoviesDeps {
  tmdb: Pick<TmdbClient, 'details'>
  releases: ReleaseService
  progress: ProgressStore
  db: Db
  getPrefs: () => RankPrefs
}

function payload(snap: ReleaseSnapshot, prefs: RankPrefs): ReleasesPayload {
  return {
    groups: groupByResolution(snap.releases, prefs),
    defaultTorrentId: pickDefault(snap.releases, prefs)?.torrentId ?? null,
    fetchedAt: snap.fetchedAt,
  }
}

export function registerMovieRoutes(app: FastifyInstance, deps: MoviesDeps): void {
  const { tmdb, releases, progress, db, getPrefs } = deps

  app.get<{ Params: { id: string } }>('/api/movies/:id', async (req) => {
    const id = Number(req.params.id)
    const movie = await tmdb.details(id)
    return {
      movie,
      releases: payload(releases.cached(id), getPrefs()),
      progress: progress.get(id),
      availability: getAvailability(db, [id]).get(id) ?? null,
    }
  })

  app.get<{ Params: { id: string } }>('/api/movies/:id/releases', async (req) => {
    const id = Number(req.params.id)
    const movie = await tmdb.details(id)
    try {
      const snap = await releases.refresh({ tmdbId: id, imdbId: movie.imdbId, title: movie.title, originalTitle: movie.originalTitle, year: movie.year })
      return payload(snap, getPrefs())
    } catch (err) {
      if (err instanceof NcoreAuthError) throw err
      req.log.warn({ err: String(err) }, 'nCore refresh failed')
      return { ...payload(releases.cached(id), getPrefs()), error: 'refresh_failed' }
    }
  })

  app.post<{ Params: { id: string }; Body: { watched: boolean } }>(
    '/api/movies/:id/watched',
    { schema: { body: { type: 'object', required: ['watched'], properties: { watched: { type: 'boolean' } } } } },
    async (req) => progress.setWatched(Number(req.params.id), req.body.watched),
  )
}
```

- [ ] **Step 6: Wire into app and main**

Modify `src/app.ts`:
```ts
import { registerMovieRoutes } from './api/movies.ts'
import type { MoviesDeps } from './api/movies.ts'
// AppDeps gains:
  movies: MoviesDeps
// buildApp:
registerMovieRoutes(app, deps.movies)
```

Modify `src/main.ts`:
```ts
import { ReleaseService } from './library/releases.ts'

const releases = new ReleaseService(db, ncore)
const getPrefs = () => {
  const s = settings.get()
  return { lang: s.lang, maxResolution: s.maxResolution, showAll: s.showAllReleases }
}
// buildApp deps gain:
  movies: { tmdb, releases, progress, db, getPrefs },
```

- [ ] **Step 7: Run tests and typecheck**

Run: `npx vitest run && npx tsc -p tsconfig.json`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add -A
git commit -m "feat: nCore release lookup service with SWR cache, availability, movie API"
```

---
### Task 8: Transcode building blocks — probe parsing, track choice, ffmpeg args, playlist, scheduler, WebVTT

All pure functions (plus a thin `probe()` wrapper). These are the decisions the HLS session (Task 9) executes.

**Files:**
- Create: `src/transcode/probe.ts`, `src/transcode/tracks.ts`, `src/transcode/ffmpegArgs.ts`, `src/transcode/playlist.ts`, `src/transcode/scheduler.ts`, `src/shared/vtt.ts`, `tests/fixtures/ffprobe-hdr-mkv.json`
- Test: `tests/transcode/probe.test.ts`, `tests/transcode/tracks.test.ts`, `tests/transcode/ffmpegArgs.test.ts`, `tests/transcode/playlist.test.ts`, `tests/transcode/scheduler.test.ts`, `tests/shared/vtt.test.ts`

**Interfaces:**
- Consumes: `Lang` (Task 2), `TranscodeError` (Task 1)
- Produces:
```ts
// probe.ts
export interface VideoInfo { codec: string; width: number; height: number; hdr: boolean }
export interface AudioTrack { index: number; lang: string | null; codec: string; channels: number; title: string | null; isDefault: boolean }
export interface SubtitleTrack { id: string; index: number; lang: string | null; codec: string; title: string | null; forced: boolean; kind: 'text' | 'image'; external: boolean }
export interface MediaInfo { duration: number; video: VideoInfo; audio: AudioTrack[]; subtitles: SubtitleTrack[] }
export function parseProbe(json: unknown): MediaInfo          // throws TranscodeError if no video/duration
export function probe(input: string, timeoutMs?: number): Promise<MediaInfo>
// tracks.ts
export function langMatches(trackLang: string | null, lang: Lang): boolean
export function pickAudio(tracks: AudioTrack[], lang: Lang): number | null
// ffmpegArgs.ts
export const SEGMENT_SECONDS = 6
export interface TranscodeJob { input: string; info: MediaInfo; startSegment: number; audioIndex: number | null; burnSubtitleIndex: number | null; textSubtitleIndexes: number[]; outDir: string; maxHeight: number }
export function outputSize(width: number, height: number, maxHeight: number): { width: number; height: number }
export function videoBitrateKbps(height: number): number
export function buildFfmpegArgs(job: TranscodeJob): string[]
// playlist.ts
export function segmentCount(duration: number): number
export function buildVodPlaylist(duration: number, segmentUrl: (n: number) => string): string
// scheduler.ts
export const LOOKAHEAD = 4, PAUSE_AHEAD = 20, RESUME_AHEAD = 10
export interface EncoderView { running: boolean; startSegment: number; highestDone: number }
export type SegmentAction = 'serve' | 'wait' | 'restart'
export function decideSegment(n: number, done: boolean, enc: EncoderView | null): SegmentAction
export function throttle(lastRequested: number, highestDone: number, paused: boolean): 'pause' | 'resume' | null
// shared/vtt.ts
export interface Cue { start: number; end: number; text: string }
export function parseVtt(text: string): Cue[]
export function serializeVtt(cues: Cue[]): string
export function mergeCues(lists: Cue[][]): Cue[]
```

- [ ] **Step 1: Create the ffprobe fixture**

`tests/fixtures/ffprobe-hdr-mkv.json` (shape of `ffprobe -print_format json -show_format -show_streams` on a typical HU 4K release):
```json
{
  "streams": [
    { "index": 0, "codec_type": "video", "codec_name": "hevc", "width": 3840, "height": 1608, "pix_fmt": "yuv420p10le", "color_transfer": "smpte2084", "color_primaries": "bt2020", "side_data_list": [{ "side_data_type": "DOVI configuration record" }], "disposition": { "default": 1 } },
    { "index": 1, "codec_type": "audio", "codec_name": "eac3", "channels": 6, "tags": { "language": "hun", "title": "Magyar DD+ 5.1" }, "disposition": { "default": 1 } },
    { "index": 2, "codec_type": "audio", "codec_name": "truehd", "channels": 8, "tags": { "language": "eng", "title": "English TrueHD Atmos" }, "disposition": { "default": 0 } },
    { "index": 3, "codec_type": "audio", "codec_name": "ac3", "channels": 2, "tags": { "language": "eng", "title": "Director's Commentary" }, "disposition": { "default": 0 } },
    { "index": 4, "codec_type": "subtitle", "codec_name": "subrip", "tags": { "language": "hun", "title": "Forced" }, "disposition": { "default": 0, "forced": 1 } },
    { "index": 5, "codec_type": "subtitle", "codec_name": "hdmv_pgs_subtitle", "tags": { "language": "eng" }, "disposition": { "default": 0, "forced": 0 } },
    { "index": 6, "codec_type": "subtitle", "codec_name": "eia_608", "tags": {}, "disposition": { "default": 0 } },
    { "index": 7, "codec_type": "subtitle", "codec_name": "ass", "tags": { "language": "hun" }, "disposition": { "default": 0 } },
    { "index": 8, "codec_type": "attachment", "codec_name": "ttf" }
  ],
  "format": { "duration": "8160.512000", "format_name": "matroska,webm" }
}
```

- [ ] **Step 2: Write failing tests**

`tests/transcode/probe.test.ts`:
```ts
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import { parseProbe } from '../../src/transcode/probe.ts'
import { TranscodeError } from '../../src/errors.ts'

const raw = JSON.parse(fs.readFileSync(new URL('../fixtures/ffprobe-hdr-mkv.json', import.meta.url), 'utf8'))

describe('parseProbe', () => {
  it('extracts duration, video, audio and subtitle tracks with type-relative indexes', () => {
    const info = parseProbe(raw)
    expect(info.duration).toBeCloseTo(8160.512)
    expect(info.video).toEqual({ codec: 'hevc', width: 3840, height: 1608, hdr: true })
    expect(info.audio).toEqual([
      { index: 0, lang: 'hun', codec: 'eac3', channels: 6, title: 'Magyar DD+ 5.1', isDefault: true },
      { index: 1, lang: 'eng', codec: 'truehd', channels: 8, title: 'English TrueHD Atmos', isDefault: false },
      { index: 2, lang: 'eng', codec: 'ac3', channels: 2, title: "Director's Commentary", isDefault: false },
    ])
    expect(info.subtitles).toEqual([
      { id: 'emb-0', index: 0, lang: 'hun', codec: 'subrip', title: 'Forced', forced: true, kind: 'text', external: false },
      { id: 'emb-1', index: 1, lang: 'eng', codec: 'hdmv_pgs_subtitle', title: null, forced: false, kind: 'image', external: false },
      { id: 'emb-3', index: 3, lang: 'hun', codec: 'ass', title: null, forced: false, kind: 'text', external: false },
    ])
  })

  it('detects HDR from transfer characteristics alone', () => {
    const v = { ...raw.streams[0], side_data_list: [], color_transfer: 'arib-std-b67' }
    expect(parseProbe({ ...raw, streams: [v] }).video.hdr).toBe(true)
    expect(parseProbe({ ...raw, streams: [{ ...v, color_transfer: 'bt709' }] }).video.hdr).toBe(false)
  })

  it('falls back to the MKV DURATION tag', () => {
    const v = { ...raw.streams[0], tags: { DURATION: '01:02:03.500000000' } }
    expect(parseProbe({ streams: [v], format: {} }).duration).toBeCloseTo(3723.5)
  })

  it('throws TranscodeError without a video stream or duration', () => {
    expect(() => parseProbe({ streams: [], format: { duration: '10' } })).toThrow(TranscodeError)
    expect(() => parseProbe({ streams: [raw.streams[0]], format: {} })).toThrow(TranscodeError)
  })
})
```

`tests/transcode/tracks.test.ts`:
```ts
import { describe, it, expect } from 'vitest'
import { langMatches, pickAudio } from '../../src/transcode/tracks.ts'
import type { AudioTrack } from '../../src/transcode/probe.ts'

const t = (index: number, lang: string | null, isDefault = false, title: string | null = null): AudioTrack =>
  ({ index, lang, codec: 'ac3', channels: 6, title, isDefault })

describe('tracks', () => {
  it('langMatches understands ISO 639-1/2 and names', () => {
    expect(langMatches('hun', 'hu')).toBe(true)
    expect(langMatches('HU', 'hu')).toBe(true)
    expect(langMatches('eng', 'hu')).toBe(false)
    expect(langMatches('english', 'en')).toBe(true)
    expect(langMatches(null, 'en')).toBe(false)
  })

  it('pickAudio prefers the language, skipping commentary', () => {
    expect(pickAudio([t(0, 'eng', true, 'Commentary'), t(1, 'eng'), t(2, 'hun')], 'en')).toBe(1)
    expect(pickAudio([t(0, 'eng', true), t(1, 'hun')], 'hu')).toBe(1)
  })

  it('falls back to default, then first, then null', () => {
    expect(pickAudio([t(0, 'ger'), t(1, 'fre', true)], 'hu')).toBe(1)
    expect(pickAudio([t(0, 'ger'), t(1, 'fre')], 'hu')).toBe(0)
    expect(pickAudio([], 'hu')).toBeNull()
  })
})
```

`tests/transcode/ffmpegArgs.test.ts`:
```ts
import { describe, it, expect } from 'vitest'
import { buildFfmpegArgs, outputSize, videoBitrateKbps } from '../../src/transcode/ffmpegArgs.ts'
import type { MediaInfo } from '../../src/transcode/probe.ts'

const info = (codec: string, w: number, h: number, hdr = false): MediaInfo => ({ duration: 600, video: { codec, width: w, height: h, hdr }, audio: [], subtitles: [] })
const job = (over: Partial<Parameters<typeof buildFfmpegArgs>[0]> = {}) => ({
  input: 'http://127.0.0.1:8080/internal/file/s1', info: info('h264', 1920, 1080), startSegment: 0, audioIndex: 0,
  burnSubtitleIndex: null, textSubtitleIndexes: [], outDir: '/tmp/run', maxHeight: 2160, ...over,
})

const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1]

describe('outputSize / bitrate', () => {
  it('keeps source size under the cap, scales down with even width', () => {
    expect(outputSize(1920, 1080, 2160)).toEqual({ width: 1920, height: 1080 })
    expect(outputSize(3840, 1608, 1080)).toEqual({ width: 2580, height: 1080 })
    expect(outputSize(1281, 721, 2160)).toEqual({ width: 1282, height: 722 })
  })
  it('bitrate tiers', () => {
    expect(videoBitrateKbps(2160)).toBe(20000)
    expect(videoBitrateKbps(1080)).toBe(8000)
    expect(videoBitrateKbps(720)).toBe(5000)
    expect(videoBitrateKbps(480)).toBe(2500)
  })
})

describe('buildFfmpegArgs', () => {
  it('hardware path from segment 0: no -ss, copyts, scale_vt, AAC stereo, HLS options', () => {
    const a = buildFfmpegArgs(job())
    expect(a).not.toContain('-ss')
    expect(a).toEqual(expect.arrayContaining(['-copyts', '-start_at_zero', '-hwaccel', 'videotoolbox', '-hwaccel_output_format', 'videotoolbox_vld']))
    expect(after(a, '-i')).toBe('http://127.0.0.1:8080/internal/file/s1')
    expect(after(a, '-vf')).toBe('scale_vt=w=1920:h=1080')
    expect(a.join(' ')).toContain('-map 0:v:0')
    expect(a.join(' ')).toContain('-map 0:a:0 -c:a aac -ac 2 -b:a 192k')
    expect(after(a, '-c:v')).toBe('h264_videotoolbox')
    expect(after(a, '-b:v')).toBe('8000k')
    expect(after(a, '-force_key_frames')).toBe('expr:gte(t,(n_forced+0)*6)')
    expect(after(a, '-start_number')).toBe('0')
    expect(after(a, '-hls_time')).toBe('6')
    expect(after(a, '-hls_flags')).toBe('temp_file')
    expect(after(a, '-hls_segment_filename')).toBe('/tmp/run/seg%d.ts')
    expect(a).toEqual(expect.arrayContaining(['-muxdelay', '0', '-muxpreload', '0']))
  })

  it('restart at segment 7 seeks to 42 s and offsets keyframes', () => {
    const a = buildFfmpegArgs(job({ startSegment: 7 }))
    expect(a.indexOf('-ss')).toBeLessThan(a.indexOf('-i'))
    expect(after(a, '-ss')).toBe('42')
    expect(after(a, '-force_key_frames')).toBe('expr:gte(t,(n_forced+7)*6)')
    expect(after(a, '-start_number')).toBe('7')
  })

  it('HDR source tone-maps to bt709 in scale_vt and caps resolution', () => {
    const a = buildFfmpegArgs(job({ info: info('hevc', 3840, 2160, true), maxHeight: 1080 }))
    expect(after(a, '-vf')).toBe('scale_vt=w=1920:h=1080:color_matrix=bt709:color_primaries=bt709:color_transfer=bt709')
  })

  it('software-decoded codecs use CPU scale and no hwaccel', () => {
    const a = buildFfmpegArgs(job({ info: info('mpeg4', 720, 400) }))
    expect(a).not.toContain('-hwaccel')
    expect(after(a, '-vf')).toBe('scale=720:400,format=nv12')
  })

  it('burns image subtitles with overlay via filter_complex', () => {
    const a = buildFfmpegArgs(job({ burnSubtitleIndex: 1 }))
    expect(a).not.toContain('-vf')
    expect(after(a, '-filter_complex')).toBe(
      '[0:v:0]scale_vt=w=1920:h=1080,hwdownload,format=nv12[base];[0:s:1]scale=1920:1080[sub];[base][sub]overlay=eof_action=pass[v]',
    )
    expect(a.join(' ')).toContain('-map [v]')
  })

  it('adds a WebVTT side output per text subtitle track', () => {
    const a = buildFfmpegArgs(job({ textSubtitleIndexes: [0, 3] })).join(' ')
    expect(a).toContain('-map 0:s:0 -c:s webvtt -flush_packets 1 -f webvtt /tmp/run/sub0.vtt')
    expect(a).toContain('-map 0:s:3 -c:s webvtt -flush_packets 1 -f webvtt /tmp/run/sub3.vtt')
  })

  it('omits audio mapping when there is no audio', () => {
    expect(buildFfmpegArgs(job({ audioIndex: null })).join(' ')).not.toContain('0:a:')
  })
})
```

`tests/transcode/playlist.test.ts`:
```ts
import { it, expect } from 'vitest'
import { buildVodPlaylist, segmentCount } from '../../src/transcode/playlist.ts'

it('segmentCount rounds up', () => {
  expect(segmentCount(12)).toBe(2)
  expect(segmentCount(12.5)).toBe(3)
  expect(segmentCount(0.2)).toBe(1)
})

it('builds a complete VOD playlist with a short final segment', () => {
  expect(buildVodPlaylist(14.5, (n) => `seg/${n}.ts`)).toBe(
    ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:7', '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD',
      '#EXTINF:6.000,', 'seg/0.ts', '#EXTINF:6.000,', 'seg/1.ts', '#EXTINF:2.500,', 'seg/2.ts', '#EXT-X-ENDLIST', ''].join('\n'),
  )
})
```

`tests/transcode/scheduler.test.ts`:
```ts
import { describe, it, expect } from 'vitest'
import { decideSegment, throttle } from '../../src/transcode/scheduler.ts'

describe('decideSegment', () => {
  const enc = { running: true, startSegment: 10, highestDone: 12 }
  it('serves completed segments', () => expect(decideSegment(11, true, enc)).toBe('serve'))
  it('waits for segments the running encoder will reach soon', () => {
    expect(decideSegment(13, false, enc)).toBe('wait')
    expect(decideSegment(16, false, enc)).toBe('wait')
  })
  it('restarts for far-ahead, behind-start, or no encoder', () => {
    expect(decideSegment(17, false, enc)).toBe('restart')
    expect(decideSegment(5, false, enc)).toBe('restart')
    expect(decideSegment(13, false, { ...enc, running: false })).toBe('restart')
    expect(decideSegment(0, false, null)).toBe('restart')
  })
})

describe('throttle', () => {
  it('pauses when more than 20 segments ahead of the viewer', () => {
    expect(throttle(10, 31, false)).toBe('pause')
    expect(throttle(10, 30, false)).toBeNull()
  })
  it('resumes when within 10 segments', () => {
    expect(throttle(21, 31, true)).toBe('resume')
    expect(throttle(20, 31, true)).toBeNull()
  })
})
```

`tests/shared/vtt.test.ts`:
```ts
import { describe, it, expect } from 'vitest'
import { mergeCues, parseVtt, serializeVtt } from '../../src/shared/vtt.ts'

const sample = `WEBVTT

00:01.000 --> 00:03.500
Hello

NOTE comment

01:00:02.250 --> 01:00:04.000 align:start
Line one
Line two
`

describe('vtt', () => {
  it('parses cues with short and long timestamps', () => {
    expect(parseVtt(sample)).toEqual([
      { start: 1, end: 3.5, text: 'Hello' },
      { start: 3602.25, end: 3604, text: 'Line one\nLine two' },
    ])
  })

  it('round-trips through serializeVtt', () => {
    expect(parseVtt(serializeVtt(parseVtt(sample)))).toEqual(parseVtt(sample))
    expect(serializeVtt([{ start: 3602.25, end: 3604, text: 'x' }])).toBe('WEBVTT\n\n01:00:02.250 --> 01:00:04.000\nx\n')
  })

  it('merges, dedupes and sorts cue lists', () => {
    const a = [{ start: 5, end: 6, text: 'b' }, { start: 1, end: 2, text: 'a' }]
    const b = [{ start: 1, end: 2, text: 'a' }, { start: 9, end: 10, text: 'c' }]
    expect(mergeCues([a, b]).map((c) => c.text)).toEqual(['a', 'b', 'c'])
  })

  it('handles CRLF input and empty files', () => {
    expect(parseVtt('WEBVTT\r\n\r\n00:00.500 --> 00:01.000\r\nx\r\n')).toEqual([{ start: 0.5, end: 1, text: 'x' }])
    expect(parseVtt('')).toEqual([])
  })
})
```

- [ ] **Step 3: Run to verify failure**

Run: `npx vitest run tests/transcode tests/shared`
Expected: FAIL — modules not found.

- [ ] **Step 4: Implement probe and tracks**

`src/transcode/probe.ts`:
```ts
import { execFile } from 'node:child_process'
import { TranscodeError } from '../errors.ts'

export interface VideoInfo {
  codec: string
  width: number
  height: number
  hdr: boolean
}

export interface AudioTrack {
  index: number
  lang: string | null
  codec: string
  channels: number
  title: string | null
  isDefault: boolean
}

export interface SubtitleTrack {
  id: string
  index: number
  lang: string | null
  codec: string
  title: string | null
  forced: boolean
  kind: 'text' | 'image'
  external: boolean
}

export interface MediaInfo {
  duration: number
  video: VideoInfo
  audio: AudioTrack[]
  subtitles: SubtitleTrack[]
}

const TEXT_CODECS = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text'])
const IMAGE_CODECS = new Set(['hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle'])
const HDR_TRANSFERS = new Set(['smpte2084', 'arib-std-b67'])

type RawStream = Record<string, any>

function parseClock(v: unknown): number | null {
  const m = typeof v === 'string' ? v.match(/^(\d+):(\d+):(\d+(?:\.\d+)?)$/) : null
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null
}

export function parseProbe(json: unknown): MediaInfo {
  const data = json as { streams?: RawStream[]; format?: Record<string, any> }
  const streams = data.streams ?? []
  const v = streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1)
  if (!v) throw new TranscodeError('No video stream found')

  const duration = Number(data.format?.duration) || Number(v.duration) || parseClock(v.tags?.DURATION) || 0
  if (!(duration > 0)) throw new TranscodeError('Could not determine duration')

  const hdr =
    HDR_TRANSFERS.has(v.color_transfer) ||
    (v.side_data_list ?? []).some((d: RawStream) => String(d.side_data_type).includes('DOVI'))

  const audio = streams
    .filter((s) => s.codec_type === 'audio')
    .map((s, index) => ({
      index,
      lang: s.tags?.language ?? null,
      codec: s.codec_name ?? 'unknown',
      channels: s.channels ?? 2,
      title: s.tags?.title ?? null,
      isDefault: s.disposition?.default === 1,
    }))

  const subtitles: SubtitleTrack[] = []
  streams
    .filter((s) => s.codec_type === 'subtitle')
    .forEach((s, index) => {
      const codec = s.codec_name ?? 'unknown'
      const kind = TEXT_CODECS.has(codec) ? 'text' : IMAGE_CODECS.has(codec) ? 'image' : null
      if (!kind) return
      subtitles.push({
        id: `emb-${index}`,
        index,
        lang: s.tags?.language ?? null,
        codec,
        title: s.tags?.title ?? null,
        forced: s.disposition?.forced === 1,
        kind,
        external: false,
      })
    })

  return { duration, video: { codec: v.codec_name, width: v.width, height: v.height, hdr }, audio, subtitles }
}

export function probe(input: string, timeoutMs = 60_000): Promise<MediaInfo> {
  return new Promise((resolve, reject) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', input],
      { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return reject(new TranscodeError(`ffprobe failed: ${err.message}`))
        try {
          resolve(parseProbe(JSON.parse(stdout)))
        } catch (e) {
          reject(e)
        }
      },
    )
  })
}
```

`src/transcode/tracks.ts`:
```ts
import type { Lang } from '../ncore/types.ts'
import type { AudioTrack } from './probe.ts'

const LANG_CODES: Record<Lang, string[]> = {
  hu: ['hu', 'hun', 'hungarian', 'magyar'],
  en: ['en', 'eng', 'english'],
}

export function langMatches(trackLang: string | null, lang: Lang): boolean {
  return trackLang !== null && LANG_CODES[lang].includes(trackLang.toLowerCase())
}

const isCommentary = (t: AudioTrack): boolean => /comment/i.test(t.title ?? '')

export function pickAudio(tracks: AudioTrack[], lang: Lang): number | null {
  if (tracks.length === 0) return null
  const preferred = tracks.find((t) => langMatches(t.lang, lang) && !isCommentary(t))
  if (preferred) return preferred.index
  const def = tracks.find((t) => t.isDefault)
  return (def ?? tracks[0]).index
}
```

- [ ] **Step 5: Implement ffmpeg args, playlist, scheduler, vtt**

`src/transcode/ffmpegArgs.ts`:
```ts
import path from 'node:path'
import type { MediaInfo } from './probe.ts'

export const SEGMENT_SECONDS = 6

/** Codecs Apple VideoToolbox can decode in hardware; others take the CPU path. */
const VT_DECODABLE = new Set(['h264', 'hevc', 'vp9', 'av1', 'mpeg2video', 'prores'])

export interface TranscodeJob {
  input: string
  info: MediaInfo
  startSegment: number
  audioIndex: number | null
  burnSubtitleIndex: number | null
  textSubtitleIndexes: number[]
  outDir: string
  maxHeight: number
}

const even = (n: number): number => Math.round(n / 2) * 2

export function outputSize(width: number, height: number, maxHeight: number): { width: number; height: number } {
  if (height <= maxHeight) return { width: even(width), height: even(height) }
  return { width: even((width * maxHeight) / height), height: even(maxHeight) }
}

export function videoBitrateKbps(height: number): number {
  if (height >= 1500) return 20000
  if (height >= 1000) return 8000
  if (height >= 700) return 5000
  return 2500
}

export function buildFfmpegArgs(job: TranscodeJob): string[] {
  const { info, startSegment: S } = job
  const { width, height } = outputSize(info.video.width, info.video.height, job.maxHeight)
  const hw = VT_DECODABLE.has(info.video.codec)
  const kbps = videoBitrateKbps(height)

  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y']
  if (S > 0) args.push('-ss', String(S * SEGMENT_SECONDS))
  args.push('-copyts', '-start_at_zero')
  if (hw) args.push('-hwaccel', 'videotoolbox', '-hwaccel_output_format', 'videotoolbox_vld')
  args.push('-i', job.input)

  const tonemap = info.video.hdr ? ':color_matrix=bt709:color_primaries=bt709:color_transfer=bt709' : ''
  const scale = hw ? `scale_vt=w=${width}:h=${height}${tonemap}` : `scale=${width}:${height},format=nv12`

  if (job.burnSubtitleIndex !== null) {
    const base = hw ? `${scale},hwdownload,format=nv12` : scale
    args.push(
      '-filter_complex',
      `[0:v:0]${base}[base];[0:s:${job.burnSubtitleIndex}]scale=${width}:${height}[sub];[base][sub]overlay=eof_action=pass[v]`,
      '-map',
      '[v]',
    )
  } else {
    args.push('-map', '0:v:0', '-vf', scale)
  }

  args.push(
    '-c:v', 'h264_videotoolbox',
    '-profile:v', 'high',
    '-b:v', `${kbps}k`,
    '-maxrate', `${Math.round(kbps * 1.5)}k`,
    '-bufsize', `${kbps * 2}k`,
    '-force_key_frames', `expr:gte(t,(n_forced+${S})*${SEGMENT_SECONDS})`,
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
  )

  if (job.audioIndex !== null) args.push('-map', `0:a:${job.audioIndex}`, '-c:a', 'aac', '-ac', '2', '-b:a', '192k')

  args.push(
    '-muxdelay', '0', '-muxpreload', '0',
    '-f', 'hls',
    '-hls_time', String(SEGMENT_SECONDS),
    '-hls_list_size', '0',
    '-hls_playlist_type', 'event',
    '-hls_flags', 'temp_file',
    '-start_number', String(S),
    '-hls_segment_filename', path.join(job.outDir, 'seg%d.ts'),
    path.join(job.outDir, 'index.m3u8'),
  )

  for (const i of job.textSubtitleIndexes) {
    args.push('-map', `0:s:${i}`, '-c:s', 'webvtt', '-flush_packets', '1', '-f', 'webvtt', path.join(job.outDir, `sub${i}.vtt`))
  }
  return args
}
```

`src/transcode/playlist.ts`:
```ts
import { SEGMENT_SECONDS } from './ffmpegArgs.ts'

export function segmentCount(duration: number): number {
  return Math.max(1, Math.ceil(duration / SEGMENT_SECONDS - 1e-6))
}

export function buildVodPlaylist(duration: number, segmentUrl: (n: number) => string): string {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${SEGMENT_SECONDS + 1}`, '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD']
  const count = segmentCount(duration)
  for (let n = 0; n < count; n++) {
    const d = Math.min(SEGMENT_SECONDS, duration - n * SEGMENT_SECONDS)
    lines.push(`#EXTINF:${d.toFixed(3)},`, segmentUrl(n))
  }
  lines.push('#EXT-X-ENDLIST', '')
  return lines.join('\n')
}
```

`src/transcode/scheduler.ts`:
```ts
export const LOOKAHEAD = 4
export const PAUSE_AHEAD = 20
export const RESUME_AHEAD = 10

export interface EncoderView {
  running: boolean
  startSegment: number
  /** Highest segment completed by this run; startSegment - 1 when none yet. */
  highestDone: number
}

export type SegmentAction = 'serve' | 'wait' | 'restart'

export function decideSegment(n: number, done: boolean, enc: EncoderView | null): SegmentAction {
  if (done) return 'serve'
  if (enc && enc.running && n >= enc.startSegment && n <= enc.highestDone + LOOKAHEAD) return 'wait'
  return 'restart'
}

export function throttle(lastRequested: number, highestDone: number, paused: boolean): 'pause' | 'resume' | null {
  const ahead = highestDone - lastRequested
  if (!paused && ahead > PAUSE_AHEAD) return 'pause'
  if (paused && ahead <= RESUME_AHEAD) return 'resume'
  return null
}
```

`src/shared/vtt.ts`:
```ts
export interface Cue {
  start: number
  end: number
  text: string
}

function parseTimestamp(s: string): number {
  const parts = s.trim().split(':').map(Number)
  return parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1]
}

function formatTimestamp(sec: number): string {
  const ms = Math.round(sec * 1000)
  const h = Math.floor(ms / 3_600_000)
  const m = Math.floor((ms % 3_600_000) / 60_000)
  const s = Math.floor((ms % 60_000) / 1000)
  const pad = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(ms % 1000, 3)}`
}

export function parseVtt(text: string): Cue[] {
  const cues: Cue[] = []
  for (const block of text.replace(/\r\n/g, '\n').split(/\n{2,}/)) {
    const lines = block.split('\n').filter((l) => l.length > 0)
    const timing = lines.findIndex((l) => l.includes('-->'))
    if (timing === -1) continue
    const [a, rest] = lines[timing].split('-->')
    const b = rest.trim().split(/\s+/)[0]
    cues.push({ start: parseTimestamp(a), end: parseTimestamp(b), text: lines.slice(timing + 1).join('\n') })
  }
  return cues
}

export function serializeVtt(cues: Cue[]): string {
  return ['WEBVTT', '', ...cues.map((c) => `${formatTimestamp(c.start)} --> ${formatTimestamp(c.end)}\n${c.text}\n`)].join('\n')
}

export function mergeCues(lists: Cue[][]): Cue[] {
  const seen = new Map<string, Cue>()
  for (const list of lists) for (const c of list) seen.set(`${c.start}|${c.end}|${c.text}`, c)
  return [...seen.values()].sort((x, y) => x.start - y.start || x.end - y.end)
}
```

- [ ] **Step 6: Run tests**

Run: `npx vitest run tests/transcode tests/shared && npx tsc -p tsconfig.json`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add -A
git commit -m "feat(transcode): probe parsing, track selection, ffmpeg args, VOD playlist, scheduler, WebVTT utils"
```

---
### Task 9: On-demand HLS session (ffmpeg process control)

**Files:**
- Create: `src/transcode/hlsSession.ts`, `tests/helpers/media.ts`
- Test: `tests/transcode/hlsSession.test.ts`

**Interfaces:**
- Consumes: `buildFfmpegArgs`, `SEGMENT_SECONDS` (Task 8), `buildVodPlaylist`, `segmentCount` (Task 8), `decideSegment`, `throttle` (Task 8), `MediaInfo` (Task 8), `parseVtt`, `mergeCues`, `serializeVtt` (Task 8), `TranscodeError` (Task 1)
- Produces:
```ts
export type SpawnFn = (cmd: string, args: string[]) => ChildProcess
export interface HlsSessionOptions {
  input: string; info: MediaInfo; audioIndex: number | null; burnSubtitleIndex: number | null
  dir: string; maxHeight: number
  spawn?: SpawnFn; pollMs?: number /* 250 */; segmentTimeoutMs?: number /* 90000 */
}
export interface HlsStatus { encoding: boolean; paused: boolean; startSegment: number | null; highestDone: number | null; segmentsDone: number; lastError: string | null }
export class HlsSession {
  constructor(opts: HlsSessionOptions)
  readonly info: MediaInfo
  playlist(segmentUrl: (n: number) => string): string
  prewarm(segment: number): void                 // start encoding at segment without waiting
  getSegment(n: number): Promise<string>         // absolute path of finished .ts; throws TranscodeError
  subtitleVtt(index: number): string             // merged WebVTT of embedded text track `index` across runs
  status(): HlsStatus
  stop(): Promise<void>                          // kills ffmpeg, deletes dir
}
```

**Behaviour:** each encoder start ("run") writes into its own directory `dir/run-<segment>-<ts>/` so a restart never overwrites a segment being served. `-hls_flags temp_file` means a `segN.ts` file exists only once complete, so completion = file exists. A poll timer (every `pollMs`) scans the current run directory and applies `throttle()` (SIGSTOP/SIGCONT). Two non-zero ffmpeg exits without any new segment in between → `TranscodeError('ffmpeg failed repeatedly: …')`.

- [ ] **Step 1: Write the media test helper**

`tests/helpers/media.ts`:
```ts
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

/** 30 s 720p H.264 MKV, two audio tracks (hun 440 Hz, eng 880 Hz), one SRT subtitle (hun) shown 1–30 s. */
export function makeFixtureMkv(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-media-'))
  const srt = path.join(dir, 's.srt')
  fs.writeFileSync(srt, '1\n00:00:01,000 --> 00:00:30,000\nHello subtitle\n')
  const out = path.join(dir, 'fixture.mkv')
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=24',
    '-f', 'lavfi', '-i', 'sine=f=440',
    '-f', 'lavfi', '-i', 'sine=f=880',
    '-i', srt,
    '-t', '30',
    '-map', '0:v', '-map', '1:a', '-map', '2:a', '-map', '3:s',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'ac3', '-c:s', 'srt',
    '-metadata:s:a:0', 'language=hun', '-metadata:s:a:1', 'language=eng', '-metadata:s:s:0', 'language=hun',
    out,
  ])
  return out
}

export function startTime(file: string): number {
  const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=start_time', '-of', 'csv=p=0', file]).toString()
  return Number(out.trim())
}
```

- [ ] **Step 2: Write failing tests**

`tests/transcode/hlsSession.test.ts`:
```ts
import { describe, it, expect, beforeAll } from 'vitest'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { HlsSession } from '../../src/transcode/hlsSession.ts'
import { probe } from '../../src/transcode/probe.ts'
import type { MediaInfo } from '../../src/transcode/probe.ts'
import { TranscodeError } from '../../src/errors.ts'
import { hasFfmpeg, makeFixtureMkv, startTime } from '../helpers/media.ts'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ns-hls-'))
const fakeInfo: MediaInfo = { duration: 60, video: { codec: 'h264', width: 1280, height: 720, hdr: false }, audio: [], subtitles: [] }

describe.skipIf(!hasFfmpeg)('HlsSession with real ffmpeg', () => {
  let input: string
  let info: MediaInfo
  beforeAll(async () => {
    input = makeFixtureMkv()
    info = await probe(input)
  }, 60_000)

  const session = (dir = tmp()) => new HlsSession({ input, info, audioIndex: 1, burnSubtitleIndex: null, dir, maxHeight: 2160, pollMs: 100 })

  it('serves segment 0 starting at PTS 0', async () => {
    const s = session()
    const file = await s.getSegment(0)
    expect(fs.existsSync(file)).toBe(true)
    expect(startTime(file)).toBeLessThan(0.1)
    await s.stop()
  })

  it('a first request for segment 3 starts encoding there with PTS 18', async () => {
    const s = session()
    const file = await s.getSegment(3)
    expect(startTime(file)).toBeGreaterThan(17.9)
    expect(startTime(file)).toBeLessThan(18.1)
    expect(s.status().startSegment).toBe(3)
    await s.stop()
  })

  it('seeking backwards restarts and keeps earlier runs servable', async () => {
    const s = session()
    const later = await s.getSegment(4)
    const first = await s.getSegment(0)
    expect(path.dirname(later)).not.toBe(path.dirname(first))
    expect(fs.existsSync(later)).toBe(true)
    expect(await s.getSegment(4)).toBe(later)
    await s.stop()
  })

  it('exposes embedded text subtitles as merged WebVTT', async () => {
    const s = session()
    // Start from 0 so the cue (1–30 s) begins inside the encoded range; the run then encodes to the end.
    await s.getSegment(0)
    for (let i = 0; i < 100 && s.status().encoding; i++) await new Promise((r) => setTimeout(r, 100))
    expect(s.subtitleVtt(0)).toContain('Hello subtitle')
    await s.stop()
  })

  it('playlist covers the whole duration', () => {
    const s = session()
    const pl = s.playlist((n) => `seg/${n}.ts`)
    expect(pl.match(/#EXTINF/g)).toHaveLength(5)
    void s.stop()
  })

  it('rejects out-of-range segments', async () => {
    const s = session()
    await expect(s.getSegment(99)).rejects.toBeInstanceOf(TranscodeError)
    await s.stop()
  })
})

describe('HlsSession process control (fake ffmpeg)', () => {
  it('times out when no segment appears', async () => {
    const s = new HlsSession({ input: 'x', info: fakeInfo, audioIndex: null, burnSubtitleIndex: null, dir: tmp(), maxHeight: 1080, pollMs: 20, segmentTimeoutMs: 200, spawn: () => spawn('sleep', ['30']) })
    await expect(s.getSegment(0)).rejects.toThrow(/Timed out/)
    await s.stop()
  })

  it('stop kills ffmpeg and removes the directory', async () => {
    const dir = tmp()
    let proc: ChildProcess | undefined
    const s = new HlsSession({ input: 'x', info: fakeInfo, audioIndex: null, burnSubtitleIndex: null, dir, maxHeight: 1080, pollMs: 20, spawn: () => (proc = spawn('sleep', ['30'])) })
    s.prewarm(0)
    expect(s.status().encoding).toBe(true)
    await s.stop()
    expect(proc!.signalCode).toBe('SIGKILL')
    expect(fs.existsSync(dir)).toBe(false)
    await expect(s.getSegment(0)).rejects.toBeInstanceOf(TranscodeError)
  })

  it('gives up after ffmpeg fails twice', async () => {
    const s = new HlsSession({ input: 'x', info: fakeInfo, audioIndex: null, burnSubtitleIndex: null, dir: tmp(), maxHeight: 1080, pollMs: 20, spawn: () => spawn('sh', ['-c', 'echo boom >&2; exit 1']) })
    await expect(s.getSegment(0)).rejects.toThrow(/failed repeatedly.*boom/s)
    await s.stop()
  })

  it('pauses the encoder when far ahead and resumes when the viewer catches up', async () => {
    const dir = tmp()
    let runDir = ''
    const signals: string[] = []
    const s = new HlsSession({
      input: 'x', info: { ...fakeInfo, duration: 600 }, audioIndex: null, burnSubtitleIndex: null, dir, maxHeight: 1080, pollMs: 20,
      spawn: (_cmd, args) => {
        runDir = path.dirname(args[args.indexOf('-hls_segment_filename') + 1])
        const p = spawn('sleep', ['30'])
        const kill = p.kill.bind(p)
        p.kill = (sig?: NodeJS.Signals | number) => { signals.push(String(sig)); return kill(sig) }
        return p
      },
    })
    s.prewarm(0)
    for (let n = 0; n <= 25; n++) fs.writeFileSync(path.join(runDir, `seg${n}.ts`), '')
    await new Promise((r) => setTimeout(r, 100))
    expect(s.status().paused).toBe(true)
    expect(signals).toContain('SIGSTOP')
    await s.getSegment(20)
    expect(s.status().paused).toBe(false)
    expect(signals).toContain('SIGCONT')
    await s.stop()
  })
})
```

- [ ] **Step 3: Run to verify failure**

Run: `npx vitest run tests/transcode/hlsSession.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 4: Implement HlsSession**

`src/transcode/hlsSession.ts`:
```ts
import { spawn as nodeSpawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { TranscodeError } from '../errors.ts'
import { mergeCues, parseVtt, serializeVtt } from '../shared/vtt.ts'
import { buildFfmpegArgs } from './ffmpegArgs.ts'
import { buildVodPlaylist, segmentCount } from './playlist.ts'
import type { MediaInfo } from './probe.ts'
import { decideSegment, throttle } from './scheduler.ts'
import type { EncoderView } from './scheduler.ts'

export type SpawnFn = (cmd: string, args: string[]) => ChildProcess

export interface HlsSessionOptions {
  input: string
  info: MediaInfo
  audioIndex: number | null
  burnSubtitleIndex: number | null
  dir: string
  maxHeight: number
  spawn?: SpawnFn
  pollMs?: number
  segmentTimeoutMs?: number
}

export interface HlsStatus {
  encoding: boolean
  paused: boolean
  startSegment: number | null
  highestDone: number | null
  segmentsDone: number
  lastError: string | null
}

interface Run {
  start: number
  dir: string
  proc: ChildProcess
  running: boolean
  paused: boolean
  highestDone: number
  killedByUs: boolean
  stderr: string
  exited: Promise<void>
}

const SEGMENT_FILE = /^seg(\d+)\.ts$/
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export class HlsSession {
  readonly info: MediaInfo
  private readonly opts: HlsSessionOptions
  private readonly spawnFn: SpawnFn
  private readonly pollMs: number
  private readonly timeoutMs: number
  private readonly done = new Map<number, string>()
  private readonly runDirs: string[] = []
  private run: Run | null = null
  private lastRequested = 0
  private crashes = 0
  private lastError: string | null = null
  private stopped = false
  private readonly timer: NodeJS.Timeout

  constructor(opts: HlsSessionOptions) {
    this.opts = opts
    this.info = opts.info
    this.spawnFn = opts.spawn ?? ((cmd, args) => nodeSpawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] }))
    this.pollMs = opts.pollMs ?? 250
    this.timeoutMs = opts.segmentTimeoutMs ?? 90_000
    fs.mkdirSync(opts.dir, { recursive: true })
    this.timer = setInterval(() => this.tick(), this.pollMs)
    this.timer.unref()
  }

  playlist(segmentUrl: (n: number) => string): string {
    return buildVodPlaylist(this.info.duration, segmentUrl)
  }

  prewarm(segment: number): void {
    if (this.stopped) return
    this.lastRequested = segment
    if (!this.done.has(segment) && decideSegment(segment, false, this.view()) === 'restart') this.startRun(segment)
  }

  async getSegment(n: number): Promise<string> {
    if (this.stopped) throw new TranscodeError('Playback session has ended')
    if (!Number.isInteger(n) || n < 0 || n >= segmentCount(this.info.duration)) throw new TranscodeError(`Segment ${n} out of range`)
    this.lastRequested = n
    const deadline = Date.now() + this.timeoutMs
    for (;;) {
      if (this.stopped) throw new TranscodeError('Playback session has ended')
      this.tick()
      const action = decideSegment(n, this.done.has(n), this.view())
      if (action === 'serve') return this.done.get(n)!
      if (action === 'restart') {
        if (this.crashes >= 2) throw new TranscodeError(`ffmpeg failed repeatedly: ${this.lastError ?? 'unknown error'}`)
        this.startRun(n)
      }
      if (Date.now() > deadline) throw new TranscodeError(`Timed out waiting for segment ${n}`)
      await sleep(this.pollMs)
    }
  }

  subtitleVtt(index: number): string {
    const lists = this.runDirs.map((dir) => {
      try {
        return parseVtt(fs.readFileSync(path.join(dir, `sub${index}.vtt`), 'utf8'))
      } catch {
        return []
      }
    })
    return serializeVtt(mergeCues(lists))
  }

  status(): HlsStatus {
    const r = this.run
    return {
      encoding: r?.running ?? false,
      paused: r?.paused ?? false,
      startSegment: r?.start ?? null,
      highestDone: r ? r.highestDone : null,
      segmentsDone: this.done.size,
      lastError: this.lastError,
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    clearInterval(this.timer)
    await this.killRun()
    await fs.promises.rm(this.opts.dir, { recursive: true, force: true })
  }

  private view(): EncoderView | null {
    const r = this.run
    return r ? { running: r.running, startSegment: r.start, highestDone: r.highestDone } : null
  }

  private tick(): void {
    if (this.stopped || !this.run) return
    this.scan(this.run)
    const r = this.run
    if (!r.running) return
    const action = throttle(this.lastRequested, r.highestDone, r.paused)
    if (action === 'pause') {
      r.proc.kill('SIGSTOP')
      r.paused = true
    } else if (action === 'resume') {
      r.proc.kill('SIGCONT')
      r.paused = false
    }
  }

  private scan(run: Run): void {
    let files: string[]
    try {
      files = fs.readdirSync(run.dir)
    } catch {
      return
    }
    for (const f of files) {
      const m = SEGMENT_FILE.exec(f)
      if (!m) continue
      const n = Number(m[1])
      if (!this.done.has(n)) {
        this.done.set(n, path.join(run.dir, f))
        this.crashes = 0
      }
      if (n > run.highestDone) run.highestDone = n
    }
  }

  private startRun(segment: number): void {
    void this.killRun()
    const dir = path.join(this.opts.dir, `run-${segment}-${Date.now()}`)
    fs.mkdirSync(dir, { recursive: true })
    const args = buildFfmpegArgs({
      input: this.opts.input,
      info: this.info,
      startSegment: segment,
      audioIndex: this.opts.audioIndex,
      burnSubtitleIndex: this.opts.burnSubtitleIndex,
      textSubtitleIndexes: this.info.subtitles.filter((s) => !s.external && s.kind === 'text').map((s) => s.index),
      outDir: dir,
      maxHeight: this.opts.maxHeight,
    })
    const proc = this.spawnFn('ffmpeg', args)
    let resolveExit: () => void = () => {}
    const run: Run = {
      start: segment,
      dir,
      proc,
      running: true,
      paused: false,
      highestDone: segment - 1,
      killedByUs: false,
      stderr: '',
      exited: new Promise((r) => (resolveExit = r)),
    }
    proc.stderr?.on('data', (d: Buffer) => {
      run.stderr = (run.stderr + d.toString()).slice(-4000)
    })
    const onEnd = (failed: boolean) => {
      if (!run.running) return
      run.running = false
      this.scan(run)
      if (failed && !run.killedByUs) {
        this.crashes++
        this.lastError = run.stderr.trim() || 'ffmpeg exited with an error'
      }
      resolveExit()
    }
    proc.on('exit', (code) => onEnd(code !== 0))
    proc.on('error', (err) => {
      run.stderr += String(err)
      onEnd(true)
    })
    this.run = run
    this.runDirs.push(dir)
  }

  private async killRun(): Promise<void> {
    const r = this.run
    if (!r || !r.running) return
    r.killedByUs = true
    if (r.paused) r.proc.kill('SIGCONT')
    r.proc.kill('SIGKILL')
    await Promise.race([r.exited, sleep(2000)])
  }
}
```

- [ ] **Step 5: Run tests**

Run: `npx vitest run tests/transcode/hlsSession.test.ts`
Expected: PASS (the real-ffmpeg block takes ~10–20 s).

If `startTime` for the segment-3 test is off by a constant (e.g. ≈19.4), `-muxdelay 0 -muxpreload 0` or `-start_at_zero` is missing from the args — fix `buildFfmpegArgs`, don't loosen the assertion.

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat(transcode): on-demand HLS session with seek restarts, throttling and subtitle merge"
```

---
### Task 10: Torrent engine (WebTorrent wrapper) and HTTP range responses

**Files:**
- Create: `src/types/webtorrent.d.ts`, `src/torrent/engine.ts`, `src/torrent/range.ts`
- Test: `tests/torrent/engine.test.ts`, `tests/torrent/range.test.ts`

**Interfaces:**
- Produces:
```ts
// engine.ts
export interface TorrentFileEntry { name: string; path: string; length: number }
export function pickVideoFile(files: TorrentFileEntry[]): number        // -1 if none
export function subtitleFileIndexes(files: TorrentFileEntry[]): number[]
export interface TorrentStats { peers: number; downloadSpeed: number; uploadSpeed: number; progress: number; downloaded: number }
export interface StreamableFile { name: string; length: number; createReadStream(range: { start: number; end: number }): Readable }
export interface OpenedTorrent {
  key: string; infoHash: string; dir: string
  files: TorrentFileEntry[]; videoIndex: number
  video: StreamableFile
  subtitles: { index: number; name: string }[]
  readFile(index: number): Promise<Buffer>
  stats(): TorrentStats
  addPeer(addr: string): void
}
export interface EngineOptions { dir: string; client?: WebTorrent; headTailBytes?: number /* default 10 MiB */ }
export class TorrentEngine {
  constructor(opts: EngineOptions)
  open(torrentFile: Buffer, key: string, fileIndex?: number): Promise<OpenedTorrent>  // data under dir/key
  close(key: string): Promise<void>        // stop torrent, keep data on disk
  destroy(): Promise<void>
}
// range.ts
export type ByteRange = { start: number; end: number }
export function parseRange(header: string | undefined, size: number): ByteRange | null | 'unsatisfiable'
export function sendRange(reply: FastifyReply, file: StreamableFile, rangeHeader: string | undefined): FastifyReply
```

Notes verified in `node_modules/webtorrent` 3.0.21: `opts.deselect` adds a torrent with nothing selected; `file.createReadStream({start,end})` creates a priority-1 *stream selection* from the read offset and marks the next pieces critical, so ffmpeg's HTTP range reads drive piece priority automatically. `torrent.select(from, to, priority)` is used for head/tail prefetch. Private torrents (nCore's `private=1`) skip DHT and ut_pex automatically; we additionally disable DHT/LSD/NAT globally.

- [ ] **Step 1: Add WebTorrent type declarations**

`src/types/webtorrent.d.ts`:
```ts
declare module 'webtorrent' {
  import type { EventEmitter } from 'node:events'
  import type { Readable } from 'node:stream'

  export interface WTFile {
    name: string
    path: string
    length: number
    offset: number
    downloaded: number
    progress: number
    select(priority?: number): void
    deselect(): void
    createReadStream(opts?: { start?: number; end?: number }): Readable
    arrayBuffer(opts?: { start?: number; end?: number }): Promise<ArrayBuffer>
  }

  export interface WTTorrent extends EventEmitter {
    infoHash: string
    name: string
    files: WTFile[]
    pieceLength: number
    numPeers: number
    downloadSpeed: number
    uploadSpeed: number
    progress: number
    downloaded: number
    torrentFile: Buffer
    ready: boolean
    select(from: number, to: number, priority?: number): void
    deselect(from: number, to: number): void
    addPeer(addr: string): boolean
  }

  export interface WTOptions {
    dht?: boolean
    lsd?: boolean
    utPex?: boolean
    natUpnp?: boolean
    natPmp?: boolean
    webSeeds?: boolean
    utp?: boolean
    tracker?: boolean | object
  }

  export interface AddOptions {
    path?: string
    deselect?: boolean
    private?: boolean
    announce?: string[]
    name?: string
  }

  export default class WebTorrent extends EventEmitter {
    constructor(opts?: WTOptions)
    torrents: WTTorrent[]
    add(id: Buffer | string, opts?: AddOptions, cb?: (t: WTTorrent) => void): WTTorrent
    seed(input: string | string[] | Buffer, opts?: AddOptions, cb?: (t: WTTorrent) => void): WTTorrent
    remove(id: string | WTTorrent, opts?: { destroyStore?: boolean }, cb?: (err?: Error) => void): void
    address(): { address: string; port: number } | null
    destroy(cb?: (err?: Error) => void): void
  }
}
```

- [ ] **Step 2: Write failing range tests**

`tests/torrent/range.test.ts`:
```ts
import { describe, it, expect } from 'vitest'
import { Readable } from 'node:stream'
import Fastify from 'fastify'
import { parseRange, sendRange } from '../../src/torrent/range.ts'

describe('parseRange', () => {
  it('parses open, closed and suffix ranges', () => {
    expect(parseRange(undefined, 100)).toBeNull()
    expect(parseRange('bytes=0-', 100)).toEqual({ start: 0, end: 99 })
    expect(parseRange('bytes=10-19', 100)).toEqual({ start: 10, end: 19 })
    expect(parseRange('bytes=90-500', 100)).toEqual({ start: 90, end: 99 })
    expect(parseRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 })
  })
  it('flags unsatisfiable ranges and ignores garbage', () => {
    expect(parseRange('bytes=100-', 100)).toBe('unsatisfiable')
    expect(parseRange('bytes=20-10', 100)).toBe('unsatisfiable')
    expect(parseRange('items=0-1', 100)).toBeNull()
  })
})

describe('sendRange', () => {
  const data = Buffer.from('0123456789')
  const file = { name: 'f', length: data.length, createReadStream: ({ start, end }: { start: number; end: number }) => Readable.from([data.subarray(start, end + 1)]) }
  const app = Fastify()
  app.get('/f', (req, reply) => sendRange(reply, file, req.headers.range))

  it('200 with full body when no Range header', async () => {
    const res = await app.inject('/f')
    expect(res.statusCode).toBe(200)
    expect(res.headers['accept-ranges']).toBe('bytes')
    expect(res.body).toBe('0123456789')
  })

  it('206 partial content', async () => {
    const res = await app.inject({ url: '/f', headers: { range: 'bytes=2-5' } })
    expect(res.statusCode).toBe(206)
    expect(res.headers['content-range']).toBe('bytes 2-5/10')
    expect(res.headers['content-length']).toBe('4')
    expect(res.body).toBe('2345')
  })

  it('416 when unsatisfiable', async () => {
    const res = await app.inject({ url: '/f', headers: { range: 'bytes=50-' } })
    expect(res.statusCode).toBe(416)
    expect(res.headers['content-range']).toBe('bytes */10')
  })
})
```

- [ ] **Step 3: Write failing engine tests (real in-process swarm)**

`tests/torrent/engine.test.ts`:
```ts
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import WebTorrent from 'webtorrent'
import type { WTTorrent } from 'webtorrent'
import { TorrentEngine, pickVideoFile, subtitleFileIndexes } from '../../src/torrent/engine.ts'

describe('pickVideoFile / subtitleFileIndexes', () => {
  const files = [
    { name: 'movie.nfo', path: 'M/movie.nfo', length: 10 },
    { name: 'sample.mkv', path: 'M/Sample/sample.mkv', length: 50_000_000 },
    { name: 'movie.mkv', path: 'M/movie.mkv', length: 9_000_000_000 },
    { name: 'movie.hun.srt', path: 'M/movie.hun.srt', length: 80_000 },
    { name: 'extra.mp4', path: 'M/extra.mp4', length: 300_000_000 },
  ]
  it('picks the largest non-sample video', () => expect(pickVideoFile(files)).toBe(2))
  it('returns -1 without video', () => expect(pickVideoFile([files[0]])).toBe(-1))
  it('lists subtitle files', () => expect(subtitleFileIndexes(files)).toEqual([3]))
})

async function collect(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const c of stream) chunks.push(Buffer.from(c as Buffer))
  return Buffer.concat(chunks)
}

describe('TorrentEngine with a local seeder', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-torrent-'))
  const srcDir = path.join(root, 'src', 'Movie.2020.1080p')
  const movie = crypto.randomBytes(3 * 1024 * 1024 + 123)
  let seeder: WebTorrent
  let seeded: WTTorrent
  let engine: TorrentEngine

  beforeAll(async () => {
    fs.mkdirSync(srcDir, { recursive: true })
    fs.writeFileSync(path.join(srcDir, 'movie.mkv'), movie)
    fs.writeFileSync(path.join(srcDir, 'movie.hun.srt'), '1\n00:00:01,000 --> 00:00:02,000\nSzia\n')
    seeder = new WebTorrent({ dht: false, lsd: false, natUpnp: false, natPmp: false, webSeeds: false })
    seeded = await new Promise<WTTorrent>((resolve) => seeder.seed(srcDir, { private: true, announce: [] }, resolve))
    engine = new TorrentEngine({ dir: path.join(root, 'data'), headTailBytes: 256 * 1024 })
  })

  afterAll(async () => {
    await engine.destroy()
    await new Promise<void>((r) => seeder.destroy(() => r()))
  })

  const seederAddr = async (): Promise<string> => {
    for (let i = 0; i < 50; i++) {
      const a = seeder.address()
      if (a?.port) return `127.0.0.1:${a.port}`
      await new Promise((r) => setTimeout(r, 50))
    }
    throw new Error('seeder not listening')
  }

  it('opens, picks the video, streams arbitrary ranges and reads subtitle files', async () => {
    const t = await engine.open(seeded.torrentFile, 'tid-1')
    expect(t.infoHash).toBe(seeded.infoHash)
    expect(t.files[t.videoIndex].name).toBe('movie.mkv')
    expect(t.video.length).toBe(movie.length)
    expect(t.dir).toBe(path.join(root, 'data', 'tid-1'))
    expect(t.subtitles.map((s) => s.name)).toEqual(['movie.hun.srt'])
    t.addPeer(await seederAddr())

    const mid = await collect(t.video.createReadStream({ start: 2_000_000, end: 2_100_000 }))
    expect(mid.equals(movie.subarray(2_000_000, 2_100_001))).toBe(true)

    const srt = await t.readFile(t.subtitles[0].index)
    expect(srt.toString()).toContain('Szia')
    expect(t.stats().peers).toBeGreaterThanOrEqual(1)
  }, 30_000)

  it('open() is idempotent for the same key and close() keeps data on disk', async () => {
    const a = await engine.open(seeded.torrentFile, 'tid-1')
    const b = await engine.open(seeded.torrentFile, 'tid-1')
    expect(b).toBe(a)
    await engine.close('tid-1')
    expect(fs.existsSync(path.join(root, 'data', 'tid-1'))).toBe(true)
  }, 30_000)
})
```

- [ ] **Step 4: Run to verify failure**

Run: `npx vitest run tests/torrent`
Expected: FAIL — modules not found.

- [ ] **Step 5: Implement range helpers**

`src/torrent/range.ts`:
```ts
import type { FastifyReply } from 'fastify'
import type { StreamableFile } from './engine.ts'

export type ByteRange = { start: number; end: number }

export function parseRange(header: string | undefined, size: number): ByteRange | null | 'unsatisfiable' {
  if (!header) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!m || (m[1] === '' && m[2] === '')) return null
  let start: number
  let end: number
  if (m[1] === '') {
    const suffix = Number(m[2])
    if (suffix === 0) return 'unsatisfiable'
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(m[1])
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1)
  }
  if (start >= size || start > end) return 'unsatisfiable'
  return { start, end }
}

export function sendRange(reply: FastifyReply, file: StreamableFile, rangeHeader: string | undefined): FastifyReply {
  const range = parseRange(rangeHeader, file.length)
  if (range === 'unsatisfiable') return reply.code(416).header('content-range', `bytes */${file.length}`).send()
  const { start, end } = range ?? { start: 0, end: file.length - 1 }
  reply
    .code(range ? 206 : 200)
    .header('accept-ranges', 'bytes')
    .header('content-type', 'application/octet-stream')
    .header('content-length', String(end - start + 1))
  if (range) reply.header('content-range', `bytes ${start}-${end}/${file.length}`)
  return reply.send(file.createReadStream({ start, end }))
}
```

- [ ] **Step 6: Implement the engine**

`src/torrent/engine.ts`:
```ts
import path from 'node:path'
import type { Readable } from 'node:stream'
import WebTorrent from 'webtorrent'
import type { WTTorrent } from 'webtorrent'

export interface TorrentFileEntry {
  name: string
  path: string
  length: number
}

export interface TorrentStats {
  peers: number
  downloadSpeed: number
  uploadSpeed: number
  progress: number
  downloaded: number
}

export interface StreamableFile {
  name: string
  length: number
  createReadStream(range: { start: number; end: number }): Readable
}

export interface OpenedTorrent {
  key: string
  infoHash: string
  dir: string
  files: TorrentFileEntry[]
  videoIndex: number
  video: StreamableFile
  subtitles: { index: number; name: string }[]
  readFile(index: number): Promise<Buffer>
  stats(): TorrentStats
  addPeer(addr: string): void
}

export interface EngineOptions {
  dir: string
  client?: WebTorrent
  headTailBytes?: number
}

const VIDEO_EXT = /\.(mkv|mp4|m4v|avi|m2ts|ts|mov|wmv|webm|mpg)$/i
const SUB_EXT = /\.(srt|ass|ssa|vtt)$/i

export function pickVideoFile(files: TorrentFileEntry[]): number {
  let best = -1
  files.forEach((f, i) => {
    if (!VIDEO_EXT.test(f.name) || /sample/i.test(f.path)) return
    if (best === -1 || f.length > files[best].length) best = i
  })
  return best
}

export function subtitleFileIndexes(files: TorrentFileEntry[]): number[] {
  return files.flatMap((f, i) => (SUB_EXT.test(f.name) ? [i] : []))
}

export class TorrentEngine {
  private readonly client: WebTorrent
  private readonly dir: string
  private readonly headTailBytes: number
  private readonly open_ = new Map<string, Promise<OpenedTorrent>>()
  private readonly torrents = new Map<string, WTTorrent>()

  constructor(opts: EngineOptions) {
    this.dir = opts.dir
    this.headTailBytes = opts.headTailBytes ?? 10 * 1024 * 1024
    this.client = opts.client ?? new WebTorrent({ dht: false, lsd: false, natUpnp: false, natPmp: false, webSeeds: false })
  }

  open(torrentFile: Buffer, key: string, fileIndex?: number): Promise<OpenedTorrent> {
    const existing = this.open_.get(key)
    if (existing) return existing
    const p = this.add(torrentFile, key, fileIndex)
    this.open_.set(key, p)
    p.catch(() => this.open_.delete(key))
    return p
  }

  async close(key: string): Promise<void> {
    const t = this.torrents.get(key)
    this.open_.delete(key)
    this.torrents.delete(key)
    if (!t) return
    await new Promise<void>((resolve) => this.client.remove(t, { destroyStore: false }, () => resolve()))
  }

  async destroy(): Promise<void> {
    await new Promise<void>((resolve) => this.client.destroy(() => resolve()))
  }

  private add(torrentFile: Buffer, key: string, fileIndex?: number): Promise<OpenedTorrent> {
    const dir = path.join(this.dir, key)
    return new Promise((resolve, reject) => {
      const torrent = this.client.add(torrentFile, { path: dir, deselect: true }, (t) => {
        try {
          resolve(this.prepare(t, key, dir, fileIndex))
        } catch (err) {
          reject(err)
        }
      })
      torrent.once('error', reject)
    })
  }

  private prepare(t: WTTorrent, key: string, dir: string, fileIndex?: number): OpenedTorrent {
    this.torrents.set(key, t)
    const files = t.files.map((f) => ({ name: f.name, path: f.path, length: f.length }))
    const videoIndex = fileIndex ?? pickVideoFile(files)
    if (videoIndex < 0 || videoIndex >= files.length) throw new Error('No playable video file in torrent')
    const video = t.files[videoIndex]

    video.select(0)
    const subs = subtitleFileIndexes(files)
    for (const i of subs) t.files[i].select(1)

    // Prefetch container headers and trailing index (MKV cues / MP4 moov) at high priority.
    const pl = t.pieceLength
    const first = Math.floor(video.offset / pl)
    const last = Math.floor((video.offset + video.length - 1) / pl)
    const n = Math.max(1, Math.ceil(this.headTailBytes / pl))
    t.select(first, Math.min(last, first + n - 1), 1)
    t.select(Math.max(first, last - n + 1), last, 1)

    return {
      key,
      infoHash: t.infoHash,
      dir,
      files,
      videoIndex,
      video: {
        name: video.name,
        length: video.length,
        createReadStream: (range) => video.createReadStream(range),
      },
      subtitles: subs.map((index) => ({ index, name: files[index].name })),
      readFile: async (index) => Buffer.from(await t.files[index].arrayBuffer()),
      stats: () => ({
        peers: t.numPeers,
        downloadSpeed: t.downloadSpeed,
        uploadSpeed: t.uploadSpeed,
        progress: video.progress,
        downloaded: t.downloaded,
      }),
      addPeer: (addr) => {
        t.addPeer(addr)
      },
    }
  }
}
```

- [ ] **Step 7: Run tests**

Run: `npx vitest run tests/torrent && npx tsc -p tsconfig.json`
Expected: PASS. If the swarm test hangs, check that the seeder is listening (`seeder.address()`) and that both clients have `dht: false`; WebTorrent native `utp-native` build failures can be avoided by passing `utp: false` to both clients (spec §13 risk 2) — if so, add `utp: false` to the engine's default client options too.

- [ ] **Step 8: Commit**

```bash
git add -A
git commit -m "feat(torrent): WebTorrent engine with video selection, head/tail prefetch, range responses"
```

---
### Task 11: Playback manager, disk cache index and streaming/session API

**Files:**
- Create: `src/playback/cacheIndex.ts`, `src/playback/manager.ts`, `src/api/sessions.ts`
- Modify: `src/errors.ts` (add `NotFoundError`), `src/shared/vtt.ts` (add `srtToVtt`), `src/app.ts`, `src/main.ts`
- Test: `tests/playback/cacheIndex.test.ts`, `tests/playback/manager.test.ts`, `tests/api/sessions.test.ts`, `tests/shared/vtt.test.ts` (extend)

**Interfaces:**
- Consumes: `ReleaseService.downloadUrl` / `find` (Task 7), `NcoreClient.downloadTorrent` (Task 3), `TorrentEngine.open` / `close`, `OpenedTorrent`, `StreamableFile` (Task 10), `sendRange` (Task 10), `HlsSession`, `HlsSessionOptions`, `HlsStatus` (Task 9), `probe`, `MediaInfo`, `AudioTrack`, `SubtitleTrack` (Task 8), `pickAudio` (Task 8), `SEGMENT_SECONDS` (Task 8), `ProgressStore` (Task 6), `parseVtt`, `serializeVtt` (Task 8)
- Produces:
```ts
// errors.ts
export class NotFoundError extends Error {}           // mapped to 404 { error: 'not_found' }
// shared/vtt.ts
export function srtToVtt(srt: string): string
// cacheIndex.ts
export interface CacheEntry { torrentId: string; path: string; bytes: number; lastAccess: number }
export function chooseEvictions(entries: CacheEntry[], limitBytes: number, active: Set<string>): CacheEntry[]
export function diskUsage(dir: string): Promise<number>      // allocated bytes (sparse-aware)
export class CacheIndex {
  constructor(db: Db, now?: () => number)
  touch(torrentId: string, path: string, bytes: number): void
  all(): CacheEntry[]
  evict(limitBytes: number, active: Set<string>): Promise<string[]>   // removes dirs + rows, returns torrentIds
  clear(active: Set<string>): Promise<string[]>
}
// manager.ts
export interface StartRequest { tmdbId: number; torrentId: string; audioIndex?: number | null; subtitleId?: string | null; startAt?: number }
export interface SessionInfo { sessionId: string; tmdbId: number; torrentId: string; duration: number; audio: AudioTrack[]; subtitles: SubtitleTrack[]; audioIndex: number | null; burnedSubtitleId: string | null; startAt: number; playlistUrl: string }
export interface PlaybackStatus { sessionId: string; peers: number; downloadSpeed: number; progress: number; encoding: boolean; paused: boolean; segmentsDone: number; lastError: string | null }
export type HlsLike = Pick<HlsSession, 'playlist' | 'prewarm' | 'getSegment' | 'subtitleVtt' | 'status' | 'stop'>
export interface ManagerDeps {
  releases: Pick<ReleaseService, 'downloadUrl' | 'find'>
  ncore: Pick<NcoreClient, 'downloadTorrent'>
  engine: Pick<TorrentEngine, 'open' | 'close'>
  progress: ProgressStore
  cache: CacheIndex
  hlsDir: string
  internalBaseUrl: string                       // e.g. http://127.0.0.1:8080
  getSettings: () => { lang: Lang; cacheLimitGb: number }
  probe?: (input: string) => Promise<MediaInfo>
  createSession?: (opts: HlsSessionOptions) => HlsLike
  idleMs?: number                               // default 120000
  maxHeight?: number                            // default 2160
  now?: () => number
}
export class PlaybackManager {
  constructor(deps: ManagerDeps)
  start(req: StartRequest): Promise<SessionInfo>
  file(sessionId: string): StreamableFile                 // for /internal/file
  playlist(sessionId: string): string
  segment(sessionId: string, n: number): Promise<string>
  subtitle(sessionId: string, subId: string): Promise<string>
  status(sessionId: string): PlaybackStatus
  reportProgress(sessionId: string, position: number, duration: number): void
  end(sessionId: string): Promise<void>
  sweepIdle(): Promise<void>
  activeTorrentIds(): Set<string>
  clearCache(): Promise<string[]>                         // cache.clear(activeTorrentIds())
  shutdown(): Promise<void>
}
// api/sessions.ts
export function registerSessionRoutes(app: FastifyInstance, deps: { manager: PlaybackManager }): void
```
- HTTP:
  - `POST /api/sessions` body `StartRequest` → `SessionInfo`
  - `GET /api/sessions/:id/status` → `PlaybackStatus`
  - `POST /api/sessions/:id/progress` body `{ position, duration }` → `{ ok: true }`
  - `DELETE /api/sessions/:id` → `{ ok: true }`
  - `GET /stream/:id/index.m3u8` (`application/vnd.apple.mpegurl`, segment URIs `seg/<n>.ts`)
  - `GET /stream/:id/seg/:n.ts` (`video/mp2t`)
  - `GET /stream/:id/subs/:subId.vtt` (`text/vtt`) — `subId` is `emb-N` (embedded text track) or `ext-N` (torrent file index)
  - `GET /internal/file/:id` — byte-range access to the torrent video, **loopback only** (403 otherwise)
  - `POST /api/cache/clear` → `{ removed: string[] }`

**Behaviour:**
- `start()` with the **same torrentId** as the active session reuses the open torrent and its probe result, stops only the old HLS session and returns a new `sessionId` (used for audio/subtitle switches). A **different torrentId** ends the active session completely (torrent closed) first.
- Default audio = `pickAudio(info.audio, settings.lang)`. Image subtitle selected → burned (`burnSubtitleIndex`); text subtitles are never burned (served as WebVTT).
- Default `startAt` = saved progress position if not watched and more than 60 s before the end, else 0. The HLS session is prewarmed at `floor(startAt / 6)`.
- `end()` stops HLS, closes the torrent, records the torrent dir's disk usage in the cache index and evicts LRU entries above `cacheLimitGb`.
- Idle sessions (no playlist/segment/status/progress request for `idleMs`) are ended by `sweepIdle()` (run every 30 s from `main.ts`).

- [ ] **Step 1: Write failing tests**

Append to `tests/shared/vtt.test.ts`:
```ts
import { srtToVtt } from '../../src/shared/vtt.ts'

describe('srtToVtt', () => {
  it('converts SRT numbering and comma timestamps', () => {
    const srt = '1\r\n00:00:01,000 --> 00:00:02,500\r\nSzia\r\n\r\n2\r\n00:01:00,000 --> 00:01:01,000\r\n<i>Hello</i>\r\n'
    expect(srtToVtt(srt)).toBe('WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nSzia\n\n00:01:00.000 --> 00:01:01.000\n<i>Hello</i>\n')
  })
})
```

`tests/playback/cacheIndex.test.ts`:
```ts
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDb } from '../../src/db/index.ts'
import { CacheIndex, chooseEvictions, diskUsage } from '../../src/playback/cacheIndex.ts'

describe('chooseEvictions', () => {
  const e = (torrentId: string, bytes: number, lastAccess: number) => ({ torrentId, path: `/x/${torrentId}`, bytes, lastAccess })
  it('evicts least recently used until under the limit, skipping active', () => {
    const entries = [e('a', 40, 1), e('b', 40, 2), e('c', 40, 3)]
    expect(chooseEvictions(entries, 100, new Set()).map((x) => x.torrentId)).toEqual(['a'])
    expect(chooseEvictions(entries, 50, new Set(['a'])).map((x) => x.torrentId)).toEqual(['b', 'c'])
    expect(chooseEvictions(entries, 200, new Set())).toEqual([])
  })
})

describe('CacheIndex', () => {
  it('touches, evicts from disk and clears', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-cache-'))
    let t = 0
    const idx = new CacheIndex(openDb(':memory:'), () => ++t)
    for (const id of ['a', 'b']) {
      fs.mkdirSync(path.join(root, id))
      fs.writeFileSync(path.join(root, id, 'f'), Buffer.alloc(8192, 1))
      idx.touch(id, path.join(root, id), await diskUsage(path.join(root, id)))
    }
    expect(idx.all().map((x) => x.torrentId)).toEqual(['a', 'b'])
    expect(idx.all()[0].bytes).toBeGreaterThanOrEqual(8192)
    expect(await idx.evict(idx.all()[0].bytes, new Set())).toEqual(['a'])
    expect(fs.existsSync(path.join(root, 'a'))).toBe(false)
    expect(await idx.clear(new Set(['b']))).toEqual([])
    expect(await idx.clear(new Set())).toEqual(['b'])
    expect(idx.all()).toEqual([])
  })
})
```

`tests/playback/manager.test.ts`:
```ts
import { describe, it, expect, vi } from 'vitest'
import { Readable } from 'node:stream'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDb } from '../../src/db/index.ts'
import { ProgressStore } from '../../src/library/progress.ts'
import { CacheIndex } from '../../src/playback/cacheIndex.ts'
import { PlaybackManager } from '../../src/playback/manager.ts'
import type { HlsLike } from '../../src/playback/manager.ts'
import type { OpenedTorrent } from '../../src/torrent/engine.ts'
import type { MediaInfo } from '../../src/transcode/probe.ts'
import type { HlsSessionOptions } from '../../src/transcode/hlsSession.ts'
import { NotFoundError } from '../../src/errors.ts'

const info: MediaInfo = {
  duration: 6000,
  video: { codec: 'h264', width: 1920, height: 1080, hdr: false },
  audio: [
    { index: 0, lang: 'eng', codec: 'ac3', channels: 6, title: null, isDefault: true },
    { index: 1, lang: 'hun', codec: 'ac3', channels: 6, title: null, isDefault: false },
  ],
  subtitles: [
    { id: 'emb-0', index: 0, lang: 'hun', codec: 'subrip', title: null, forced: false, kind: 'text', external: false },
    { id: 'emb-1', index: 1, lang: 'eng', codec: 'hdmv_pgs_subtitle', title: null, forced: false, kind: 'image', external: false },
  ],
}

function fakeTorrent(key: string, dir: string): OpenedTorrent {
  return {
    key, infoHash: `hash-${key}`, dir,
    files: [{ name: 'movie.mkv', path: 'M/movie.mkv', length: 100 }, { name: 'movie.hun.srt', path: 'M/movie.hun.srt', length: 10 }],
    videoIndex: 0,
    video: { name: 'movie.mkv', length: 100, createReadStream: () => Readable.from([Buffer.alloc(1)]) },
    subtitles: [{ index: 1, name: 'movie.hun.srt' }],
    readFile: async () => Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nSzia\n'),
    stats: () => ({ peers: 3, downloadSpeed: 1000, uploadSpeed: 0, progress: 0.1, downloaded: 10 }),
    addPeer: () => {},
  }
}

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-mgr-'))
  const db = openDb(':memory:')
  const progress = new ProgressStore(db)
  const cache = new CacheIndex(db)
  const sessions: { opts: HlsSessionOptions; hls: HlsLike & { stop: ReturnType<typeof vi.fn>; prewarm: ReturnType<typeof vi.fn> } }[] = []
  const engine = {
    open: vi.fn(async (_buf: Buffer, key: string) => {
      fs.mkdirSync(path.join(root, 't', key), { recursive: true })
      return fakeTorrent(key, path.join(root, 't', key))
    }),
    close: vi.fn(async () => {}),
  }
  const probe = vi.fn(async () => info)
  let now = 0
  const mgr = new PlaybackManager({
    releases: { downloadUrl: (id: string) => (id === 'missing' ? null : `https://ncore.pro/torrents.php?action=download&id=${id}&key=0`), find: () => null },
    ncore: { downloadTorrent: vi.fn(async () => Buffer.from('d4:infoe')) },
    engine,
    progress,
    cache,
    hlsDir: path.join(root, 'hls'),
    internalBaseUrl: 'http://127.0.0.1:8080',
    getSettings: () => ({ lang: 'hu', cacheLimitGb: 100 }),
    probe,
    createSession: (opts) => {
      const hls = {
        playlist: () => '#EXTM3U',
        prewarm: vi.fn(),
        getSegment: vi.fn(async (n: number) => `/seg${n}.ts`),
        subtitleVtt: (i: number) => `WEBVTT\n\nemb ${i}`,
        status: () => ({ encoding: true, paused: false, startSegment: 0, highestDone: 3, segmentsDone: 4, lastError: null }),
        stop: vi.fn(async () => {}),
      }
      sessions.push({ opts, hls })
      return hls
    },
    idleMs: 1000,
    now: () => now,
  })
  return { mgr, engine, probe, sessions, progress, cache, advance: (ms: number) => { now += ms } }
}

describe('PlaybackManager', () => {
  it('start: downloads torrent, probes the internal URL, picks language audio, lists external subs', async () => {
    const { mgr, engine, probe, sessions } = setup()
    const s = await mgr.start({ tmdbId: 603, torrentId: '42' })
    expect(engine.open).toHaveBeenCalledWith(expect.any(Buffer), '42')
    expect(probe).toHaveBeenCalledWith(`http://127.0.0.1:8080/internal/file/${s.sessionId}`)
    expect(s.audioIndex).toBe(1)
    expect(s.subtitles.map((x) => x.id)).toEqual(['emb-0', 'emb-1', 'ext-1'])
    expect(s.subtitles[2]).toMatchObject({ lang: 'hun', kind: 'text', external: true })
    expect(s.playlistUrl).toBe(`/stream/${s.sessionId}/index.m3u8`)
    expect(sessions[0].opts).toMatchObject({ audioIndex: 1, burnSubtitleIndex: null, maxHeight: 2160 })
    expect(sessions[0].opts.info.subtitles.every((x) => !x.external)).toBe(true)
    expect(sessions[0].hls.prewarm).toHaveBeenCalledWith(0)
  })

  it('resumes from saved progress', async () => {
    const { mgr, progress, sessions } = setup()
    progress.save({ tmdbId: 603, position: 1300, duration: 6000 })
    const s = await mgr.start({ tmdbId: 603, torrentId: '42' })
    expect(s.startAt).toBe(1300)
    expect(sessions[0].hls.prewarm).toHaveBeenCalledWith(216)
  })

  it('switching audio on the same torrent reuses torrent and probe, replaces HLS session', async () => {
    const { mgr, engine, probe, sessions } = setup()
    const a = await mgr.start({ tmdbId: 603, torrentId: '42' })
    const b = await mgr.start({ tmdbId: 603, torrentId: '42', audioIndex: 0, startAt: 600 })
    expect(b.sessionId).not.toBe(a.sessionId)
    expect(engine.open).toHaveBeenCalledTimes(1)
    expect(probe).toHaveBeenCalledTimes(1)
    expect(engine.close).not.toHaveBeenCalled()
    expect(sessions[0].hls.stop).toHaveBeenCalled()
    expect(sessions[1].opts.audioIndex).toBe(0)
    expect(sessions[1].hls.prewarm).toHaveBeenCalledWith(100)
    expect(() => mgr.status(a.sessionId)).toThrow(NotFoundError)
  })

  it('switching release closes the previous torrent', async () => {
    const { mgr, engine } = setup()
    await mgr.start({ tmdbId: 603, torrentId: '42' })
    await mgr.start({ tmdbId: 603, torrentId: '43' })
    expect(engine.close).toHaveBeenCalledWith('42')
    expect([...mgr.activeTorrentIds()]).toEqual(['43'])
  })

  it('burns image subtitles only', async () => {
    const { mgr, sessions } = setup()
    const img = await mgr.start({ tmdbId: 1, torrentId: '42', subtitleId: 'emb-1' })
    expect(sessions[0].opts.burnSubtitleIndex).toBe(1)
    expect(img.burnedSubtitleId).toBe('emb-1')
    const txt = await mgr.start({ tmdbId: 1, torrentId: '42', subtitleId: 'emb-0' })
    expect(sessions[1].opts.burnSubtitleIndex).toBeNull()
    expect(txt.burnedSubtitleId).toBeNull()
  })

  it('serves embedded and external subtitles as WebVTT', async () => {
    const { mgr } = setup()
    const s = await mgr.start({ tmdbId: 1, torrentId: '42' })
    expect(await mgr.subtitle(s.sessionId, 'emb-0')).toBe('WEBVTT\n\nemb 0')
    expect(await mgr.subtitle(s.sessionId, 'ext-1')).toContain('00:00:01.000 --> 00:00:02.000\nSzia')
    await expect(mgr.subtitle(s.sessionId, 'ext-9')).rejects.toBeInstanceOf(NotFoundError)
  })

  it('reportProgress persists with torrent id; status merges torrent and encoder stats', async () => {
    const { mgr, progress } = setup()
    const s = await mgr.start({ tmdbId: 7, torrentId: '42' })
    mgr.reportProgress(s.sessionId, 120, 6000)
    expect(progress.get(7)).toMatchObject({ position: 120, duration: 6000, torrentId: '42' })
    expect(mgr.status(s.sessionId)).toMatchObject({ peers: 3, progress: 0.1, encoding: true, segmentsDone: 4 })
  })

  it('end() stops encoder, closes torrent and records cache usage; idle sweep ends stale sessions', async () => {
    const { mgr, engine, sessions, cache, advance } = setup()
    const s = await mgr.start({ tmdbId: 1, torrentId: '42' })
    advance(500)
    mgr.status(s.sessionId)
    await mgr.sweepIdle()
    expect(engine.close).not.toHaveBeenCalled()
    advance(1500)
    await mgr.sweepIdle()
    expect(sessions[0].hls.stop).toHaveBeenCalled()
    expect(engine.close).toHaveBeenCalledWith('42')
    expect(cache.all().map((e) => e.torrentId)).toEqual(['42'])
    expect(() => mgr.file(s.sessionId)).toThrow(NotFoundError)
  })

  it('unknown release → NotFoundError', async () => {
    const { mgr } = setup()
    await expect(mgr.start({ tmdbId: 1, torrentId: 'missing' })).rejects.toBeInstanceOf(NotFoundError)
  })
})
```

`tests/api/sessions.test.ts`:
```ts
import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import Fastify from 'fastify'
import { registerSessionRoutes } from '../../src/api/sessions.ts'
import type { PlaybackManager } from '../../src/playback/manager.ts'
import { NotFoundError } from '../../src/errors.ts'

function setup() {
  const seg = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ns-api-')), 'seg3.ts')
  fs.writeFileSync(seg, 'TSDATA')
  const known = (id: string) => { if (id !== 's1') throw new NotFoundError('no session') }
  const manager = {
    start: vi.fn(async (req: unknown) => ({ sessionId: 's1', req })),
    playlist: vi.fn((id: string) => { known(id); return '#EXTM3U\n' }),
    segment: vi.fn(async (id: string) => { known(id); return seg }),
    subtitle: vi.fn(async (id: string, sub: string) => { known(id); return `WEBVTT\n\n${sub}` }),
    status: vi.fn((id: string) => { known(id); return { sessionId: id, peers: 1 } }),
    reportProgress: vi.fn((id: string) => known(id)),
    end: vi.fn(async () => {}),
    file: vi.fn((id: string) => { known(id); return { name: 'f', length: 4, createReadStream: () => Readable.from([Buffer.from('abcd')]) } }),
    clearCache: vi.fn(async () => ['x']),
  } as unknown as PlaybackManager & { clearCache: () => Promise<string[]> }
  const app = Fastify()
  app.setErrorHandler((err, _req, reply) => reply.code(err instanceof NotFoundError ? 404 : (err as { statusCode?: number }).statusCode ?? 500).send({ error: err.name }))
  registerSessionRoutes(app, { manager })
  return { app, manager }
}

describe('session API', () => {
  it('POST /api/sessions validates and starts', async () => {
    const { app, manager } = setup()
    const ok = await app.inject({ method: 'POST', url: '/api/sessions', payload: { tmdbId: 603, torrentId: '42', startAt: 10 } })
    expect(ok.json().sessionId).toBe('s1')
    expect(manager.start).toHaveBeenCalledWith({ tmdbId: 603, torrentId: '42', startAt: 10 })
    const bad = await app.inject({ method: 'POST', url: '/api/sessions', payload: { tmdbId: 603 } })
    expect(bad.statusCode).toBe(400)
  })

  it('serves playlist, segments and subtitles with proper content types', async () => {
    const { app } = setup()
    const pl = await app.inject('/stream/s1/index.m3u8')
    expect(pl.headers['content-type']).toContain('application/vnd.apple.mpegurl')
    const seg = await app.inject('/stream/s1/seg/3.ts')
    expect(seg.headers['content-type']).toBe('video/mp2t')
    expect(seg.body).toBe('TSDATA')
    const sub = await app.inject('/stream/s1/subs/ext-1.vtt')
    expect(sub.headers['content-type']).toContain('text/vtt')
    expect(sub.body).toContain('ext-1')
    expect((await app.inject('/stream/s1/seg/x.ts')).statusCode).toBe(404)
    expect((await app.inject('/stream/nope/index.m3u8')).statusCode).toBe(404)
  })

  it('internal file route is loopback-only and supports ranges', async () => {
    const { app } = setup()
    const local = await app.inject({ url: '/internal/file/s1', headers: { range: 'bytes=0-1' }, remoteAddress: '127.0.0.1' })
    expect(local.statusCode).toBe(206)
    const lan = await app.inject({ url: '/internal/file/s1', remoteAddress: '192.168.1.20' })
    expect(lan.statusCode).toBe(403)
  })

  it('progress, status, delete and cache clear', async () => {
    const { app, manager } = setup()
    await app.inject({ method: 'POST', url: '/api/sessions/s1/progress', payload: { position: 5, duration: 100 } })
    expect(manager.reportProgress).toHaveBeenCalledWith('s1', 5, 100)
    expect((await app.inject('/api/sessions/s1/status')).json()).toEqual({ sessionId: 's1', peers: 1 })
    expect((await app.inject({ method: 'DELETE', url: '/api/sessions/s1' })).json()).toEqual({ ok: true })
    expect((await app.inject({ method: 'POST', url: '/api/cache/clear' })).json()).toEqual({ removed: ['x'] })
  })
})
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run tests/playback tests/api/sessions.test.ts tests/shared`
Expected: FAIL — modules/exports not found.

- [ ] **Step 3: Add NotFoundError, srtToVtt and the app error mapping**

Append to `src/errors.ts`:
```ts
export class NotFoundError extends Error {
  constructor(message = 'Not found') {
    super(message)
    this.name = 'NotFoundError'
  }
}
```

Append to `src/shared/vtt.ts`:
```ts
export function srtToVtt(srt: string): string {
  return serializeVtt(parseVtt(srt.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')))
}
```

In `src/app.ts` error handler, add before the generic fallback:
```ts
    if (err instanceof NotFoundError) return reply.code(404).send({ error: 'not_found', message: err.message })
```
(and add `NotFoundError` to the `./errors.ts` import).

- [ ] **Step 4: Implement the cache index**

`src/playback/cacheIndex.ts`:
```ts
import fs from 'node:fs'
import path from 'node:path'
import type { Db } from '../db/index.ts'

export interface CacheEntry {
  torrentId: string
  path: string
  bytes: number
  lastAccess: number
}

export function chooseEvictions(entries: CacheEntry[], limitBytes: number, active: Set<string>): CacheEntry[] {
  let total = entries.reduce((sum, e) => sum + e.bytes, 0)
  const out: CacheEntry[] = []
  for (const e of [...entries].sort((a, b) => a.lastAccess - b.lastAccess)) {
    if (total <= limitBytes) break
    if (active.has(e.torrentId)) continue
    out.push(e)
    total -= e.bytes
  }
  return out
}

/** Allocated bytes on disk; torrent payload files are sparse so `size` would overcount. */
export async function diskUsage(dir: string): Promise<number> {
  let total = 0
  let entries: fs.Dirent[]
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const e of entries) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) total += await diskUsage(p)
    else if (e.isFile()) total += (await fs.promises.stat(p)).blocks * 512
  }
  return total
}

export class CacheIndex {
  private readonly db: Db
  private readonly now: () => number

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db
    this.now = now
  }

  touch(torrentId: string, dir: string, bytes: number): void {
    this.db
      .prepare(
        `INSERT INTO cache_entries (torrent_id, path, bytes, last_access) VALUES (?, ?, ?, ?)
         ON CONFLICT(torrent_id) DO UPDATE SET path = excluded.path, bytes = excluded.bytes, last_access = excluded.last_access`,
      )
      .run(torrentId, dir, bytes, this.now())
  }

  all(): CacheEntry[] {
    const rows = this.db.prepare('SELECT torrent_id, path, bytes, last_access FROM cache_entries ORDER BY last_access ASC').all() as unknown as {
      torrent_id: string
      path: string
      bytes: number
      last_access: number
    }[]
    return rows.map((r) => ({ torrentId: r.torrent_id, path: r.path, bytes: r.bytes, lastAccess: r.last_access }))
  }

  evict(limitBytes: number, active: Set<string>): Promise<string[]> {
    return this.remove(chooseEvictions(this.all(), limitBytes, active))
  }

  clear(active: Set<string>): Promise<string[]> {
    return this.remove(this.all().filter((e) => !active.has(e.torrentId)))
  }

  private async remove(entries: CacheEntry[]): Promise<string[]> {
    for (const e of entries) {
      await fs.promises.rm(e.path, { recursive: true, force: true })
      this.db.prepare('DELETE FROM cache_entries WHERE torrent_id = ?').run(e.torrentId)
    }
    return entries.map((e) => e.torrentId)
  }
}
```

- [ ] **Step 5: Implement the playback manager**

`src/playback/manager.ts`:
```ts
import crypto from 'node:crypto'
import path from 'node:path'
import { NotFoundError } from '../errors.ts'
import type { ProgressStore } from '../library/progress.ts'
import type { ReleaseService } from '../library/releases.ts'
import type { NcoreClient } from '../ncore/client.ts'
import type { Lang } from '../ncore/types.ts'
import { srtToVtt } from '../shared/vtt.ts'
import type { OpenedTorrent, StreamableFile, TorrentEngine } from '../torrent/engine.ts'
import { SEGMENT_SECONDS } from '../transcode/ffmpegArgs.ts'
import { HlsSession } from '../transcode/hlsSession.ts'
import type { HlsSessionOptions } from '../transcode/hlsSession.ts'
import { probe as realProbe } from '../transcode/probe.ts'
import type { AudioTrack, MediaInfo, SubtitleTrack } from '../transcode/probe.ts'
import { pickAudio } from '../transcode/tracks.ts'
import { diskUsage } from './cacheIndex.ts'
import type { CacheIndex } from './cacheIndex.ts'

export interface StartRequest {
  tmdbId: number
  torrentId: string
  audioIndex?: number | null
  subtitleId?: string | null
  startAt?: number
}

export interface SessionInfo {
  sessionId: string
  tmdbId: number
  torrentId: string
  duration: number
  audio: AudioTrack[]
  subtitles: SubtitleTrack[]
  audioIndex: number | null
  burnedSubtitleId: string | null
  startAt: number
  playlistUrl: string
}

export interface PlaybackStatus {
  sessionId: string
  peers: number
  downloadSpeed: number
  progress: number
  encoding: boolean
  paused: boolean
  segmentsDone: number
  lastError: string | null
}

export type HlsLike = Pick<HlsSession, 'playlist' | 'prewarm' | 'getSegment' | 'subtitleVtt' | 'status' | 'stop'>

export interface ManagerDeps {
  releases: Pick<ReleaseService, 'downloadUrl' | 'find'>
  ncore: Pick<NcoreClient, 'downloadTorrent'>
  engine: Pick<TorrentEngine, 'open' | 'close'>
  progress: ProgressStore
  cache: CacheIndex
  hlsDir: string
  internalBaseUrl: string
  getSettings: () => { lang: Lang; cacheLimitGb: number }
  probe?: (input: string) => Promise<MediaInfo>
  createSession?: (opts: HlsSessionOptions) => HlsLike
  idleMs?: number
  maxHeight?: number
  now?: () => number
}

interface Active {
  id: string
  tmdbId: number
  torrentId: string
  torrent: OpenedTorrent
  info: MediaInfo | null
  subtitles: SubtitleTrack[]
  hls: HlsLike | null
  lastSeen: number
}

const GB = 1024 ** 3

function externalSubtitleTracks(t: OpenedTorrent): SubtitleTrack[] {
  return t.subtitles
    .filter((s) => /\.(srt|vtt)$/i.test(s.name))
    .map((s) => ({
      id: `ext-${s.index}`,
      index: s.index,
      lang: /[._-](hun|hu|magyar)[._-]/i.test(s.name) ? 'hun' : /[._-](eng|en|english)[._-]/i.test(s.name) ? 'eng' : null,
      codec: s.name.toLowerCase().endsWith('.vtt') ? 'webvtt' : 'subrip',
      title: s.name,
      forced: /forced/i.test(s.name),
      kind: 'text' as const,
      external: true,
    }))
}

export class PlaybackManager {
  private readonly deps: ManagerDeps
  private readonly probeFn: (input: string) => Promise<MediaInfo>
  private readonly createSession: (opts: HlsSessionOptions) => HlsLike
  private readonly now: () => number
  private active: Active | null = null

  constructor(deps: ManagerDeps) {
    this.deps = deps
    this.probeFn = deps.probe ?? ((input) => realProbe(input))
    this.createSession = deps.createSession ?? ((opts) => new HlsSession(opts))
    this.now = deps.now ?? Date.now
  }

  async start(req: StartRequest): Promise<SessionInfo> {
    const prev = this.active
    let torrent: OpenedTorrent
    let info: MediaInfo | null = null
    if (prev && prev.torrentId === req.torrentId) {
      torrent = prev.torrent
      info = prev.info
      await prev.hls?.stop()
      this.active = null
    } else {
      if (prev) await this.end(prev.id)
      const url = this.deps.releases.downloadUrl(req.torrentId)
      if (!url) throw new NotFoundError(`Unknown release ${req.torrentId}`)
      const buf = await this.deps.ncore.downloadTorrent(url)
      torrent = await this.deps.engine.open(buf, req.torrentId)
    }

    const id = crypto.randomUUID()
    const entry: Active = { id, tmdbId: req.tmdbId, torrentId: req.torrentId, torrent, info, subtitles: [], hls: null, lastSeen: this.now() }
    this.active = entry

    if (!entry.info) entry.info = await this.probeFn(`${this.deps.internalBaseUrl}/internal/file/${id}`)
    const media = entry.info
    entry.subtitles = [...media.subtitles, ...externalSubtitleTracks(torrent)]

    const settings = this.deps.getSettings()
    const audioIndex = req.audioIndex !== undefined ? req.audioIndex : pickAudio(media.audio, settings.lang)
    const chosenSub = req.subtitleId ? entry.subtitles.find((s) => s.id === req.subtitleId) : undefined
    const burn = chosenSub && chosenSub.kind === 'image' && !chosenSub.external ? chosenSub : null

    entry.hls = this.createSession({
      input: `${this.deps.internalBaseUrl}/internal/file/${id}`,
      info: { ...media, subtitles: media.subtitles.filter((s) => !s.external) },
      audioIndex,
      burnSubtitleIndex: burn ? burn.index : null,
      dir: path.join(this.deps.hlsDir, id),
      maxHeight: this.deps.maxHeight ?? 2160,
    })

    const startAt = req.startAt ?? this.resumePosition(req.tmdbId, media.duration)
    entry.hls.prewarm(Math.floor(startAt / SEGMENT_SECONDS))
    this.deps.cache.touch(req.torrentId, torrent.dir, 0)

    return {
      sessionId: id,
      tmdbId: req.tmdbId,
      torrentId: req.torrentId,
      duration: media.duration,
      audio: media.audio,
      subtitles: entry.subtitles,
      audioIndex,
      burnedSubtitleId: burn ? burn.id : null,
      startAt,
      playlistUrl: `/stream/${id}/index.m3u8`,
    }
  }

  file(sessionId: string): StreamableFile {
    // The internal file route is hit by ffprobe/ffmpeg, not the viewer: it must not refresh lastSeen.
    return this.get(sessionId, false).torrent.video
  }

  playlist(sessionId: string): string {
    return this.hls(sessionId).playlist((n) => `seg/${n}.ts`)
  }

  segment(sessionId: string, n: number): Promise<string> {
    return this.hls(sessionId).getSegment(n)
  }

  async subtitle(sessionId: string, subId: string): Promise<string> {
    const a = this.get(sessionId)
    const track = a.subtitles.find((s) => s.id === subId && s.kind === 'text')
    if (!track) throw new NotFoundError(`Unknown subtitle ${subId}`)
    if (!track.external) return this.hls(sessionId).subtitleVtt(track.index)
    const raw = (await a.torrent.readFile(track.index)).toString('utf8')
    return track.codec === 'webvtt' ? raw : srtToVtt(raw)
  }

  status(sessionId: string): PlaybackStatus {
    const a = this.get(sessionId)
    const t = a.torrent.stats()
    const h = this.hls(sessionId).status()
    return {
      sessionId,
      peers: t.peers,
      downloadSpeed: t.downloadSpeed,
      progress: t.progress,
      encoding: h.encoding,
      paused: h.paused,
      segmentsDone: h.segmentsDone,
      lastError: h.lastError,
    }
  }

  reportProgress(sessionId: string, position: number, duration: number): void {
    const a = this.get(sessionId)
    this.deps.progress.save({ tmdbId: a.tmdbId, torrentId: a.torrentId, imdbId: this.deps.releases.find(a.torrentId)?.release.imdbId ?? null, position, duration })
  }

  async end(sessionId: string): Promise<void> {
    const a = this.active
    if (!a || a.id !== sessionId) return
    this.active = null
    await a.hls?.stop()
    await this.deps.engine.close(a.torrentId)
    this.deps.cache.touch(a.torrentId, a.torrent.dir, await diskUsage(a.torrent.dir))
    await this.deps.cache.evict(this.deps.getSettings().cacheLimitGb * GB, this.activeTorrentIds())
  }

  async sweepIdle(): Promise<void> {
    const a = this.active
    if (a && this.now() - a.lastSeen > (this.deps.idleMs ?? 120_000)) await this.end(a.id)
  }

  activeTorrentIds(): Set<string> {
    return new Set(this.active ? [this.active.torrentId] : [])
  }

  clearCache(): Promise<string[]> {
    return this.deps.cache.clear(this.activeTorrentIds())
  }

  async shutdown(): Promise<void> {
    if (this.active) await this.end(this.active.id)
  }

  private get(sessionId: string, touch = true): Active {
    const a = this.active
    if (!a || a.id !== sessionId) throw new NotFoundError('Playback session not found')
    if (touch) a.lastSeen = this.now()
    return a
  }

  private hls(sessionId: string): HlsLike {
    const a = this.get(sessionId)
    if (!a.hls) throw new NotFoundError('Playback session is not ready')
    return a.hls
  }

  private resumePosition(tmdbId: number, duration: number): number {
    const p = this.deps.progress.get(tmdbId)
    if (!p || p.watched || p.position > duration - 60) return 0
    return p.position
  }
}
```

- [ ] **Step 6: Implement session routes**

`src/api/sessions.ts`:
```ts
import fs from 'node:fs'
import type { FastifyInstance } from 'fastify'
import { NotFoundError } from '../errors.ts'
import type { PlaybackManager, StartRequest } from '../playback/manager.ts'
import { sendRange } from '../torrent/range.ts'

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

const startSchema = {
  body: {
    type: 'object',
    required: ['tmdbId', 'torrentId'],
    additionalProperties: false,
    properties: {
      tmdbId: { type: 'integer' },
      torrentId: { type: 'string', minLength: 1 },
      audioIndex: { type: ['integer', 'null'] },
      subtitleId: { type: ['string', 'null'] },
      startAt: { type: 'number', minimum: 0 },
    },
  },
} as const

const progressSchema = {
  body: {
    type: 'object',
    required: ['position', 'duration'],
    properties: { position: { type: 'number', minimum: 0 }, duration: { type: 'number', minimum: 0 } },
  },
} as const

type Id = { Params: { id: string } }

export function registerSessionRoutes(app: FastifyInstance, deps: { manager: PlaybackManager }): void {
  const { manager } = deps

  app.post('/api/sessions', { schema: startSchema }, async (req) => manager.start(req.body as StartRequest))

  app.get<Id>('/api/sessions/:id/status', async (req) => manager.status(req.params.id))

  app.post<Id & { Body: { position: number; duration: number } }>('/api/sessions/:id/progress', { schema: progressSchema }, async (req) => {
    manager.reportProgress(req.params.id, req.body.position, req.body.duration)
    return { ok: true }
  })

  app.delete<Id>('/api/sessions/:id', async (req) => {
    await manager.end(req.params.id)
    return { ok: true }
  })

  app.post('/api/cache/clear', async () => ({ removed: await manager.clearCache() }))

  app.get<Id>('/stream/:id/index.m3u8', async (req, reply) => {
    reply.header('cache-control', 'no-store').type('application/vnd.apple.mpegurl')
    return manager.playlist(req.params.id)
  })

  app.get<{ Params: { id: string; file: string } }>('/stream/:id/seg/:file', async (req, reply) => {
    const m = /^(\d+)\.ts$/.exec(req.params.file)
    if (!m) throw new NotFoundError('Bad segment name')
    const file = await manager.segment(req.params.id, Number(m[1]))
    return reply.type('video/mp2t').header('cache-control', 'no-store').send(fs.createReadStream(file))
  })

  app.get<{ Params: { id: string; file: string } }>('/stream/:id/subs/:file', async (req, reply) => {
    const m = /^((?:emb|ext)-\d+)\.vtt$/.exec(req.params.file)
    if (!m) throw new NotFoundError('Bad subtitle name')
    reply.type('text/vtt; charset=utf-8').header('cache-control', 'no-store')
    return manager.subtitle(req.params.id, m[1])
  })

  app.get<Id>('/internal/file/:id', (req, reply) => {
    if (!LOOPBACK.has(req.ip)) return reply.code(403).send({ error: 'forbidden' })
    return sendRange(reply, manager.file(req.params.id), req.headers.range)
  })
}
```

- [ ] **Step 7: Wire into app and main**

Modify `src/app.ts`:
```ts
import { registerSessionRoutes } from './api/sessions.ts'
import type { PlaybackManager } from './playback/manager.ts'
// AppDeps gains:
  playback: { manager: PlaybackManager }
// buildApp:
registerSessionRoutes(app, deps.playback)
```

Modify `src/main.ts`:
```ts
import { TorrentEngine } from './torrent/engine.ts'
import { CacheIndex } from './playback/cacheIndex.ts'
import { PlaybackManager } from './playback/manager.ts'

const engine = new TorrentEngine({ dir: config.torrentDir })
const cache = new CacheIndex(db)
const manager = new PlaybackManager({
  releases, ncore, engine, progress, cache,
  hlsDir: config.hlsDir,
  internalBaseUrl: `http://127.0.0.1:${config.port}`,
  getSettings: () => settings.get(),
})
setInterval(() => void manager.sweepIdle(), 30_000).unref()

// stale HLS output from a previous run is never valid
fs.rmSync(config.hlsDir, { recursive: true, force: true })
fs.mkdirSync(config.hlsDir, { recursive: true })

// buildApp deps gain:
  playback: { manager },

// after app.listen:
const shutdown = async () => {
  await manager.shutdown()
  await engine.destroy()
  await app.close()
  process.exit(0)
}
process.once('SIGINT', () => void shutdown())
process.once('SIGTERM', () => void shutdown())
```
(Place the `fs.rmSync(config.hlsDir…)` lines *before* the existing `mkdirSync` loop or replace the loop's hlsDir handling so the dir exists afterwards.)

- [ ] **Step 8: Run all tests and typecheck**

Run: `npx vitest run && npx tsc -p tsconfig.json`
Expected: PASS.

- [ ] **Step 9: End-to-end smoke test against the real stack (manual, needs Setup done — do it after Task 12 if not yet configured)**

```bash
node src/main.ts &
# pick a seeded release id from:  curl -s localhost:8080/api/movies/603/releases | jq '.groups[0].releases[0].torrentId'
curl -s -XPOST localhost:8080/api/sessions -H 'content-type: application/json' -d '{"tmdbId":603,"torrentId":"<ID>"}' | tee /tmp/s.json
SID=$(jq -r .sessionId /tmp/s.json)
curl -s localhost:8080/stream/$SID/index.m3u8 | head
curl -s -o /tmp/seg0.ts localhost:8080/stream/$SID/seg/0.ts && ffprobe -v error -show_entries stream=codec_name /tmp/seg0.ts
kill %1
```
Expected: playlist lists segments; `seg0.ts` contains `h264` + `aac`.

- [ ] **Step 10: Commit**

```bash
git add -A
git commit -m "feat(playback): playback manager, LRU disk cache, HLS + internal range streaming API"
```

---
### Task 12: Web app scaffold — Vite/React, API client, layout, Setup & Settings pages, static serving

**Files:**
- Create: `web/index.html`, `web/vite.config.ts`, `web/tsconfig.json`, `web/src/main.tsx`, `web/src/App.tsx`, `web/src/api.ts`, `web/src/format.ts`, `web/src/filter.tsx`, `web/src/styles.css`, `web/src/components/Nav.tsx`, `web/src/pages/Setup.tsx`, `web/src/pages/Settings.tsx`
- Modify: `package.json` (deps + typecheck script), `src/app.ts` (serve `web/dist` with SPA fallback)
- Test: `tests/web/format.test.ts`, `tests/api/static.test.ts`

**Interfaces:**
- Consumes (types only, via `import type` from the server): `CardMovie`, `Row` (Task 6), `MovieDetails` (Task 4), `ReleasesPayload` (Task 7), `Release` (Task 2), `Progress` (Task 6), `Availability` (Task 6), `Settings` (Task 5), `SessionInfo`, `PlaybackStatus`, `StartRequest` (Task 11)
- Produces (`web/src/api.ts`):
```ts
export class ApiError extends Error { status: number; code: string }
export const api: {
  status(): Promise<{ configured: boolean; ncoreUser: string | null }>
  setup(body: { ncoreUser: string; ncorePass: string; tmdbKey: string; lang: 'hu' | 'en' }): Promise<{ ok: true }>
  settings(): Promise<Settings>
  saveSettings(patch: Partial<Settings>): Promise<Settings>
  logout(): Promise<{ ok: true }>
  clearCache(): Promise<{ removed: string[] }>
  home(): Promise<{ hero: CardMovie | null; rows: Row[] }>
  search(q: string): Promise<{ results: CardMovie[]; recent: string[] }>
  recordSearch(q: string): Promise<{ ok: true }>
  movie(id: number): Promise<MoviePage>
  refreshReleases(id: number): Promise<ReleasesPayload>
  setWatched(id: number, watched: boolean): Promise<Progress>
  startSession(req: StartRequest): Promise<SessionInfo>
  sessionStatus(id: string): Promise<PlaybackStatus>
  reportProgress(id: string, position: number, duration: number): Promise<{ ok: true }>
  endSession(id: string): void      // fire-and-forget, keepalive
}
export interface MoviePage { movie: MovieDetails; releases: ReleasesPayload; progress: Progress | null; availability: Availability | null }
```
- Produces (`web/src/format.ts`): `formatClock(sec)`, `formatRuntime(min)`, `formatBytes(n)`, `formatSpeed(bytesPerSec)`, `tmdbImage(path, size)`
- Produces (`web/src/filter.tsx`): `FilterProvider`, `useFilter(): { onlyAvailable: boolean; setOnlyAvailable(v: boolean): void; apply<T extends CardMovie>(items: T[]): T[] }`
- On any API error with code `ncore_auth` / `tmdb_auth` / `not_configured`, `api` dispatches `window` event `auth-required`; `App` navigates to `/setup`.

- [ ] **Step 1: Install frontend dependencies and scripts**

```bash
npm i react@19 react-dom@19 react-router@7 hls.js@1
npm i -D vite@7 @vitejs/plugin-react @types/react @types/react-dom
npm pkg set scripts.typecheck="tsc -p tsconfig.json && tsc -p web/tsconfig.json"
```

- [ ] **Step 2: Vite, TS config, HTML entry**

`web/vite.config.ts`:
```ts
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const root = fileURLToPath(new URL('.', import.meta.url))

export default defineConfig({
  root,
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true },
  server: {
    port: 5173,
    fs: { allow: ['..'] },
    proxy: { '/api': 'http://127.0.0.1:8080', '/stream': 'http://127.0.0.1:8080' },
  },
})
```

`web/tsconfig.json`:
```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "jsx": "react-jsx",
    "strict": true,
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "verbatimModuleSyntax": true,
    "skipLibCheck": true,
    "lib": ["ES2022", "DOM", "DOM.Iterable"],
    "types": ["node", "vite/client"]
  },
  "include": ["src", "vite.config.ts", "../tests/web"]
}
```

`web/index.html`:
```html
<!doctype html>
<html lang="hu">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="color-scheme" content="dark" />
    <title>nStream</title>
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet" />
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
```

- [ ] **Step 3: Write failing tests (format helpers, static serving)**

`tests/web/format.test.ts`:
```ts
import { it, expect } from 'vitest'
import { formatBytes, formatClock, formatRuntime, formatSpeed, tmdbImage } from '../../web/src/format.ts'

it('formats clock time', () => {
  expect(formatClock(0)).toBe('0:00')
  expect(formatClock(65.4)).toBe('1:05')
  expect(formatClock(3723)).toBe('1:02:03')
  expect(formatClock(Number.NaN)).toBe('0:00')
})

it('formats runtime, bytes, speed', () => {
  expect(formatRuntime(136)).toBe('2h 16m')
  expect(formatRuntime(45)).toBe('45m')
  expect(formatRuntime(null)).toBe('')
  expect(formatBytes(24443440997)).toBe('22.8 GB')
  expect(formatBytes(734003200)).toBe('700 MB')
  expect(formatSpeed(2.5 * 1024 * 1024)).toBe('2.5 MB/s')
  expect(formatSpeed(0)).toBe('0 KB/s')
})

it('builds TMDB image URLs', () => {
  expect(tmdbImage('/p.jpg', 'w342')).toBe('https://image.tmdb.org/t/p/w342/p.jpg')
  expect(tmdbImage(null, 'w342')).toBeNull()
})
```

`tests/api/static.test.ts`:
```ts
import { it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerStatic } from '../../src/app.ts'
import Fastify from 'fastify'

it('serves the SPA with index.html fallback but keeps API 404s as JSON', async () => {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-dist-'))
  fs.writeFileSync(path.join(dist, 'index.html'), '<div id="root"></div>')
  fs.mkdirSync(path.join(dist, 'assets'))
  fs.writeFileSync(path.join(dist, 'assets', 'app.js'), 'console.log(1)')
  const app = Fastify()
  registerStatic(app, dist)
  expect((await app.inject('/assets/app.js')).body).toBe('console.log(1)')
  expect((await app.inject('/movie/603')).body).toContain('root')
  const api = await app.inject('/api/nope')
  expect(api.statusCode).toBe(404)
  expect(api.json()).toEqual({ error: 'not_found' })
})
```

- [ ] **Step 4: Run to verify failure**

Run: `npx vitest run tests/web tests/api/static.test.ts`
Expected: FAIL — modules/exports not found.

- [ ] **Step 5: Implement static serving in the server**

In `src/app.ts` add:
```ts
import fs from 'node:fs'
import fastifyStatic from '@fastify/static'

export function registerStatic(app: FastifyInstance, dist: string): void {
  app.register(fastifyStatic, { root: dist, wildcard: false })
  app.setNotFoundHandler((req, reply) => {
    const isApp = req.method === 'GET' && !/^\/(api|stream|internal)\//.test(req.url)
    if (isApp) return reply.type('text/html').sendFile('index.html')
    return reply.code(404).send({ error: 'not_found' })
  })
}
```
and at the end of `buildApp`, before `return app`:
```ts
  if (fs.existsSync(deps.config.webDist)) registerStatic(app, deps.config.webDist)
```
(Fastify queues the plugin registration; `app.listen()` / `inject()` wait for it. Do not `await app.register` here — `setNotFoundHandler` must be called before boot.)

- [ ] **Step 6: Implement format helpers and the API client**

`web/src/format.ts`:
```ts
export function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) sec = 0
  const s = Math.floor(sec)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`
}

export function formatRuntime(min: number | null): string {
  if (!min) return ''
  const h = Math.floor(min / 60)
  const m = min % 60
  return h > 0 ? `${h}h ${m}m` : `${m}m`
}

export function formatBytes(n: number): string {
  const gb = n / 1024 ** 3
  if (gb >= 1) return `${gb.toFixed(1)} GB`
  return `${Math.round(n / 1024 ** 2)} MB`
}

export function formatSpeed(bytesPerSec: number): string {
  const mb = bytesPerSec / 1024 ** 2
  if (mb >= 1) return `${mb.toFixed(1)} MB/s`
  return `${Math.round(bytesPerSec / 1024)} KB/s`
}

export function tmdbImage(path: string | null, size: 'w185' | 'w342' | 'w500' | 'w780' | 'w1280' | 'original'): string | null {
  return path ? `https://image.tmdb.org/t/p/${size}${path}` : null
}
```

`web/src/api.ts`:
```ts
import type { CardMovie, Row } from '../../src/api/browse.ts'
import type { ReleasesPayload } from '../../src/api/movies.ts'
import type { Availability } from '../../src/library/availability.ts'
import type { Progress } from '../../src/library/progress.ts'
import type { PlaybackStatus, SessionInfo, StartRequest } from '../../src/playback/manager.ts'
import type { Settings } from '../../src/settings/settings.ts'
import type { MovieDetails } from '../../src/tmdb/client.ts'

export type { CardMovie, Row, ReleasesPayload, Progress, PlaybackStatus, SessionInfo, Settings, MovieDetails }
export type { Release } from '../../src/ncore/types.ts'
export type { ReleaseGroup } from '../../src/ncore/ranking.ts'
export type { AudioTrack, SubtitleTrack } from '../../src/transcode/probe.ts'

export interface MoviePage {
  movie: MovieDetails
  releases: ReleasesPayload
  progress: Progress | null
  availability: Availability | null
}

export class ApiError extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

const AUTH_CODES = new Set(['ncore_auth', 'tmdb_auth', 'not_configured'])

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new ApiError(res.status, data.error ?? 'error', data.message ?? res.statusText)
    if (AUTH_CODES.has(err.code)) window.dispatchEvent(new CustomEvent('auth-required'))
    throw err
  }
  return data as T
}

export const api = {
  status: () => request<{ configured: boolean; ncoreUser: string | null }>('GET', '/api/status'),
  setup: (body: { ncoreUser: string; ncorePass: string; tmdbKey: string; lang: 'hu' | 'en' }) => request<{ ok: true }>('POST', '/api/setup', body),
  settings: () => request<Settings>('GET', '/api/settings'),
  saveSettings: (patch: Partial<Settings>) => request<Settings>('PUT', '/api/settings', patch),
  logout: () => request<{ ok: true }>('POST', '/api/logout'),
  clearCache: () => request<{ removed: string[] }>('POST', '/api/cache/clear'),
  home: () => request<{ hero: CardMovie | null; rows: Row[] }>('GET', '/api/browse/home'),
  search: (q: string) => request<{ results: CardMovie[]; recent: string[] }>('GET', `/api/search?q=${encodeURIComponent(q)}`),
  recordSearch: (q: string) => request<{ ok: true }>('POST', '/api/search/history', { q }),
  movie: (id: number) => request<MoviePage>('GET', `/api/movies/${id}`),
  refreshReleases: (id: number) => request<ReleasesPayload>('GET', `/api/movies/${id}/releases`),
  setWatched: (id: number, watched: boolean) => request<Progress>('POST', `/api/movies/${id}/watched`, { watched }),
  startSession: (req: StartRequest) => request<SessionInfo>('POST', '/api/sessions', req),
  sessionStatus: (id: string) => request<PlaybackStatus>('GET', `/api/sessions/${id}/status`),
  reportProgress: (id: string, position: number, duration: number) =>
    request<{ ok: true }>('POST', `/api/sessions/${id}/progress`, { position, duration }),
  endSession: (id: string) => {
    void fetch(`/api/sessions/${id}`, { method: 'DELETE', keepalive: true }).catch(() => {})
  },
}
```

- [ ] **Step 7: Run the unit tests**

Run: `npx vitest run tests/web tests/api/static.test.ts`
Expected: PASS.

- [ ] **Step 8: Availability filter context**

`web/src/filter.tsx`:
```tsx
import { createContext, useContext, useState } from 'react'
import type { ReactNode } from 'react'
import type { CardMovie } from './api.ts'

interface FilterValue {
  onlyAvailable: boolean
  setOnlyAvailable: (v: boolean) => void
  apply: <T extends CardMovie>(items: T[]) => T[]
}

const FilterContext = createContext<FilterValue | null>(null)
const KEY = 'nstream.onlyAvailable'

function readInitial(): boolean {
  try {
    return localStorage.getItem(KEY) === '1'
  } catch {
    return false
  }
}

export function FilterProvider({ children }: { children: ReactNode }) {
  const [onlyAvailable, set] = useState(readInitial)
  const setOnlyAvailable = (v: boolean) => {
    set(v)
    try {
      localStorage.setItem(KEY, v ? '1' : '0')
    } catch {
      /* storage unavailable — keep in-memory value */
    }
  }
  const apply = <T extends CardMovie>(items: T[]): T[] => (onlyAvailable ? items.filter((i) => i.availability?.available) : items)
  return <FilterContext.Provider value={{ onlyAvailable, setOnlyAvailable, apply }}>{children}</FilterContext.Provider>
}

export function useFilter(): FilterValue {
  const v = useContext(FilterContext)
  if (!v) throw new Error('useFilter outside FilterProvider')
  return v
}
```

- [ ] **Step 9: App shell, routing and nav**

`web/src/main.tsx`:
```tsx
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import { App } from './App.tsx'
import { FilterProvider } from './filter.tsx'
import './styles.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <FilterProvider>
        <App />
      </FilterProvider>
    </BrowserRouter>
  </StrictMode>,
)
```

`web/src/App.tsx` (Home/Search/Movie/Player pages are created in Tasks 13–15; until then their routes render a placeholder — replace the placeholder imports as those tasks land):
```tsx
import { useEffect, useState } from 'react'
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router'
import { api } from './api.ts'
import { Nav } from './components/Nav.tsx'
import { Settings } from './pages/Settings.tsx'
import { Setup } from './pages/Setup.tsx'

const Placeholder = ({ name }: { name: string }) => <main className="page"><p className="muted">{name} — coming soon</p></main>

export function App() {
  const navigate = useNavigate()
  const location = useLocation()
  const [configured, setConfigured] = useState<boolean | null>(null)

  useEffect(() => {
    api.status().then((s) => setConfigured(s.configured)).catch(() => setConfigured(false))
  }, [])

  useEffect(() => {
    const onAuth = () => {
      setConfigured(false)
      navigate('/setup')
    }
    window.addEventListener('auth-required', onAuth)
    return () => window.removeEventListener('auth-required', onAuth)
  }, [navigate])

  if (configured === null) return <div className="splash" />
  if (!configured && location.pathname !== '/setup') return <Navigate to="/setup" replace />

  const inPlayer = location.pathname.startsWith('/watch/')
  return (
    <>
      {!inPlayer && location.pathname !== '/setup' && <Nav />}
      <Routes>
        <Route path="/setup" element={<Setup onDone={() => { setConfigured(true); navigate('/') }} />} />
        <Route path="/settings" element={<Settings />} />
        <Route path="/" element={<Placeholder name="Home" />} />
        <Route path="/search" element={<Placeholder name="Search" />} />
        <Route path="/movie/:id" element={<Placeholder name="Movie" />} />
        <Route path="/watch/:id" element={<Placeholder name="Player" />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </>
  )
}
```

`web/src/components/Nav.tsx`:
```tsx
import { useEffect, useState } from 'react'
import { Link, NavLink } from 'react-router'
import { useFilter } from '../filter.tsx'

export function Nav() {
  const { onlyAvailable, setOnlyAvailable } = useFilter()
  const [scrolled, setScrolled] = useState(false)
  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 20)
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])

  return (
    <header className={`nav ${scrolled ? 'nav--solid' : ''}`}>
      <Link to="/" className="nav__logo">nStream</Link>
      <nav className="nav__links">
        <NavLink to="/" end>Home</NavLink>
        <NavLink to="/search">Search</NavLink>
      </nav>
      <div className="nav__right">
        <label className="toggle" title="Only show titles with a seeded nCore release (titles you've opened)">
          <input type="checkbox" checked={onlyAvailable} onChange={(e) => setOnlyAvailable(e.target.checked)} />
          <span>Only available</span>
        </label>
        <NavLink to="/settings" className="nav__icon" aria-label="Settings">⚙</NavLink>
      </div>
    </header>
  )
}
```

- [ ] **Step 10: Setup and Settings pages**

`web/src/pages/Setup.tsx`:
```tsx
import { useState } from 'react'
import type { FormEvent } from 'react'
import { ApiError, api } from '../api.ts'

const MESSAGES: Record<string, string> = {
  tmdb_key_invalid: 'TMDB rejected that API key.',
  ncore_auth: 'nCore login failed — check username and password.',
}

export function Setup({ onDone }: { onDone: () => void }) {
  const [form, setForm] = useState({ ncoreUser: '', ncorePass: '', tmdbKey: '', lang: 'hu' as 'hu' | 'en' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await api.setup(form)
      onDone()
    } catch (err) {
      setError(err instanceof ApiError ? (MESSAGES[err.code] ?? err.message) : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="setup">
      <form className="setup__card" onSubmit={submit}>
        <h1 className="nav__logo">nStream</h1>
        <p className="muted">Sign in with your nCore account. Your password is stored in the macOS Keychain.</p>
        <label>nCore username<input required autoComplete="username" value={form.ncoreUser} onChange={(e) => setForm({ ...form, ncoreUser: e.target.value })} /></label>
        <label>nCore password<input required type="password" autoComplete="current-password" value={form.ncorePass} onChange={(e) => setForm({ ...form, ncorePass: e.target.value })} /></label>
        <label>
          TMDB API key
          <input required value={form.tmdbKey} onChange={(e) => setForm({ ...form, tmdbKey: e.target.value })} />
          <small className="muted">Free at themoviedb.org → Settings → API (v3 key or read access token).</small>
        </label>
        <label>
          Preferred language
          <select value={form.lang} onChange={(e) => setForm({ ...form, lang: e.target.value as 'hu' | 'en' })}>
            <option value="hu">Magyar</option>
            <option value="en">English</option>
          </select>
        </label>
        {error && <p className="error">{error}</p>}
        <button className="btn btn--primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
      </form>
    </main>
  )
}
```

`web/src/pages/Settings.tsx`:
```tsx
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { ApiError, api } from '../api.ts'
import type { Settings as S } from '../api.ts'

export function Settings() {
  const navigate = useNavigate()
  const [s, setS] = useState<S | null>(null)
  const [newKey, setNewKey] = useState('')
  const [note, setNote] = useState<string | null>(null)

  useEffect(() => {
    api.settings().then(setS).catch(() => {})
  }, [])

  const save = async (patch: Partial<S>) => {
    try {
      setS(await api.saveSettings(patch))
      setNote('Saved')
    } catch (err) {
      setNote(err instanceof ApiError && err.code === 'tmdb_key_invalid' ? 'TMDB rejected that key.' : 'Could not save.')
    }
  }

  if (!s) return <main className="page" />
  return (
    <main className="page settings">
      <h1>Settings</h1>
      <section>
        <h2>Account</h2>
        <p>nCore: <strong>{s.ncoreUser}</strong></p>
        <button className="btn" onClick={async () => { await api.logout(); navigate('/setup') }}>Log out</button>
      </section>
      <section>
        <h2>Playback</h2>
        <label>Preferred language
          <select value={s.lang} onChange={(e) => save({ lang: e.target.value as S['lang'] })}>
            <option value="hu">Magyar</option>
            <option value="en">English</option>
          </select>
        </label>
        <label>Default max quality
          <select value={s.maxResolution} onChange={(e) => save({ maxResolution: e.target.value as S['maxResolution'] })}>
            <option value="2160p">2160p (4K)</option>
            <option value="1080p">1080p</option>
            <option value="720p">720p</option>
            <option value="SD">SD</option>
          </select>
        </label>
        <label className="toggle">
          <input type="checkbox" checked={s.showAllReleases} onChange={(e) => save({ showAllReleases: e.target.checked })} />
          <span>Show extras / 3D releases</span>
        </label>
      </section>
      <section>
        <h2>Storage</h2>
        <label>Cache limit (GB)
          <input type="number" min={5} max={10000} defaultValue={s.cacheLimitGb} onBlur={(e) => save({ cacheLimitGb: Number(e.target.value) })} />
        </label>
        <button className="btn" onClick={async () => setNote(`Removed ${(await api.clearCache()).removed.length} cached torrents`)}>Clear cache</button>
      </section>
      <section>
        <h2>TMDB</h2>
        <p className="muted">Current key: {s.tmdbKey}</p>
        <label>Replace key<input value={newKey} onChange={(e) => setNewKey(e.target.value)} /></label>
        <button className="btn" disabled={!newKey} onClick={() => save({ tmdbKey: newKey })}>Save key</button>
      </section>
      {note && <p className="muted">{note}</p>}
    </main>
  )
}
```

- [ ] **Step 11: Base styles (Netflix-like dark theme)**

`web/src/styles.css`:
```css
:root {
  --bg: #141414;
  --bg-elev: #1f1f1f;
  --bg-hover: #2a2a2a;
  --text: #f5f5f1;
  --muted: #a3a3a3;
  --accent: #e50914;
  --accent-hover: #f6121d;
  --ok: #46d369;
  --warn: #e5a50a;
  --radius: 6px;
  --gutter: clamp(16px, 4vw, 56px);
  color-scheme: dark;
}
* { box-sizing: border-box; }
html, body { margin: 0; background: var(--bg); color: var(--text); font-family: Inter, system-ui, -apple-system, sans-serif; }
body { overflow-x: hidden; }
a { color: inherit; text-decoration: none; }
button { font: inherit; color: inherit; }
.muted { color: var(--muted); }
.error { color: #ff6b6b; }
.splash { min-height: 100vh; background: var(--bg); }
.page { padding: 96px var(--gutter) 48px; }

.nav { position: fixed; inset: 0 0 auto; z-index: 20; display: flex; align-items: center; gap: 32px; padding: 14px var(--gutter);
  background: linear-gradient(to bottom, rgba(0,0,0,.75), transparent); transition: background .3s; }
.nav--solid { background: var(--bg); }
.nav__logo { color: var(--accent); font-weight: 800; font-size: 26px; letter-spacing: -.5px; margin: 0; }
.nav__links { display: flex; gap: 20px; font-size: 14px; }
.nav__links a { color: #e5e5e5; }
.nav__links a.active { font-weight: 700; color: #fff; }
.nav__right { margin-left: auto; display: flex; align-items: center; gap: 18px; font-size: 14px; }
.nav__icon { font-size: 20px; }
.toggle { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; }

.btn { display: inline-flex; align-items: center; gap: 8px; border: 0; border-radius: var(--radius); padding: 9px 20px; cursor: pointer;
  background: rgba(109,109,110,.7); font-weight: 600; }
.btn:hover { background: rgba(109,109,110,.5); }
.btn:disabled { opacity: .5; cursor: default; }
.btn--primary { background: #fff; color: #000; }
.btn--primary:hover { background: rgba(255,255,255,.8); }
.btn--accent { background: var(--accent); color: #fff; }
.btn--accent:hover { background: var(--accent-hover); }

input, select { background: #333; color: var(--text); border: 1px solid #444; border-radius: 4px; padding: 10px 12px; font: inherit; width: 100%; }
label { display: grid; gap: 6px; font-size: 14px; }

.setup { min-height: 100vh; display: grid; place-items: center; padding: 24px;
  background: radial-gradient(ellipse at top, #3a0a0d, var(--bg) 60%); }
.setup__card { width: min(440px, 100%); display: grid; gap: 16px; background: rgba(0,0,0,.75); padding: 40px; border-radius: 8px; }

.settings section { max-width: 520px; display: grid; gap: 12px; margin-bottom: 32px; }
.settings h2 { font-size: 16px; color: var(--muted); margin: 0; }
```

- [ ] **Step 12: Build, typecheck, manual check**

Run: `npm run typecheck && npm run build`
Expected: no errors; `web/dist/index.html` exists.

Run: `node src/main.ts`, open http://localhost:8080 — you land on Setup. Enter real nCore credentials + TMDB key → redirected to `/` (placeholder). `/settings` shows masked key, changes persist after reload. Stop the server.

- [ ] **Step 13: Commit**

```bash
git add -A
git commit -m "feat(web): React shell, API client, setup + settings pages, static SPA serving"
```

---
### Task 13: Home (hero + rows) and Search pages

**Files:**
- Create: `web/src/components/Card.tsx`, `web/src/components/Row.tsx`, `web/src/components/Hero.tsx`, `web/src/pages/Home.tsx`, `web/src/pages/Search.tsx`, `web/src/useDebounced.ts`
- Modify: `web/src/App.tsx` (real Home/Search routes), `web/src/styles.css` (append)

**Interfaces:**
- Consumes: `api.home`, `api.search`, `api.recordSearch`, `CardMovie`, `Row` (Task 12), `useFilter` (Task 12), `tmdbImage` (Task 12)
- Produces: `<Card movie onOpen? />`, `<Row row />`, `<Hero movie />`, `useDebounced<T>(value: T, ms: number): T`, pages `Home`, `Search`

- [ ] **Step 1: Components**

`web/src/useDebounced.ts`:
```ts
import { useEffect, useState } from 'react'

export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return v
}
```

`web/src/components/Card.tsx`:
```tsx
import { Link } from 'react-router'
import type { CardMovie } from '../api.ts'
import { tmdbImage } from '../format.ts'

export function Card({ movie, onOpen }: { movie: CardMovie; onOpen?: () => void }) {
  const poster = tmdbImage(movie.posterPath, 'w342')
  const p = movie.progress
  const pct = p && p.duration > 0 && !p.watched ? Math.min(100, (p.position / p.duration) * 100) : 0
  const a = movie.availability
  return (
    <Link to={`/movie/${movie.id}`} className="card" onClick={onOpen} title={movie.title}>
      {poster ? <img src={poster} alt="" loading="lazy" /> : <div className="card__fallback">{movie.title}</div>}
      {p?.watched && <span className="card__watched" aria-label="Watched">✓</span>}
      {a && <span className={`card__avail ${a.available ? 'is-on' : 'is-off'}`}>{a.available ? 'Available' : 'Unavailable'}</span>}
      {pct > 0 && <span className="card__progress"><span style={{ width: `${pct}%` }} /></span>}
      <span className="card__meta">
        <strong>{movie.title}</strong>
        <span>{movie.year ?? ''} · ★ {movie.rating.toFixed(1)}</span>
      </span>
    </Link>
  )
}
```

`web/src/components/Row.tsx`:
```tsx
import { useRef } from 'react'
import type { Row as RowData } from '../api.ts'
import { useFilter } from '../filter.tsx'
import { Card } from './Card.tsx'

export function Row({ row }: { row: RowData }) {
  const { apply } = useFilter()
  const ref = useRef<HTMLDivElement>(null)
  const items = apply(row.items)
  if (items.length === 0) return null
  const scroll = (dir: 1 | -1) => ref.current?.scrollBy({ left: dir * ref.current.clientWidth * 0.9, behavior: 'smooth' })
  return (
    <section className="row">
      <h2 className="row__title">{row.title}</h2>
      <div className="row__wrap">
        <button className="row__arrow row__arrow--left" onClick={() => scroll(-1)} aria-label="Scroll left">‹</button>
        <div className="row__track" ref={ref}>
          {items.map((m) => <Card key={m.id} movie={m} />)}
        </div>
        <button className="row__arrow row__arrow--right" onClick={() => scroll(1)} aria-label="Scroll right">›</button>
      </div>
    </section>
  )
}
```

`web/src/components/Hero.tsx`:
```tsx
import { Link } from 'react-router'
import type { CardMovie } from '../api.ts'
import { tmdbImage } from '../format.ts'

export function Hero({ movie }: { movie: CardMovie }) {
  const bg = tmdbImage(movie.backdropPath, 'original')
  return (
    <section className="hero" style={bg ? { backgroundImage: `url(${bg})` } : undefined}>
      <div className="hero__shade" />
      <div className="hero__content">
        <h1>{movie.title}</h1>
        <p className="hero__overview">{movie.overview}</p>
        <div className="hero__actions">
          <Link to={`/movie/${movie.id}?play=1`} className="btn btn--primary">▶ Play</Link>
          <Link to={`/movie/${movie.id}`} className="btn">ⓘ More info</Link>
        </div>
      </div>
    </section>
  )
}
```

- [ ] **Step 2: Pages**

`web/src/pages/Home.tsx`:
```tsx
import { useEffect, useState } from 'react'
import { api } from '../api.ts'
import type { CardMovie, Row as RowData } from '../api.ts'
import { Hero } from '../components/Hero.tsx'
import { Row } from '../components/Row.tsx'

export function Home() {
  const [data, setData] = useState<{ hero: CardMovie | null; rows: RowData[] } | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    api.home().then(setData).catch((e) => setError(String(e.message ?? e)))
  }, [])

  if (error) return <main className="page"><p className="error">{error}</p></main>
  if (!data) return <main className="page"><div className="skeleton-row" /><div className="skeleton-row" /></main>
  return (
    <main className="home">
      {data.hero && <Hero movie={data.hero} />}
      <div className={data.hero ? 'home__rows' : 'home__rows home__rows--nohero'}>
        {data.rows.map((r) => <Row key={r.id} row={r} />)}
      </div>
    </main>
  )
}
```

`web/src/pages/Search.tsx`:
```tsx
import { useEffect, useState } from 'react'
import { useSearchParams } from 'react-router'
import { api } from '../api.ts'
import type { CardMovie } from '../api.ts'
import { Card } from '../components/Card.tsx'
import { useFilter } from '../filter.tsx'
import { useDebounced } from '../useDebounced.ts'

export function Search() {
  const [params, setParams] = useSearchParams()
  const [q, setQ] = useState(params.get('q') ?? '')
  const debounced = useDebounced(q, 300)
  const [results, setResults] = useState<CardMovie[]>([])
  const [recent, setRecent] = useState<string[]>([])
  const [loading, setLoading] = useState(false)
  const { apply } = useFilter()

  useEffect(() => {
    setParams(debounced ? { q: debounced } : {}, { replace: true })
    let cancelled = false
    setLoading(true)
    api.search(debounced)
      .then((r) => { if (!cancelled) { setResults(r.results); setRecent(r.recent) } })
      .catch(() => {})
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [debounced, setParams])

  const shown = apply(results)
  return (
    <main className="page search">
      <input className="search__input" autoFocus placeholder="Titles, original titles…" value={q} onChange={(e) => setQ(e.target.value)} />
      {!debounced && recent.length > 0 && (
        <div className="chips">
          <span className="muted">Recent:</span>
          {recent.map((r) => <button key={r} className="chip" onClick={() => setQ(r)}>{r}</button>)}
        </div>
      )}
      {debounced && !loading && shown.length === 0 && <p className="muted">No results for “{debounced}”.</p>}
      <div className="grid">
        {shown.map((m) => <Card key={m.id} movie={m} onOpen={() => void api.recordSearch(debounced)} />)}
      </div>
    </main>
  )
}
```

- [ ] **Step 3: Routes**

In `web/src/App.tsx` add imports and replace the two placeholders:
```tsx
import { Home } from './pages/Home.tsx'
import { Search } from './pages/Search.tsx'
// …
        <Route path="/" element={<Home />} />
        <Route path="/search" element={<Search />} />
```

- [ ] **Step 4: Styles (append to `web/src/styles.css`)**

```css
.hero { position: relative; height: min(80vh, 760px); background-size: cover; background-position: center top; display: flex; align-items: flex-end; }
.hero__shade { position: absolute; inset: 0; background: linear-gradient(77deg, rgba(0,0,0,.75) 0%, transparent 70%), linear-gradient(to top, var(--bg) 0%, transparent 35%); }
.hero__content { position: relative; padding: 0 var(--gutter) 18vh; max-width: 640px; }
.hero h1 { font-size: clamp(32px, 5vw, 64px); margin: 0 0 16px; font-weight: 800; letter-spacing: -1px; text-shadow: 0 2px 8px rgba(0,0,0,.5); }
.hero__overview { font-size: clamp(14px, 1.3vw, 18px); line-height: 1.45; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.hero__actions { display: flex; gap: 12px; margin-top: 20px; }
.home__rows { margin-top: -12vh; position: relative; z-index: 2; padding-bottom: 48px; }
.home__rows--nohero { margin-top: 0; padding-top: 88px; }

.row { margin: 0 0 3vw; }
.row__title { font-size: clamp(16px, 1.4vw, 22px); font-weight: 700; margin: 0 var(--gutter) 10px; }
.row__wrap { position: relative; }
.row__track { display: flex; gap: 8px; overflow-x: auto; scroll-snap-type: x mandatory; padding: 8px var(--gutter) 24px; scrollbar-width: none; }
.row__track::-webkit-scrollbar { display: none; }
.row__arrow { position: absolute; top: 8px; bottom: 24px; width: var(--gutter); z-index: 3; border: 0; background: rgba(20,20,20,.6); font-size: 40px; cursor: pointer; opacity: 0; transition: opacity .2s; }
.row__wrap:hover .row__arrow { opacity: 1; }
.row__arrow--left { left: 0; } .row__arrow--right { right: 0; }

.card { position: relative; flex: 0 0 clamp(120px, 14vw, 200px); aspect-ratio: 2 / 3; border-radius: var(--radius); overflow: hidden; background: var(--bg-elev);
  scroll-snap-align: start; transition: transform .25s, box-shadow .25s; }
.card:hover { transform: scale(1.06); z-index: 4; box-shadow: 0 10px 30px rgba(0,0,0,.6); }
.card img { width: 100%; height: 100%; object-fit: cover; display: block; }
.card__fallback { display: grid; place-items: center; height: 100%; padding: 12px; text-align: center; font-weight: 600; }
.card__meta { position: absolute; inset: auto 0 0; padding: 28px 10px 10px; display: grid; gap: 2px; font-size: 12px; background: linear-gradient(transparent, rgba(0,0,0,.9)); opacity: 0; transition: opacity .2s; }
.card:hover .card__meta { opacity: 1; }
.card__watched { position: absolute; top: 8px; right: 8px; width: 24px; height: 24px; border-radius: 50%; background: var(--ok); color: #000; display: grid; place-items: center; font-weight: 800; font-size: 13px; }
.card__avail { position: absolute; top: 8px; left: 8px; font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: .5px; padding: 3px 6px; border-radius: 3px; background: rgba(0,0,0,.75); }
.card__avail.is-on { color: var(--ok); } .card__avail.is-off { color: var(--muted); }
.card__progress { position: absolute; left: 8px; right: 8px; bottom: 8px; height: 4px; background: rgba(255,255,255,.3); border-radius: 2px; }
.card__progress span { display: block; height: 100%; background: var(--accent); border-radius: 2px; }

.search__input { font-size: 22px; padding: 14px 18px; max-width: 720px; }
.chips { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 16px 0; }
.chip { border: 1px solid #555; background: transparent; border-radius: 999px; padding: 4px 12px; cursor: pointer; }
.chip:hover { background: var(--bg-hover); }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 16px 8px; margin-top: 24px; }
.grid .card { flex: none; width: 100%; }

.skeleton-row { height: 260px; margin: 24px 0; border-radius: var(--radius); background: linear-gradient(90deg, #1c1c1c, #262626, #1c1c1c); background-size: 200% 100%; animation: shimmer 1.4s infinite; }
@keyframes shimmer { to { background-position: -200% 0; } }

@media (max-width: 640px) {
  .nav { gap: 16px; } .nav__links { gap: 12px; } .toggle span { display: none; }
  .hero { height: 60vh; } .hero__content { padding-bottom: 14vh; }
}
```

- [ ] **Step 5: Typecheck, build, manual check**

Run: `npm run typecheck && npm run build && node src/main.ts`
Open http://localhost:8080:
- Home shows a hero backdrop and rows (Trending, Popular, …, genre rows) with posters; hover scales cards and shows title/year/rating; arrows scroll rows.
- `/search`: typing "matrix" shows results after ~300 ms; clearing shows recent searches after you've opened a result.
- The "Only available" toggle hides everything until titles have been checked (Task 14) — expected.

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat(web): Netflix-style home with hero and rows, instant search with history"
```

---
### Task 14: Movie page with live nCore release picker

**Files:**
- Create: `web/src/components/ReleasePicker.tsx`, `web/src/pages/Movie.tsx`, `web/src/releaseLabel.ts`
- Modify: `web/src/App.tsx` (real Movie route), `web/src/styles.css` (append)
- Test: `tests/web/releaseLabel.test.ts`

**Interfaces:**
- Consumes: `api.movie`, `api.refreshReleases`, `api.setWatched`, `MoviePage`, `ReleasesPayload`, `ReleaseGroup`, `Release` (Task 12), `formatBytes`, `formatRuntime`, `formatClock`, `tmdbImage` (Task 12)
- Produces:
  - `releaseChips(r: Release): string[]` — ordered display chips: source, video codec, HDR flags, audio, flags, foreign language
  - `seederTone(n: number): 'none' | 'low' | 'ok' | 'high'` — 0 / 1–4 / 5–49 / ≥50
  - `<ReleasePicker groups selectedId onSelect checking />`
  - `Movie` page; navigates to `/watch/:tmdbId?torrent=<id>[&t=<sec>]`. `?play=1` on the movie URL auto-starts the default release once the fresh nCore lookup returns.

- [ ] **Step 1: Write failing tests**

`tests/web/releaseLabel.test.ts`:
```ts
import { it, expect } from 'vitest'
import { releaseChips, seederTone } from '../../web/src/releaseLabel.ts'
import { toRelease } from '../../src/ncore/releaseParser.ts'

it('builds display chips in a stable order', () => {
  const r = toRelease({
    torrent_id: '1', category: 'hd', release_name: 'Dune.Part.Two.2024.REPACK.German.DL.2160p.UHD.BluRay.REMUX.DV.HDR.TrueHD.7.1.Atmos.HEVC-X',
    details_url: '', download_url: '', freeleech: false, imdb_id: 'tt1', imdb_rating: null, size: '1', type: 'movie', leechers: '0', seeders: '1',
  })
  expect(releaseChips(r)).toEqual(['REMUX', 'HEVC', 'DV', 'HDR', 'TrueHD', 'Atmos', '7.1', 'REPACK', 'German'])
})

it('maps seeders to tones', () => {
  expect([0, 1, 4, 5, 49, 50].map(seederTone)).toEqual(['none', 'low', 'low', 'ok', 'ok', 'high'])
})
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run tests/web/releaseLabel.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement label helpers**

`web/src/releaseLabel.ts`:
```ts
import type { Release } from './api.ts'

export function releaseChips(r: Release): string[] {
  const p = r.parsed
  return [p.source, p.videoCodec, ...p.hdr, ...p.audio, ...p.flags, p.foreignLanguage].filter((x): x is string => Boolean(x))
}

export function seederTone(n: number): 'none' | 'low' | 'ok' | 'high' {
  if (n <= 0) return 'none'
  if (n < 5) return 'low'
  if (n < 50) return 'ok'
  return 'high'
}
```

Run: `npx vitest run tests/web/releaseLabel.test.ts` → PASS.

- [ ] **Step 4: Release picker**

`web/src/components/ReleasePicker.tsx`:
```tsx
import { useEffect, useState } from 'react'
import type { ReleaseGroup } from '../api.ts'
import { formatBytes } from '../format.ts'
import { releaseChips, seederTone } from '../releaseLabel.ts'

interface Props {
  groups: ReleaseGroup[]
  selectedId: string | null
  onSelect: (torrentId: string) => void
  checking: boolean
}

export function ReleasePicker({ groups, selectedId, onSelect, checking }: Props) {
  const selectedGroup = groups.find((g) => g.releases.some((r) => r.torrentId === selectedId))?.resolution
  const [tab, setTab] = useState(selectedGroup ?? groups[0]?.resolution)
  useEffect(() => {
    if (selectedGroup) setTab(selectedGroup)
    else if (!groups.some((g) => g.resolution === tab)) setTab(groups[0]?.resolution)
  }, [selectedGroup, groups, tab])

  if (groups.length === 0) {
    return <div className="picker picker--empty">{checking ? 'Checking nCore…' : 'No streamable releases on nCore right now.'}</div>
  }
  const current = groups.find((g) => g.resolution === tab) ?? groups[0]
  return (
    <div className="picker">
      <div className="picker__tabs" role="tablist">
        {groups.map((g) => (
          <button key={g.resolution} role="tab" aria-selected={g.resolution === current.resolution}
            className={`picker__tab ${g.resolution === current.resolution ? 'is-active' : ''}`} onClick={() => setTab(g.resolution)}>
            {g.resolution} <span className="muted">{g.releases.length}</span>
          </button>
        ))}
        {checking && <span className="picker__checking">Refreshing…</span>}
      </div>
      <ul className="picker__list">
        {current.releases.map((r) => {
          const tone = seederTone(r.seeders)
          return (
            <li key={r.torrentId}>
              <button className={`release ${r.torrentId === selectedId ? 'is-selected' : ''}`} disabled={r.seeders === 0} onClick={() => onSelect(r.torrentId)}>
                <span className={`release__lang lang-${r.lang}`}>{r.lang.toUpperCase()}</span>
                <span className="release__body">
                  <span className="release__name">{r.name}</span>
                  <span className="release__chips">
                    {releaseChips(r).map((c) => <span key={c} className="tag">{c}</span>)}
                    {r.freeleech && <span className="tag tag--free">Freeleech</span>}
                  </span>
                </span>
                <span className="release__size">{formatBytes(r.sizeBytes)}</span>
                <span className={`release__seed tone-${tone}`} title={`${r.seeders} seeders / ${r.leechers} leechers`}>▲ {r.seeders}</span>
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
```

- [ ] **Step 5: Movie page**

`web/src/pages/Movie.tsx`:
```tsx
import { useEffect, useRef, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import { api } from '../api.ts'
import type { MoviePage, ReleasesPayload } from '../api.ts'
import { ReleasePicker } from '../components/ReleasePicker.tsx'
import { formatClock, formatRuntime, tmdbImage } from '../format.ts'

const hasRelease = (r: ReleasesPayload, id: string | null) => !!id && r.groups.some((g) => g.releases.some((x) => x.torrentId === id))

export function Movie() {
  const tmdbId = Number(useParams().id)
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const [page, setPage] = useState<MoviePage | null>(null)
  const [releases, setReleases] = useState<ReleasesPayload | null>(null)
  const [checking, setChecking] = useState(true)
  const [selected, setSelected] = useState<string | null>(null)
  const userPicked = useRef(false)

  useEffect(() => {
    let cancelled = false
    userPicked.current = false
    setPage(null)
    setReleases(null)
    setChecking(true)
    api.movie(tmdbId).then((p) => {
      if (cancelled) return
      setPage(p)
      setReleases((cur) => cur ?? p.releases)
      setSelected((cur) => cur ?? p.releases.defaultTorrentId)
    }).catch(() => {})
    api.refreshReleases(tmdbId).then((r) => {
      if (cancelled) return
      setReleases(r)
      setSelected((cur) => (userPicked.current && hasRelease(r, cur) ? cur : r.defaultTorrentId))
    }).catch(() => {}).finally(() => { if (!cancelled) setChecking(false) })
    return () => { cancelled = true }
  }, [tmdbId])

  const play = (fromStart = false) => {
    if (selected) navigate(`/watch/${tmdbId}?torrent=${selected}${fromStart ? '&t=0' : ''}`)
  }

  useEffect(() => {
    if (params.get('play') === '1' && !checking && selected) navigate(`/watch/${tmdbId}?torrent=${selected}`, { replace: true })
  }, [params, checking, selected, tmdbId, navigate])

  if (!page) return <main className="page"><div className="skeleton-row" /></main>
  const m = page.movie
  const prog = page.progress
  const canResume = prog && !prog.watched && prog.position > 60
  const available = releases?.groups.some((g) => g.releases.some((r) => r.seeders > 0)) ?? false
  const backdrop = tmdbImage(m.backdropPath, 'original')

  const toggleWatched = async () => {
    const p = await api.setWatched(tmdbId, !(prog?.watched ?? false))
    setPage({ ...page, progress: p })
  }

  return (
    <main className="movie">
      <section className="movie__hero" style={backdrop ? { backgroundImage: `url(${backdrop})` } : undefined}>
        <div className="hero__shade" />
        <div className="movie__head">
          <h1>{m.title}</h1>
          {m.originalTitle !== m.title && <p className="muted">{m.originalTitle}</p>}
          <p className="movie__facts">
            <span className="match">★ {m.rating.toFixed(1)}</span>
            <span>{m.year}</span>
            <span>{formatRuntime(m.runtime)}</span>
            {!checking && <span className={available ? 'badge badge--ok' : 'badge'}>{available ? 'Available' : 'Not available'}</span>}
            {prog?.watched && <span className="badge badge--ok">✓ Watched</span>}
          </p>
          <div className="hero__actions">
            <button className="btn btn--primary" disabled={!selected} onClick={() => play(false)}>
              ▶ {canResume ? `Resume ${formatClock(prog!.position)}` : 'Play'}
            </button>
            {canResume && <button className="btn" disabled={!selected} onClick={() => play(true)}>↺ From start</button>}
            <button className="btn" onClick={toggleWatched}>{prog?.watched ? 'Mark unwatched' : 'Mark watched'}</button>
            {m.trailerKey && <a className="btn" href={`https://www.youtube.com/watch?v=${m.trailerKey}`} target="_blank" rel="noreferrer">Trailer</a>}
          </div>
        </div>
      </section>

      <div className="movie__body">
        <div className="movie__info">
          <p className="movie__overview">{m.overview}</p>
          <p className="muted">{m.genres.map((g) => g.name).join(' · ')}</p>
          {m.cast.length > 0 && <p className="muted">Cast: {m.cast.slice(0, 8).map((c) => c.name).join(', ')}</p>}
        </div>
        <div className="movie__releases">
          <h2>Versions on nCore</h2>
          {releases?.error === 'refresh_failed' && <p className="warn">Couldn’t reach nCore — showing cached results.</p>}
          {releases && (
            <ReleasePicker groups={releases.groups} selectedId={selected} checking={checking}
              onSelect={(id) => { userPicked.current = true; setSelected(id) }} />
          )}
        </div>
      </div>
    </main>
  )
}
```

- [ ] **Step 6: Route + styles**

In `web/src/App.tsx`: `import { Movie } from './pages/Movie.tsx'` and `<Route path="/movie/:id" element={<Movie />} />`.

Append to `web/src/styles.css`:
```css
.movie__hero { position: relative; min-height: 70vh; background-size: cover; background-position: center top; display: flex; align-items: flex-end; }
.movie__head { position: relative; padding: 0 var(--gutter) 48px; max-width: 760px; }
.movie__head h1 { font-size: clamp(30px, 4.5vw, 56px); margin: 0 0 4px; font-weight: 800; }
.movie__facts { display: flex; flex-wrap: wrap; gap: 14px; align-items: center; margin: 14px 0 20px; }
.match { color: var(--ok); font-weight: 700; }
.badge { border: 1px solid #666; border-radius: 3px; padding: 1px 8px; font-size: 12px; color: var(--muted); }
.badge--ok { border-color: var(--ok); color: var(--ok); }
.warn { color: var(--warn); }
.movie__body { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr); gap: 40px; padding: 8px var(--gutter) 64px; }
.movie__overview { font-size: 17px; line-height: 1.55; margin-top: 0; }
.movie__releases h2 { font-size: 18px; margin: 0 0 12px; }
@media (max-width: 900px) { .movie__body { grid-template-columns: 1fr; } }

.picker--empty { padding: 24px; background: var(--bg-elev); border-radius: var(--radius); color: var(--muted); }
.picker__tabs { display: flex; gap: 6px; align-items: center; margin-bottom: 10px; flex-wrap: wrap; }
.picker__tab { background: var(--bg-elev); border: 0; border-radius: 999px; padding: 6px 14px; cursor: pointer; font-weight: 600; }
.picker__tab.is-active { background: #fff; color: #000; }
.picker__tab.is-active .muted { color: #555; }
.picker__checking { margin-left: auto; font-size: 12px; color: var(--muted); animation: pulse 1.2s infinite; }
@keyframes pulse { 50% { opacity: .4; } }
.picker__list { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
.release { width: 100%; display: grid; grid-template-columns: auto minmax(0, 1fr) auto auto; gap: 14px; align-items: center; text-align: left;
  background: var(--bg-elev); border: 2px solid transparent; border-radius: var(--radius); padding: 10px 14px; cursor: pointer; }
.release:hover { background: var(--bg-hover); }
.release.is-selected { border-color: #fff; }
.release:disabled { opacity: .45; cursor: not-allowed; }
.release__lang { font-weight: 800; font-size: 12px; padding: 3px 6px; border-radius: 3px; background: #333; }
.release__lang.lang-hu { background: #2b5d34; } .release__lang.lang-en { background: #23415f; }
.release__body { display: grid; gap: 6px; min-width: 0; }
.release__name { font-size: 12px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.release__chips { display: flex; flex-wrap: wrap; gap: 4px; }
.tag { font-size: 11px; padding: 1px 6px; border-radius: 3px; background: #333; }
.tag--free { background: #3d3510; color: #ffd866; }
.release__size { font-variant-numeric: tabular-nums; color: var(--muted); font-size: 13px; }
.release__seed { font-variant-numeric: tabular-nums; font-weight: 700; font-size: 13px; min-width: 52px; text-align: right; }
.tone-none { color: #777; } .tone-low { color: var(--warn); } .tone-ok { color: #9ad18b; } .tone-high { color: var(--ok); }
```

- [ ] **Step 7: Typecheck, build, manual check**

Run: `npm run typecheck && npm run build && node src/main.ts`
Open a movie from Home (e.g. The Matrix):
- Details render immediately; "Refreshing…" appears and within a few seconds the picker shows resolution tabs with HU releases first, disc images absent, seeders coloured.
- The Available badge appears; back on Home the card now shows "Available".
- Mark watched toggles the badge and the card tick.
- With nCore unreachable (e.g. turn off network) cached releases remain with the "Couldn’t reach nCore" note.

- [ ] **Step 8: Commit**

```bash
git add -A
git commit -m "feat(web): movie page with live nCore release picker, availability and watched toggle"
```

---
### Task 15: Player — hls.js playback, custom controls, quality/audio/subtitle menus, buffering stats, progress

**Files:**
- Create: `web/src/player/subtitles.ts`, `web/src/player/labels.ts`, `web/src/player/Controls.tsx`, `web/src/pages/Player.tsx`
- Modify: `web/src/App.tsx` (real Player route), `web/src/styles.css` (append)
- Test: `tests/web/subtitles.test.ts`, `tests/web/labels.test.ts`

**Interfaces:**
- Consumes: `api.startSession`, `api.sessionStatus`, `api.reportProgress`, `api.endSession`, `api.movie`, `SessionInfo`, `PlaybackStatus`, `ReleaseGroup`, `AudioTrack`, `SubtitleTrack` (Task 12); `parseVtt`, `Cue` (Task 8, `src/shared/vtt.ts`); `formatClock`, `formatSpeed` (Task 12); `releaseChips` (Task 14)
- Produces:
```ts
// player/subtitles.ts
export const cueKey: (c: Cue) => string
export function newCues(seen: Set<string>, cues: Cue[]): Cue[]          // returns unseen cues and marks them seen
export class SubtitleFeeder { constructor(video: HTMLVideoElement, url: string, opts: { label: string; lang: string; poll: boolean }); start(): void; stop(): void }
// player/labels.ts
export function langName(code: string | null): string
export function audioLabel(t: AudioTrack): string
export function subtitleLabel(t: SubtitleTrack): string
```
- Player route: `/watch/:tmdbId?torrent=<id>[&t=<seconds>]`. Changing `torrent`/`t` in the URL (quality switch) restarts the session at that position.

**Behaviour:**
- Start: `api.startSession({ tmdbId, torrentId, startAt })` (startAt omitted → server resumes). hls.js `startPosition = session.startAt`; long fragment timeouts because the first segment of a seek may wait for torrent data.
- Audio switch / image-subtitle switch / turning a burned subtitle off: new session on the same torrent at `video.currentTime`.
- Text subtitle switch: no restart — a `SubtitleFeeder` polls `/stream/<sid>/subs/<id>.vtt` every 5 s (embedded tracks grow while encoding; external tracks are fetched once) and adds cues to a `TextTrack`.
- Quality switch: `navigate('/watch/<tmdbId>?torrent=<newId>&t=<now>', { replace: true })`.
- Progress: `reportProgress` every 10 s while playing, on pause, and on leaving; leaving also calls `endSession`.
- Status: polled every 2 s (also keeps the server idle timer alive). Buffering overlay shows peers, speed, file progress; after 30 s of buffering with 0 peers it offers "Choose another version".
- Keyboard: Space play/pause, ←/→ ±10 s, F fullscreen, M mute, Esc back (when not fullscreen).

- [ ] **Step 1: Write failing tests**

`tests/web/subtitles.test.ts`:
```ts
import { it, expect } from 'vitest'
import { cueKey, newCues } from '../../web/src/player/subtitles.ts'

it('newCues returns only unseen cues and remembers them', () => {
  const seen = new Set<string>()
  const a = { start: 1, end: 2, text: 'a' }
  const b = { start: 3, end: 4, text: 'b' }
  expect(newCues(seen, [a])).toEqual([a])
  expect(newCues(seen, [a, b])).toEqual([b])
  expect(seen.has(cueKey(b))).toBe(true)
  expect(newCues(seen, [a, b])).toEqual([])
})
```

`tests/web/labels.test.ts`:
```ts
import { it, expect } from 'vitest'
import { audioLabel, langName, subtitleLabel } from '../../web/src/player/labels.ts'

it('labels tracks readably', () => {
  expect(langName('hun')).toBe('Magyar')
  expect(langName('eng')).toBe('English')
  expect(langName('ger')).toBe('GER')
  expect(langName(null)).toBe('Unknown')
  expect(audioLabel({ index: 0, lang: 'hun', codec: 'eac3', channels: 6, title: 'Magyar DD+ 5.1', isDefault: true })).toBe('Magyar — Magyar DD+ 5.1')
  expect(audioLabel({ index: 1, lang: 'eng', codec: 'truehd', channels: 8, title: null, isDefault: false })).toBe('English (TRUEHD 7.1)')
  expect(subtitleLabel({ id: 'emb-1', index: 1, lang: 'eng', codec: 'hdmv_pgs_subtitle', title: null, forced: true, kind: 'image', external: false })).toBe('English (forced) · image')
  expect(subtitleLabel({ id: 'ext-4', index: 4, lang: 'hun', codec: 'subrip', title: 'movie.hun.srt', forced: false, kind: 'text', external: true })).toBe('Magyar — movie.hun.srt')
})
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run tests/web`
Expected: FAIL — modules not found.

- [ ] **Step 3: Implement helpers**

`web/src/player/labels.ts`:
```ts
import type { AudioTrack, SubtitleTrack } from '../api.ts'

const NAMES: Record<string, string> = { hun: 'Magyar', hu: 'Magyar', eng: 'English', en: 'English' }

export function langName(code: string | null): string {
  if (!code) return 'Unknown'
  return NAMES[code.toLowerCase()] ?? code.toUpperCase()
}

const channelLayout = (n: number): string => (n >= 8 ? '7.1' : n >= 6 ? '5.1' : n === 1 ? 'mono' : 'stereo')

export function audioLabel(t: AudioTrack): string {
  const base = langName(t.lang)
  return t.title ? `${base} — ${t.title}` : `${base} (${t.codec.toUpperCase()} ${channelLayout(t.channels)})`
}

export function subtitleLabel(t: SubtitleTrack): string {
  let s = langName(t.lang)
  if (t.title && !/^forced$/i.test(t.title)) s += ` — ${t.title}`
  if (t.forced) s += ' (forced)'
  if (t.kind === 'image') s += ' · image'
  return s
}
```

`web/src/player/subtitles.ts`:
```ts
import { parseVtt } from '../../../src/shared/vtt.ts'
import type { Cue } from '../../../src/shared/vtt.ts'

export const cueKey = (c: Cue): string => `${c.start}|${c.end}|${c.text}`

export function newCues(seen: Set<string>, cues: Cue[]): Cue[] {
  const out: Cue[] = []
  for (const c of cues) {
    const k = cueKey(c)
    if (seen.has(k)) continue
    seen.add(k)
    out.push(c)
  }
  return out
}

export class SubtitleFeeder {
  private readonly video: HTMLVideoElement
  private readonly url: string
  private readonly opts: { label: string; lang: string; poll: boolean }
  private readonly seen = new Set<string>()
  private track: TextTrack | null = null
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(video: HTMLVideoElement, url: string, opts: { label: string; lang: string; poll: boolean }) {
    this.video = video
    this.url = url
    this.opts = opts
  }

  start(): void {
    this.track = this.video.addTextTrack('subtitles', this.opts.label, this.opts.lang)
    this.track.mode = 'showing'
    void this.fetchCues()
    if (this.opts.poll) this.timer = setInterval(() => void this.fetchCues(), 5000)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    if (this.track) {
      for (const cue of Array.from(this.track.cues ?? [])) this.track.removeCue(cue)
      this.track.mode = 'disabled'
    }
    this.track = null
  }

  private async fetchCues(): Promise<void> {
    try {
      const text = await (await fetch(this.url)).text()
      const track = this.track
      if (!track) return
      for (const c of newCues(this.seen, parseVtt(text))) track.addCue(new VTTCue(c.start, c.end, c.text))
    } catch {
      /* transient — next poll retries */
    }
  }
}
```

Run: `npx vitest run tests/web` → PASS.

- [ ] **Step 4: Controls component (presentational)**

`web/src/player/Controls.tsx`:
```tsx
import { useEffect, useState } from 'react'
import type { RefObject } from 'react'
import type { AudioTrack, ReleaseGroup, SubtitleTrack } from '../api.ts'
import { formatClock } from '../format.ts'
import { releaseChips } from '../releaseLabel.ts'
import { audioLabel, subtitleLabel } from './labels.ts'

interface Props {
  videoRef: RefObject<HTMLVideoElement | null>
  duration: number
  title: string
  visible: boolean
  releases: ReleaseGroup[]
  torrentId: string
  audio: AudioTrack[]
  audioIndex: number | null
  subtitles: SubtitleTrack[]
  subtitleId: string | null
  onBack: () => void
  onFullscreen: () => void
  onQuality: (torrentId: string) => void
  onAudio: (index: number) => void
  onSubtitle: (id: string | null) => void
}

export function Controls(p: Props) {
  const [time, setTime] = useState(0)
  const [buffered, setBuffered] = useState(0)
  const [paused, setPaused] = useState(true)
  const [muted, setMuted] = useState(false)
  const [volume, setVolume] = useState(1)
  const [panel, setPanel] = useState<null | 'tracks' | 'quality'>(null)

  useEffect(() => {
    const v = p.videoRef.current
    if (!v) return
    const sync = () => {
      setTime(v.currentTime)
      setPaused(v.paused)
      setMuted(v.muted)
      setVolume(v.volume)
      for (let i = 0; i < v.buffered.length; i++) {
        if (v.buffered.start(i) <= v.currentTime + 0.5 && v.buffered.end(i) >= v.currentTime) setBuffered(v.buffered.end(i))
      }
    }
    const events = ['timeupdate', 'play', 'pause', 'volumechange', 'progress', 'seeking'] as const
    events.forEach((e) => v.addEventListener(e, sync))
    return () => events.forEach((e) => v.removeEventListener(e, sync))
  }, [p.videoRef])

  const v = () => p.videoRef.current!
  const seek = (t: number) => { v().currentTime = Math.max(0, Math.min(p.duration - 1, t)) }
  const pct = (x: number) => `${p.duration ? (x / p.duration) * 100 : 0}%`

  return (
    <div className={`controls ${p.visible || paused || panel ? 'is-visible' : ''}`} onClick={(e) => e.stopPropagation()}>
      <div className="controls__top">
        <button className="icon-btn" onClick={p.onBack} aria-label="Back">←</button>
        <span className="controls__title">{p.title}</span>
      </div>

      <div className="controls__bottom">
        <div className="scrub">
          <div className="scrub__buffer" style={{ width: pct(buffered) }} />
          <div className="scrub__played" style={{ width: pct(time) }} />
          <input type="range" min={0} max={p.duration} step={1} value={time} aria-label="Seek" onChange={(e) => seek(Number(e.target.value))} />
        </div>
        <div className="controls__row">
          <button className="icon-btn" onClick={() => (paused ? v().play() : v().pause())} aria-label={paused ? 'Play' : 'Pause'}>{paused ? '▶' : '❚❚'}</button>
          <button className="icon-btn" onClick={() => seek(time - 10)} aria-label="Back 10 seconds">↺10</button>
          <button className="icon-btn" onClick={() => seek(time + 10)} aria-label="Forward 10 seconds">10↻</button>
          <button className="icon-btn" onClick={() => { v().muted = !muted }} aria-label="Mute">{muted || volume === 0 ? '🔇' : '🔊'}</button>
          <input className="volume" type="range" min={0} max={1} step={0.05} value={muted ? 0 : volume} aria-label="Volume"
            onChange={(e) => { v().volume = Number(e.target.value); v().muted = false }} />
          <span className="controls__time">{formatClock(time)} / {formatClock(p.duration)}</span>
          <span className="controls__spacer" />
          <button className="icon-btn" onClick={() => setPanel(panel === 'quality' ? null : 'quality')}>Quality</button>
          <button className="icon-btn" onClick={() => setPanel(panel === 'tracks' ? null : 'tracks')}>Audio &amp; Subtitles</button>
          <button className="icon-btn" onClick={p.onFullscreen} aria-label="Fullscreen">⛶</button>
        </div>
      </div>

      {panel === 'tracks' && (
        <div className="panel panel--tracks">
          <div>
            <h3>Audio</h3>
            {p.audio.map((t) => (
              <button key={t.index} className={`panel__item ${t.index === p.audioIndex ? 'is-active' : ''}`} onClick={() => { setPanel(null); p.onAudio(t.index) }}>{audioLabel(t)}</button>
            ))}
          </div>
          <div>
            <h3>Subtitles</h3>
            <button className={`panel__item ${p.subtitleId === null ? 'is-active' : ''}`} onClick={() => { setPanel(null); p.onSubtitle(null) }}>Off</button>
            {p.subtitles.map((t) => (
              <button key={t.id} className={`panel__item ${t.id === p.subtitleId ? 'is-active' : ''}`} onClick={() => { setPanel(null); p.onSubtitle(t.id) }}>{subtitleLabel(t)}</button>
            ))}
          </div>
        </div>
      )}

      {panel === 'quality' && (
        <div className="panel panel--quality">
          {p.releases.map((g) => (
            <div key={g.resolution}>
              <h3>{g.resolution}</h3>
              {g.releases.filter((r) => r.seeders > 0).map((r) => (
                <button key={r.torrentId} className={`panel__item ${r.torrentId === p.torrentId ? 'is-active' : ''}`} onClick={() => { setPanel(null); p.onQuality(r.torrentId) }}>
                  <strong>{r.lang.toUpperCase()}</strong> {releaseChips(r).slice(0, 4).join(' · ')} <span className="muted">▲{r.seeders}</span>
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
```

- [ ] **Step 5: Player page (logic)**

`web/src/pages/Player.tsx`:
```tsx
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import Hls from 'hls.js'
import { ApiError, api } from '../api.ts'
import type { PlaybackStatus, ReleaseGroup, SessionInfo } from '../api.ts'
import { formatSpeed } from '../format.ts'
import { Controls } from '../player/Controls.tsx'
import { SubtitleFeeder } from '../player/subtitles.ts'

const HLS_CONFIG = {
  maxBufferLength: 60,
  backBufferLength: 30,
  fragLoadPolicy: {
    default: {
      maxTimeToFirstByteMs: 120_000,
      maxLoadTimeMs: 180_000,
      timeoutRetry: { maxNumRetry: 3, retryDelayMs: 0, maxRetryDelayMs: 0 },
      errorRetry: { maxNumRetry: 5, retryDelayMs: 1000, maxRetryDelayMs: 8000 },
    },
  },
}

type StartOpts = { torrentId: string; audioIndex?: number | null; subtitleId?: string | null; startAt?: number }

export function Player() {
  const tmdbId = Number(useParams().id)
  const [params] = useSearchParams()
  const torrentParam = params.get('torrent') ?? ''
  const tParam = params.get('t')
  const navigate = useNavigate()

  const shellRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const hlsRef = useRef<Hls | null>(null)
  const sessionRef = useRef<SessionInfo | null>(null)
  const feederRef = useRef<SubtitleFeeder | null>(null)

  const [session, setSession] = useState<SessionInfo | null>(null)
  const [status, setStatus] = useState<PlaybackStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [buffering, setBuffering] = useState(true)
  const [bufferingSince, setBufferingSince] = useState<number | null>(Date.now())
  const [subtitleId, setSubtitleId] = useState<string | null>(null)
  const [releases, setReleases] = useState<ReleaseGroup[]>([])
  const [title, setTitle] = useState('')
  const [controlsVisible, setControlsVisible] = useState(true)
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const report = useCallback(() => {
    const v = videoRef.current
    const s = sessionRef.current
    if (v && s && v.currentTime > 0) void api.reportProgress(s.sessionId, v.currentTime, s.duration).catch(() => {})
  }, [])

  const attach = useCallback((s: SessionInfo) => {
    const video = videoRef.current!
    hlsRef.current?.destroy()
    hlsRef.current = null
    if (Hls.isSupported()) {
      const hls = new Hls({ ...HLS_CONFIG, startPosition: s.startAt })
      hls.on(Hls.Events.MANIFEST_PARSED, () => void video.play().catch(() => {}))
      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (!data.fatal) return
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError()
        else if (data.response?.code === 404) setError('The playback session ended. Press Resume to continue.')
        else setError('Playback failed — the torrent may have no peers. Try another version.')
      })
      hls.loadSource(s.playlistUrl)
      hls.attachMedia(video)
      hlsRef.current = hls
    } else {
      video.src = s.playlistUrl
      video.addEventListener('loadedmetadata', () => { video.currentTime = s.startAt; void video.play().catch(() => {}) }, { once: true })
    }
  }, [])

  const start = useCallback(async (opts: StartOpts) => {
    setError(null)
    setBuffering(true)
    setBufferingSince(Date.now())
    try {
      const s = await api.startSession({ tmdbId, ...opts })
      sessionRef.current = s
      setSession(s)
      setSubtitleId((cur) => s.burnedSubtitleId ?? (cur && s.subtitles.some((t) => t.id === cur && t.kind === 'text') ? cur : null))
      attach(s)
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e))
    }
  }, [tmdbId, attach])

  // (Re)start whenever the release or explicit start time in the URL changes.
  useEffect(() => {
    report()
    void start({ torrentId: torrentParam, startAt: tParam !== null ? Number(tParam) : undefined })
  }, [torrentParam, tParam, start, report])

  useEffect(() => {
    api.movie(tmdbId).then((p) => { setReleases(p.releases.groups); setTitle(p.movie.title) }).catch(() => {})
  }, [tmdbId])

  // Leave: save progress, stop the server session.
  useEffect(() => () => {
    report()
    hlsRef.current?.destroy()
    feederRef.current?.stop()
    if (sessionRef.current) api.endSession(sessionRef.current.sessionId)
  }, [report])

  // Progress every 10 s + on pause; buffering state from media events.
  useEffect(() => {
    const v = videoRef.current!
    const onWaiting = () => { setBuffering(true); setBufferingSince(Date.now()) }
    const onPlaying = () => { setBuffering(false); setBufferingSince(null) }
    v.addEventListener('waiting', onWaiting)
    v.addEventListener('playing', onPlaying)
    v.addEventListener('pause', report)
    const t = setInterval(() => { if (!v.paused) report() }, 10_000)
    return () => {
      v.removeEventListener('waiting', onWaiting)
      v.removeEventListener('playing', onPlaying)
      v.removeEventListener('pause', report)
      clearInterval(t)
    }
  }, [report])

  // Status polling (also keeps the server session alive while the page is open).
  useEffect(() => {
    if (!session) return
    const poll = () => api.sessionStatus(session.sessionId).then(setStatus).catch(() => {})
    poll()
    const t = setInterval(poll, 2000)
    return () => clearInterval(t)
  }, [session])

  // Client-side text subtitles.
  useEffect(() => {
    feederRef.current?.stop()
    feederRef.current = null
    const track = session?.subtitles.find((t) => t.id === subtitleId)
    if (!session || !track || track.kind !== 'text') return
    const feeder = new SubtitleFeeder(videoRef.current!, `/stream/${session.sessionId}/subs/${track.id}.vtt`, {
      label: track.title ?? track.lang ?? 'Subtitles', lang: track.lang ?? '', poll: !track.external,
    })
    feeder.start()
    feederRef.current = feeder
    return () => feeder.stop()
  }, [session, subtitleId])

  const now = () => videoRef.current?.currentTime ?? 0

  const onAudio = (audioIndex: number) => {
    if (!session || audioIndex === session.audioIndex) return
    void start({ torrentId: session.torrentId, audioIndex, subtitleId: session.burnedSubtitleId, startAt: now() })
  }

  const onSubtitle = (id: string | null) => {
    if (!session) return
    const track = session.subtitles.find((t) => t.id === id)
    const needsBurn = track?.kind === 'image'
    if (needsBurn || session.burnedSubtitleId) {
      // switching to/from a burned-in track needs a new encode
      void start({ torrentId: session.torrentId, audioIndex: session.audioIndex, subtitleId: needsBurn ? id : null, startAt: now() })
    }
    setSubtitleId(id)
  }

  const onQuality = (torrentId: string) => {
    if (!session || torrentId === session.torrentId) return
    navigate(`/watch/${tmdbId}?torrent=${torrentId}&t=${Math.floor(now())}`, { replace: true })
  }

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen()
    else void shellRef.current?.requestFullscreen()
  }

  const back = () => navigate(`/movie/${tmdbId}`)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const v = videoRef.current
      if (!v || (e.target as HTMLElement).tagName === 'INPUT') return
      if (e.key === ' ') { e.preventDefault(); if (v.paused) void v.play(); else v.pause() }
      else if (e.key === 'ArrowLeft') v.currentTime = Math.max(0, v.currentTime - 10)
      else if (e.key === 'ArrowRight') v.currentTime = v.currentTime + 10
      else if (e.key === 'f') toggleFullscreen()
      else if (e.key === 'm') v.muted = !v.muted
      else if (e.key === 'Escape' && !document.fullscreenElement) back()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const poke = () => {
    setControlsVisible(true)
    if (hideTimer.current) clearTimeout(hideTimer.current)
    hideTimer.current = setTimeout(() => setControlsVisible(false), 3000)
  }

  const stalledNoPeers = buffering && bufferingSince !== null && Date.now() - bufferingSince > 30_000 && (status?.peers ?? 0) === 0

  return (
    <div className={`player ${controlsVisible ? '' : 'player--idle'}`} ref={shellRef} onMouseMove={poke}
      onClick={() => { const v = videoRef.current; if (v) { if (v.paused) void v.play(); else v.pause() } }}>
      <video ref={videoRef} className="player__video" playsInline />

      {buffering && !error && (
        <div className="player__buffer">
          <div className="spinner" />
          {status && (
            <p>
              {status.peers} peers · {formatSpeed(status.downloadSpeed)} · {(status.progress * 100).toFixed(1)}% downloaded
              {status.encoding ? '' : ' · preparing'}
            </p>
          )}
          {stalledNoPeers && <button className="btn" onClick={(e) => { e.stopPropagation(); back() }}>No peers yet — choose another version</button>}
        </div>
      )}

      {error && (
        <div className="player__error" onClick={(e) => e.stopPropagation()}>
          <p>{error}</p>
          <div className="hero__actions">
            {session && <button className="btn btn--primary" onClick={() => void start({ torrentId: session.torrentId, audioIndex: session.audioIndex, subtitleId: session.burnedSubtitleId, startAt: now() })}>Resume</button>}
            <button className="btn" onClick={back}>Choose another version</button>
          </div>
        </div>
      )}

      {session && (
        <Controls
          videoRef={videoRef}
          duration={session.duration}
          title={title}
          visible={controlsVisible}
          releases={releases}
          torrentId={session.torrentId}
          audio={session.audio}
          audioIndex={session.audioIndex}
          subtitles={session.subtitles}
          subtitleId={subtitleId}
          onBack={back}
          onFullscreen={toggleFullscreen}
          onQuality={onQuality}
          onAudio={onAudio}
          onSubtitle={onSubtitle}
        />
      )}
    </div>
  )
}
```

- [ ] **Step 6: Route + styles**

In `web/src/App.tsx`: `import { Player } from './pages/Player.tsx'` and `<Route path="/watch/:id" element={<Player />} />`; remove the now-unused `Placeholder`.

Append to `web/src/styles.css`:
```css
.player { position: fixed; inset: 0; background: #000; cursor: default; }
.player--idle { cursor: none; }
.player__video { width: 100%; height: 100%; object-fit: contain; background: #000; }
.player__video::cue { background: rgba(0,0,0,.55); color: #fff; font-family: Inter, sans-serif; font-size: clamp(18px, 2.6vw, 34px); line-height: 1.3; }
.player__buffer, .player__error { position: absolute; inset: 0; display: grid; place-content: center; justify-items: center; gap: 16px; text-align: center; pointer-events: none; }
.player__buffer button, .player__error { pointer-events: auto; }
.player__error { background: rgba(0,0,0,.7); }
.spinner { width: 64px; height: 64px; border: 5px solid rgba(255,255,255,.2); border-top-color: var(--accent); border-radius: 50%; animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }

.controls { position: absolute; inset: 0; display: flex; flex-direction: column; justify-content: space-between; opacity: 0; transition: opacity .3s; pointer-events: none; }
.controls.is-visible { opacity: 1; }
.controls.is-visible > * { pointer-events: auto; }
.controls__top { display: flex; align-items: center; gap: 16px; padding: 20px var(--gutter); background: linear-gradient(rgba(0,0,0,.7), transparent); }
.controls__title { font-size: 20px; font-weight: 600; }
.controls__bottom { padding: 0 var(--gutter) 20px; background: linear-gradient(transparent, rgba(0,0,0,.85)); }
.controls__row { display: flex; align-items: center; gap: 14px; }
.controls__time { font-variant-numeric: tabular-nums; font-size: 14px; color: #ddd; }
.controls__spacer { flex: 1; }
.icon-btn { background: none; border: 0; cursor: pointer; font-size: 18px; padding: 8px; border-radius: 4px; }
.icon-btn:hover { background: rgba(255,255,255,.12); }
.volume { width: 90px; padding: 0; }

.scrub { position: relative; height: 18px; display: flex; align-items: center; margin-bottom: 6px; }
.scrub::before { content: ''; position: absolute; left: 0; right: 0; height: 4px; background: rgba(255,255,255,.25); border-radius: 2px; }
.scrub__buffer, .scrub__played { position: absolute; left: 0; height: 4px; border-radius: 2px; pointer-events: none; }
.scrub__buffer { background: rgba(255,255,255,.45); }
.scrub__played { background: var(--accent); }
.scrub input { position: absolute; inset: 0; width: 100%; margin: 0; padding: 0; opacity: 0; cursor: pointer; }
.scrub:hover::before, .scrub:hover .scrub__buffer, .scrub:hover .scrub__played { height: 7px; }

.panel { position: absolute; right: var(--gutter); bottom: 96px; max-height: 60vh; overflow: auto; background: rgba(38,38,38,.97); border-radius: 8px; padding: 16px; display: grid; gap: 16px; min-width: 300px; }
.panel--tracks { grid-template-columns: repeat(2, minmax(200px, 1fr)); }
.panel h3 { margin: 0 0 8px; font-size: 16px; }
.panel__item { display: block; width: 100%; text-align: left; background: none; border: 0; padding: 8px 10px 8px 28px; cursor: pointer; border-radius: 4px; color: #bbb; position: relative; }
.panel__item:hover { background: rgba(255,255,255,.08); color: #fff; }
.panel__item.is-active { color: #fff; font-weight: 600; }
.panel__item.is-active::before { content: '✓'; position: absolute; left: 8px; }
@media (max-width: 640px) { .panel--tracks { grid-template-columns: 1fr; } .volume, .controls__time { display: none; } }
```

- [ ] **Step 7: Typecheck, build and manual playback test**

Run: `npm run typecheck && npm run build && node src/main.ts`, open http://localhost:8080, pick a well-seeded 1080p HU release, press Play:
- First frame within ~20 s; buffering overlay shows peers/speed meanwhile.
- Scrub to ~75 % → playback resumes there after a short buffer (ffmpeg restarted at that segment; check server log for no errors).
- Audio & Subtitles → pick English audio → resumes at the same time with English audio.
- Pick a Hungarian text subtitle → cues appear without a restart; pick Off → disappear.
- Quality → pick a 720p release → resumes at the same time; previous torrent stopped.
- Leave the player, return to the movie page → "Resume mm:ss"; Home shows it under Continue watching.

- [ ] **Step 8: Commit**

```bash
git add -A
git commit -m "feat(web): HLS player with custom controls, quality/audio/subtitle switching, buffering stats, progress"
```

---
### Task 16: README, full verification and real-world acceptance

**Files:**
- Create: `README.md`
- Modify: nothing else unless acceptance finds defects (fix them with a failing test first)

**Interfaces:**
- Consumes: everything above.

- [ ] **Step 1: Write README.md**

````markdown
# nStream — Netflix-style nCore streamer

Local web app: browse movies (TMDB), see which nCore releases exist and are seeded, and play any of them instantly.
Pieces are downloaded on demand over BitTorrent (WebTorrent) and transcoded live to HLS with ffmpeg/VideoToolbox.

## Requirements
- macOS (Apple Silicon recommended) with `ffmpeg`/`ffprobe` 8.x on PATH (`brew install ffmpeg`)
- Node.js ≥ 25
- nCore account, free TMDB API key (themoviedb.org → Settings → API)

## Run
```bash
npm install
npm start            # builds the web app and serves http://localhost:8080 (also reachable on your LAN)
```
First launch opens the setup screen. The nCore password is stored in the macOS Keychain (service `ncore-streamer`);
the session cookie, caches, watch progress and torrent data live in `./data`.

Development: `npm run dev` (API, auto-restart) + `npm run dev:web` (Vite on :5173, proxies to :8080).

## How playback works
1. Opening a movie queries nCore's JSON search by IMDb id; releases are cached in SQLite and the title is marked available/unavailable.
2. Play downloads the `.torrent` (with your passkey, server-side only), opens it in WebTorrent with only the video file selected,
   and prefetches the first/last 10 MB.
3. ffprobe reads the file through a loopback HTTP range endpoint; a full VOD HLS playlist (6 s segments) is returned immediately.
4. ffmpeg (VideoToolbox H.264, HDR→SDR tone-mapping, AAC stereo) encodes from the requested segment. Seeking far away restarts
   ffmpeg at that segment; byte-range reads re-prioritise the torrent pieces.
5. Text subtitles are served as WebVTT; image subtitles (PGS) are burned in on request.

## Settings
Preferred language (HU/EN), default max quality, cache size limit (LRU eviction of finished sessions), show extras/3D releases.

## Known limitations
- Movies only (series are planned as a follow-up).
- After seeking, a text-subtitle cue that started before the seek point is not shown.
- One playback at a time.
````

- [ ] **Step 2: Full automated verification**

Run:
```bash
npm test
npm run typecheck
npm run build
```
Expected: all tests pass (real-ffmpeg and in-process torrent tests included), no type errors, `web/dist` built. Paste the summary lines into the task report.

- [ ] **Step 3: Real-world acceptance (manual, with the user's nCore account)**

Start with a clean data dir: `rm -rf data && npm start`, open http://localhost:8080 and check each item; note timings.

| # | Check | Expected |
|---|---|---|
| 1 | Setup with real credentials + TMDB key | lands on Home; `security find-generic-password -s ncore-streamer -a <user>` finds the item; `sqlite3 data/app.db 'select * from settings'` contains no password |
| 2 | Home | hero + ≥ 6 rows with posters |
| 3 | Search "mátrix" | results in < 1 s; second identical search served from cache (no TMDB request in server log) |
| 4 | Open The Matrix | releases appear in < 5 s, grouped 2160p/1080p/720p/SD, BD50/DVD9 absent, HU first |
| 5 | Play default 1080p HU | first frame < 20 s; buffering overlay shows peers/speed |
| 6 | Seek to 75 % | playback resumes there in < 20 s; `ps aux | grep ffmpeg` shows exactly one ffmpeg |
| 7 | Switch audio to English | resumes at same time with English audio |
| 8 | Enable a Hungarian text subtitle | cues appear without restart |
| 9 | Pick a 4K HDR/DV release | colours look normal (not washed out/green), playback smooth |
| 10 | Switch quality to 720p mid-movie | resumes at same time; previous torrent no longer downloading (Activity Monitor network drops) |
| 11 | Leave at ~20 min, restart server, reopen | "Resume 20:xx" + Continue watching row |
| 12 | Watch past 90 % (seek near end) | watched tick on card and movie page |
| 13 | Toggle "Only available" | only checked + seeded titles remain |
| 14 | Leave player, wait 2.5 min | server log shows session ended; `data/hls` empty |
| 15 | Set cache limit to 5 GB, watch two releases | oldest torrent dir removed from `data/torrents` |
| 16 | Expire nCore session (`sqlite3 data/app.db "update ncore_session set cookies='PHPSESSID=x'"`), open a new movie | releases still load (silent re-login) |
| 17 | Open on a phone/TV browser on the LAN via `http://<mac-ip>:8080` | browse + play works |

Any failure: write a failing test reproducing it in the owning module, fix, re-run Step 2.

- [ ] **Step 4: Commit**

```bash
git add -A
git commit -m "docs: README and acceptance checklist"
```

---

### Task 17: Torrent status page (added 2026-10-12 at the user's request; runs before Task 16)

Option A agreed with the user: torrents still stop when playback ends (VIP, no hit-and-run). The page shows the one live torrent in detail plus the history of torrents kept in the disk cache with lifetime transfer totals.

**Files:**
- Modify: `src/db/index.ts` (migration 2), `src/types/webtorrent.d.ts`, `src/torrent/engine.ts`, `src/playback/cacheIndex.ts`, `src/playback/manager.ts`, `src/app.ts`, `src/main.ts`, `web/src/api.ts`, `web/src/App.tsx`, `web/src/components/Nav.tsx`, `web/src/styles.css`
- Create: `src/api/torrents.ts`, `web/src/pages/Torrents.tsx`
- Test: `tests/db/index.test.ts` (extend), `tests/torrent/engine.test.ts` (extend), `tests/playback/cacheIndex.test.ts` (extend), `tests/playback/manager.test.ts` (extend), `tests/api/torrents.test.ts`

**Interfaces:**
- DB migration 2 (append to `MIGRATIONS`, user_version becomes 2): `ALTER TABLE cache_entries ADD COLUMN` `name TEXT`, `tmdb_id INTEGER`, `size_bytes INTEGER NOT NULL DEFAULT 0`, `downloaded_bytes INTEGER NOT NULL DEFAULT 0`, `uploaded_bytes INTEGER NOT NULL DEFAULT 0`. Update the existing user_version assertion in `tests/db/index.test.ts` to 2 and assert the new columns exist.
- `TorrentStats` gains `uploaded: number` (session bytes uploaded, WebTorrent `torrent.uploaded`), `downloadedSession: number` (`torrent.downloaded`, already exposed as `downloaded` — keep `downloaded`), `pieceMap: number[]` — exactly 100 buckets, each 0..1 = fraction of the video file's pieces in that bucket that are present (`torrent.bitfield.get(i)` over the file's piece range). Add `uploaded: number` and `bitfield: { get(i: number): boolean }` to `WTTorrent` in the d.ts. Engine test: after streaming a range from the local seeder, `pieceMap` has length 100, values within [0,1], and at least one bucket > 0; `uploaded` is a number.
- `CacheEntry` gains `name: string | null`, `tmdbId: number | null`, `sizeBytes: number`, `downloadedBytes: number`, `uploadedBytes: number`. `CacheIndex.touch(torrentId, dir, bytes, meta?: { name?: string; tmdbId?: number; sizeBytes?: number })` keeps existing meta when omitted. New `CacheIndex.addTransfer(torrentId, downloaded: number, uploaded: number): void` (adds to lifetime totals). New `CacheIndex.remove(torrentId: string): Promise<boolean>` (rm dir + row; false if unknown).
- `PlaybackManager`:
  - on start, `cache.touch(torrentId, dir, 0, { name: release name from releases.find(), tmdbId, sizeBytes: torrent.video.length })`;
  - on end, `cache.addTransfer(torrentId, stats.downloaded, stats.uploaded)` (session totals) before evicting;
  - new `activeTorrent(): ActiveTorrent | null` with `{ sessionId, torrentId, tmdbId, name, sizeBytes, peers, downloadSpeed, uploadSpeed, progress, downloaded, uploaded, pieceMap, lifetimeDownloaded, lifetimeUploaded, ratio, encoding, paused, segmentsDone }` where lifetime = cache row totals + current session, ratio = lifetimeUploaded / max(lifetimeDownloaded, 1). Must NOT refresh the idle timer.
  - new `removeCached(torrentId)`: throws `TranscodeError`-free `Error`→ map to 409 `{ error: 'active' }` if it is the active torrent, else `cache.remove`.
- `src/api/torrents.ts` `registerTorrentRoutes(app, { manager, cache, getSettings, tmdb })`:
  - `GET /api/torrents` → `{ active: ActiveTorrent & { title: string | null } | null, cached: Array<CacheEntry & { title: string | null; ratio: number; active: boolean }>, cache: { usedBytes: number; limitBytes: number } }` — `title` from `tmdb.details(tmdbId)` (cached; failures → null); cached sorted by lastAccess desc; never includes download URLs/passkeys/dirs (omit `path`).
  - `DELETE /api/torrents/:torrentId` → `{ ok: true }` | 409 `{ error: 'active' }` | 404 `not_found`.
  - Tests with fakes cover: shape, ratio math, title fallback null, path omitted, 409 for active, 404 for unknown.
- Web: `api.torrents()`, `api.deleteTorrent(id)`; route `/torrents`; Nav link "Torrents"; page polls every 2 s while visible:
  - Active card: title + release name, size, progress %, 100-cell piece bar (cell opacity = bucket value), ↓ speed, ↑ speed, peers, session ↓/↑, lifetime ratio, transcoder state (encoding / paused / segments ready), link "Back to player" is NOT needed.
  - Cache table: title, release name, on-disk size, lifetime ↓, lifetime ↑, ratio, last watched (relative), Delete button (disabled for the active row; confirm inline with a second click, no `window.confirm`).
  - Footer: disk cache used / limit with a bar.
  - Empty states for no active torrent and empty cache.

- [ ] Steps: TDD each server piece (RED→GREEN), then the page; `npm run typecheck`, `npx vitest run`, `npm run build`; commit `feat: torrent status page with live stats and cache history`.

---

### Task 18: Samsung Tizen TV app + remote-control navigation (added 2026-10-12 at the user's request; after Task 17, before Task 16)

**Approach (agreed with the user):** bundle the built web UI inside a Tizen `.wgt` (local pages can use `tizen.tvinputdevice` for media keys; remote pages cannot). The app talks to the Mac server over HTTP using a configurable absolute base URL. The browser build keeps working with relative URLs (base = '').

**Files:**
- Create: `web/src/apiBase.ts`, `web/src/nav/spatial.ts`, `web/src/nav/useSpatialNav.ts`, `web/src/nav/tvKeys.ts`, `web/src/pages/ServerSetup.tsx`, `tizen/config.xml`, `tizen/icon.png` (copy of the committed `assets/icon-tv.png`, 512×423), `scripts/tizen-build.mjs`, `scripts/tizen-install.sh`, `docs/TIZEN.md`
- Modify: `web/index.html` (favicon `assets/favicon-32.png`, `apple-touch-icon.png`, `icon-192.png` copied to `web/public/`), `web/src/api.ts` (prefix every URL with the base), `web/src/pages/Player.tsx` (absolute playlist/subtitle URLs, media keys), `web/src/player/Controls.tsx` (focusable controls, TV-size hit targets), `web/src/App.tsx` (ServerSetup gate when running in Tizen with no base saved; global spatial nav + Back handling), `web/src/components/*` and pages (focusable markers / focus styles), `web/src/styles.css`, `src/app.ts` (origin guard — see superseded CORS note below), `package.json` (`tizen:build` script)
- Test: `tests/web/spatial.test.ts`, `tests/web/apiBase.test.ts`, `tests/web/tvKeys.test.ts`, `tests/api/originGuard.test.ts`, `tests/api/hostGuard.test.ts`

**Interfaces / behaviour:**
- `apiBase.ts`: `isTizen(): boolean` (`typeof window.tizen !== 'undefined'`), `getApiBase(): string` (localStorage `nstream.apiBase`, '' when not Tizen or unset), `setApiBase(url: string)` (normalises: trims, strips trailing `/`, adds `http://` if no scheme), `apiUrl(path: string): string` (`getApiBase() + path`). All fetches in api.ts, the HLS playlist URL, subtitle URLs and `endSession` use `apiUrl`.
- `ServerSetup` page: shown on Tizen when no base is saved (and reachable from Settings → "Server address"): input prefilled `http://10.1.1.209:8090`, "Connect" tests `GET <base>/api/health` and saves on success, shows an error otherwise.
- Server CORS — **superseded during security review**: `@fastify/cors` with `origin: true` was found to reflect every origin, letting any website a browser has open read responses from this local server. On-device testing (Tizen 9.0 web runtime) also showed the TV app's fetch requests carry no `Origin` header at all and no preflight, so a CORS plugin does nothing for the TV anyway. Implemented instead: no CORS plugin; a server-side `onRequest` check (`registerOriginGuard` in `src/app.ts`) rejects state-changing (`POST`/`PUT`/`DELETE`) `/api/*` requests with 403 `{ error: 'forbidden_origin' }` unless the `Origin` header is absent, equals `http://<Host header>` (same-origin), or is listed in the optional `ALLOWED_ORIGINS` env var (comma-separated). `null` and `file://` are deliberately *not* allowlisted (`null` is also the Origin of a sandboxed iframe on any website). `/internal/*` stays loopback-IP-gated separately. A further review caught that the same-origin check alone is defeatable by DNS rebinding (an attacker domain resolved to this Mac's IP sends a forged `Host` header, passing the same-origin comparison) — added `registerHostGuard` (`isAllowedHost`/`hostnameOf` in `src/app.ts`), an `onRequest` hook applied to *every* route (GET and `/internal/*` included, run before `registerOriginGuard`) that 421s `{ error: 'bad_host' }` unless `Host` (port stripped, case-insensitive) is `localhost`, `127.0.0.1`, `::1`, one of this machine's actual network addresses (`os.networkInterfaces()`), its hostname / `<hostname>.local`, or listed in the optional `ALLOWED_HOSTS` env var. Tests: `tests/api/originGuard.test.ts`, `tests/api/hostGuard.test.ts`.
- `spatial.ts` (pure): `type Rect = { x: number; y: number; w: number; h: number }`, `type Dir = 'up' | 'down' | 'left' | 'right'`, `pickNext(from: Rect, candidates: Rect[], dir: Dir): number` → index of best candidate or -1. Candidate must lie in the direction (its centre beyond `from`'s edge in that axis); score = primary-axis distance + 2 × orthogonal-axis offset (centre to centre); ties → lower index. Tests: grid of 3×3 rects picks the obvious neighbour in each direction; nothing to the left on the left edge → -1; prefers the aligned row over a closer-but-offset item.
- `useSpatialNav()` (mounted once in App): on ArrowUp/Down/Left/Right (when the focused element is not a text input, or the caret is at the input's edge for left/right), collects visible elements matching `a[href], button:not([disabled]), input, select, [data-focusable]`, calls `pickNext`, focuses the result and `scrollIntoView({ block: 'nearest', inline: 'nearest' })`. If nothing is focused, focuses the first `[data-autofocus]` or first focusable.
- `tvKeys.ts`: `registerTvKeys()` — if `window.tizen?.tvinputdevice`, registers `MediaPlayPause, MediaPlay, MediaPause, MediaStop, MediaFastForward, MediaRewind, ColorF0Red, ColorF1Green` (ignore unsupported keys, try/catch per key). `keyAction(e: KeyboardEvent): 'back' | 'playpause' | 'play' | 'pause' | 'stop' | 'ff' | 'rew' | 'red' | 'green' | null` mapping keyCodes 10009 (Back), 10252, 415, 19, 413, 417, 412, 403, 404 and also `Escape`/`Backspace` (not in inputs) → 'back'. Pure `keyAction` is unit-tested.
- Global Back: closes an open player panel first (Player handles it and calls `preventDefault`), else `history.back()`; on the Home page on Tizen it calls `tizen.application.getCurrentApplication().exit()`.
- Player: media keys mapped (playpause/play/pause; stop → back to movie; ff/rew ±10 s; red → Audio & Subtitles panel; green → Quality panel); any key shows controls; panel items focusable and the first item autofocused when a panel opens.
- Styles: visible `:focus-visible` ring (3px white outline + scale on cards) everywhere; `body.tv` class (set when `isTizen()`) increases control sizes and hides the mouse-only hover arrows.
- `tizen/config.xml`: widget id `http://nstream.local/tv`, `tizen:application id="NStreamApp.nstream" package="NStreamApp" required_version="6.0"` (the `package` attribute must be exactly 10 alphanumeric characters — verified on-device: an 11-char id fails install with "Load archive info fail"), `content src="index.html"`, `<access origin="*" subdomains="true"/>`, privileges `http://tizen.org/privilege/internet`, `http://tizen.org/privilege/tv.inputdevice`, `http://developer.samsung.com/privilege/network.public`; profile `tv-samsung`; `tizen:setting screen-orientation="landscape" context-menu="disable" background-support="disable" encryption="disable" install-location="auto" hwkey-event="enable"`.
- `scripts/tizen-build.mjs`: runs the Vite build with `base: './'` into `dist-tizen/` (relative asset paths for file://), copies `tizen/config.xml` and `tizen/icon.png` into it. `npm run tizen:build`.
- `scripts/tizen-install.sh <tv-ip> [cert-profile]`: resolves `tizen`/`sdb` from `PATH` or the default `~/tizen-studio/tools/...` locations (prints install hint if neither is found), runs `npm run tizen:build`, `tizen package -t wgt -s <profile> -o <outdir> -- dist-tizen`, copies/renames the resulting `.wgt` (named after `<name>` in config.xml, which may contain spaces) to a space-free path, `sdb connect <tv-ip>`, `tizen install -n <wgt> -t <device-name from sdb devices>`. Verified on-device (Tizen 8/9, sdb device name e.g. `QE83S90DAEXXH`): the `tizen:application package` attribute must be exactly 10 alphanumeric characters (`NStreamApp`, not the original 11-char `NStream0001`).
- `docs/TIZEN.md`: step-by-step for the user (Developer Mode with 12345 + host IP, Tizen CLI install, Samsung certificate creation incl. TV DUID, running the install script, setting a DHCP reservation for the Mac, troubleshooting).

- [ ] Steps: TDD the pure parts (spatial, keyAction, apiBase normalisation, origin guard); then wiring and styles; `npm run typecheck`, `npx vitest run`, `npm run build`, `npm run tizen:build` (verify `dist-tizen/index.html` uses relative asset paths and contains config.xml); commit `feat: Samsung Tizen TV app with remote-control navigation`.

---

### Task 19: TV focus & Back fixes (user feedback from the real TV, 2026-10-12)

**Problems reported:**
1. Pages look highlighted on arrival (e.g. the white hero Play button) but nothing actually has focus until an arrow is pressed.
2. In the player, with the seek bar focused, Back did not hide the controls.
3. Resolution tabs on the movie page can't be changed (browser and TV): clicking 2160p jumps straight back to 1080p. Cause: `web/src/components/ReleasePicker.tsx` tab-sync effect depends on `tab` and re-applies the selected release's group whenever the tab changes.

**Behaviour:**
- ReleasePicker: the tab follows the selected release only when the *selected release* changes (or when the current tab disappears from `groups`), never in response to the user switching tabs. Extract the decision into a pure `nextTab(prev: { tab, selectedGroup, groups }, next: { selectedGroup, groups }): Resolution | undefined` (or equivalent) and unit-test: user switches tab while selection stays in 1080p → tab stays; selection changes to a 2160p release → tab follows; groups refresh without the current tab → falls back to the selected group or the first group. Selecting a release in the new tab works with Enter on the TV.
- Every page sets real focus on arrival: Home → hero Play (or first card when no hero); Movie → Play/Resume; Search → the search input; Torrents/Settings → first control; ServerSetup → address input; Player panel open → first panel item. Use a `data-autofocus` marker and a small `useAutoFocus(deps)` hook that focuses `[data-autofocus]` (or the first focusable) after the page's data has rendered, only when `document.activeElement` is body/null (never steal focus from something the user picked).
- Returning to a page (history back) restores focus to the element that opened the next page (remember the last focused element per pathname in a module-level map; restore if still in the DOM, else autofocus).
- Player Back precedence: open panel → close panel (focus returns to the button that opened it); else controls visible → hide controls and blur; else → leave the player. ↑ on the seek bar (top row of the controls) also hides the controls. Pure decision helper `playerBackAction(panelOpen, controlsVisible): 'close-panel' | 'hide-controls' | 'exit'` with unit tests.
- Desktop/mouse behaviour unchanged (autofocus only when nothing is focused; focus ring only on :focus-visible).

**Files:** `web/src/components/ReleasePicker.tsx`, `web/src/nav/useAutoFocus.ts` (new), `web/src/nav/focusMemory.ts` (new), `web/src/player/keys.ts`, `web/src/pages/*.tsx`, `web/src/components/Hero.tsx`, `web/src/player/Controls.tsx`, `web/src/pages/Player.tsx`, tests in `tests/web/`.

- [ ] Steps: TDD the pure helpers; wire; `npm run typecheck`, `npx vitest run`, `npm run build`, `npm run tizen:build`; commit `fix: resolution tabs stay where the user puts them; real focus on page arrival; Back hides player controls`.

---

### Task 20: Ambient artwork follows focus + motion polish (user request 2026-10-12)

**Behaviour:**
- Home: a fixed full-bleed "ambient" backdrop layer behind the hero/rows shows the backdrop of the card currently focused (TV remote) or hovered (mouse); it crossfades (two stacked layers, opacity transition ~600 ms, previous image kept until the next has loaded via `Image().decode()`), with a gradient scrim so rows stay readable. The hero text block (title, year, rating, short overview, Play/More info) updates to the focused/hovered movie with a short fade/slide. Debounce focus/hover changes by ~250 ms so fast scrolling doesn't thrash; preload the backdrop of the next/previous card in the row. When nothing is focused/hovered it shows the trending hero.
- Movie page uses the same ambient layer for its backdrop (fade in on load).
- Motion (CSS only, transform/opacity — GPU-friendly for the TV; no layout-thrashing properties):
  - page enter transition (fade + 12px rise, 250 ms) on route change;
  - cards: focus/hover scale 1.08 + lift shadow + soft red glow ring, 200 ms ease-out; poster images fade in on load;
  - rows: smooth horizontal scroll (`scroll-behavior: smooth`), arrow buttons fade;
  - hero backdrop: slow Ken Burns zoom (scale 1 → 1.06 over 20 s, alternate);
  - player: controls fade/slide, panels slide in from the right, buffering spinner pulse;
  - buttons: press feedback (scale .96).
  - `@media (prefers-reduced-motion: reduce)` disables all non-essential animation; `body.tv` uses the same animations (tuned durations).
- Pure helper for the debounced "focused movie" selection is unit-tested (e.g. `createFocusDebouncer(ms)`), plus a test that the ambient layer picks the backdrop for the focused id and falls back to the hero.

**Files:** `web/src/components/Ambient.tsx` (new), `web/src/ambient.ts` (new, focused-movie store/debouncer), `web/src/components/{Card,Row,Hero}.tsx`, `web/src/pages/{Home,Movie}.tsx`, `web/src/App.tsx` (route transition wrapper), `web/src/player/Controls.tsx`, `web/src/styles.css`, `tests/web/ambient.test.ts`.

- [ ] Steps: TDD the pure helper; implement; `npm run typecheck`, `npx vitest run`, `npm run build`, `npm run tizen:build`; commit `feat(web): ambient artwork follows focus; motion polish`.

---

### Task 21: Playback modes — keyframe index, remux sessions, direct file route, mode selection (server)

Spec §15.1. **Files:** `src/transcode/mkvCues.ts` (new), `src/transcode/modes.ts` (new), `src/transcode/remuxArgs.ts` (new), `src/transcode/hlsSession.ts` (support remux runs), `src/transcode/probe.ts` (DV profile, audio codec details), `src/playback/manager.ts`, `src/api/sessions.ts`, tests.

**Interfaces:**
- `ClientCaps = { client: 'tizen' | 'browser'; video: string[] /* e.g. ['h264','hevc','hevc10','av1','vp9'] */; hdr: boolean; audio: string[] /* e.g. ['aac','ac3','eac3','opus','mp3'] */; containers: string[] /* tizen: ['mkv','mp4','ts']; browser: [] */ }`. `StartRequest` gains `caps?: ClientCaps` and `forceTranscode?: boolean`. Missing caps → browser defaults `{ client:'browser', video:['h264'], hdr:false, audio:['aac','mp3'], containers:[] }`.
- `probe.ts`: `VideoInfo` gains `bitDepth: number`, `dvProfile: number | null`, `dvCompatId: number | null` (from the DOVI side data `dv_profile`, `dv_bl_signal_compatibility_id`); `MediaInfo` gains `container: string` (format_name first token: 'matroska' | 'mov' | 'mpegts' | …) and `bitRate: number | null`.
- `modes.ts`: `choosePlayback(info, caps, opts: { audioIndex: number | null; burnImageSub: boolean; forceTranscode: boolean; hasKeyframes: boolean }): { mode: 'direct' | 'remux' | 'transcode'; audio: 'copy' | 'aac' | 'eac3'; reason: string }`. Rules: forceTranscode/burnImageSub → transcode; video not decodable by caps (codec + 10-bit + HDR need) or DV profile 5 (dvCompatId 0) → transcode; tizen + container in caps.containers + audio codec in caps.audio → direct; else (keyframes known) → remux with audio copy if supported else (tizen ? 'eac3' : 'aac'); else → transcode. Exhaustive table-driven unit tests.
- `mkvCues.ts`: `readMkvKeyframes(read: (offset: number, length: number) => Promise<Buffer>, size: number, videoTrackNumber: number): Promise<number[] | null>` — EBML parser: Segment → SeekHead → Cues position (fallback: scan the last 16 MiB for the Cues element ID 0x1C53BB6B) → CuePoints filtered by CueTrack, CueTime × TimestampScale (from Info, default 1 000 000 ns) → sorted seconds. Returns null on any parse failure. Unit tests use a tiny MKV generated with ffmpeg (`-c:v libx264 -g 48` 10 s) and compare against `ffprobe -skip_frame nokey` keyframe times (±1 ms).
- Remux segment plan: `planSegments(keyframes: number[], duration: number, target = 6): number[]` → segment start times (greedy: next start = first keyframe ≥ previous start + target; last segment to duration). Playlist durations from consecutive starts. Unit-tested.
- Remux ffmpeg (`remuxArgs.ts`): `-ss <segStart[S]> -copyts -start_at_zero -i <input> -map 0:v:0 -c:v copy [-bsf:v hevc_mp4toannexb|h264_mp4toannexb as needed] -map 0:a:<i> -c:a copy|aac -ac 2 -b:a 192k|eac3 -b:a 640k -f segment -segment_format mpegts -segment_times <segStart[S+1..] comma list> -segment_start_number S -segment_list <run>/list.csv -segment_list_type csv -segment_list_flags +live -reset_timestamps 0 <run>/seg%d.ts`. A segment is complete when it appears in list.csv (parse per poll). HlsSession gets a `kind: 'transcode' | 'remux'` with the remux plan; restart/supersede/throttle logic shared. Integration test with the real fixture: remux session serves seg 0 and a restarted seg N whose first video PTS equals the planned start (±0.05 s).
- Manager: `start()` computes mode (probe + keyframes once per torrent, cached with info); `SessionInfo` gains `mode`, `modeReason`, `directUrl: string | null` (`/stream/:sid/file`). New route `GET /stream/:sid/file` → `sendRange` of the video file (host-guarded like everything else; touches lastSeen).
- Remux playlist route reuses `/stream/:sid/index.m3u8` (playlist from the remux plan).

- [ ] Steps: TDD each pure module, then integration; full suite, typecheck, build; commit `feat(playback): direct play and keyframe-accurate remux modes`.

---

### Task 22: Clients — Tizen AVPlay player and capability reporting (web)

Spec §15.1. **Files:** `web/src/player/caps.ts` (new), `web/src/player/avplay.ts` (new), `web/src/pages/Player.tsx`, `web/src/player/Controls.tsx`, `tizen/config.xml` (webapis script + any required privilege), `web/index.html` (load `$WEBAPIS/webapis/webapis.js` only in the Tizen build), tests.

- `caps.ts`: `detectCaps(): ClientCaps` — Tizen: `webapis.avplay` present → `{ client:'tizen', video:['h264','hevc','hevc10','av1','vp9'], hdr:true, audio:['aac','ac3','eac3','mp3','opus','flac','pcm'], containers:['mkv','mp4','ts'] }` (refine with `webapis.productinfo` if available); browser: `MediaSource.isTypeSupported` probes for `avc1.640028`, `hvc1.1.6.L153.B0` (hevc), `hvc1.2.4.L153.B0` (hevc10), `av01.0.08M.08`, audio `mp4a.40.2`, `ac-3`, `ec-3`; hdr via `matchMedia('(dynamic-range: high)')`. Pure mapping part unit-tested with stubbed probes.
- `avplay.ts`: thin wrapper `createAvPlayer(el: HTMLElement): { open(url): Promise<void>; play(); pause(); seek(sec): Promise<void>; currentTime(); duration(); tracks(): { audio: Track[]; text: Track[] }; selectAudio(i); selectText(i | null); onBuffering(cb); onSubtitle(cb); onEnded(cb); close() }` over `webapis.avplay` (open → setDisplayRect full screen → prepareAsync → play; seekTo in ms; getTotalTrackInfo/setSelectTrack; setListener for buffering/subtitle/ended). Player uses it when `SessionInfo.mode === 'direct'` (url = apiUrl(directUrl)) or `mode === 'remux'` on Tizen (HLS url); hls.js remains for browser remux/transcode. Controls/keys/progress/status polling unchanged in behaviour; audio/subtitle track switches in direct mode call AVPlay (no server restart); external .srt still via the existing subtitle feeder overlay rendered in a positioned `<div>` (AVPlay renders below the DOM).
- Player shows the mode badge and a "Force transcode" item in the Quality panel (restarts with `forceTranscode: true` at the current position).
- Browser: sends caps; HEVC remux plays through hls.js when supported, otherwise the server falls back to transcode.

- [ ] Steps: TDD caps mapping + avplay wrapper (with a fake `webapis.avplay`); wire; typecheck/tests/build/tizen:build; commit `feat(tv): native AVPlay direct play; client capability negotiation`.

---

### Task 23: Buffering & storage modes (rolling memory window / full download + seeding)

Spec §15.2. **Files:** `src/torrent/hybridStore.ts` (new), `src/torrent/window.ts` (new), `src/torrent/engine.ts`, `src/playback/manager.ts`, `src/settings/settings.ts`, `src/api/setup.ts` (settings schema), `src/api/torrents.ts`, `web/src/pages/{Settings,Torrents,Movie}.tsx`, tests.

- Settings: `memoryLimitMb` (default 2048), `readAheadSec` (60), `keepBehindSec` (60), `storageMode: 'rolling' | 'full'` (default 'rolling'), `uploadLimitKbps` (0 = unlimited). Settings page shows capacity estimates: `minutes = memoryLimitMb*8 / (mbps*60)` for 4K remux 80, 4K WEB 25, 1080p 12, 720p 5 Mbit/s (pure `capacityMinutes(memMb, mbps)` unit-tested).
- `hybridStore.ts`: an abstract-chunk-store compatible store (`put/get/close/destroy`, chunkLength) that keeps chunks in a Map up to `memoryLimitBytes`, spilling further chunks to a temp file-backed store under `data/spill/<torrentId>` and deleting them on `evict(index)`/`destroy`; `evict(index)` frees memory or disk for a chunk. Unit tests for put/get/evict/spill accounting.
- `window.ts`: pure `windowPieces({ positionSec, durationSec, fileOffset, fileLength, pieceLength, readAheadSec, keepBehindSec }): { keepFrom: number; keepTo: number; fetchFrom: number; fetchTo: number }` mapping time → byte offset by average bitrate (fileLength/duration), unit-tested.
- Engine: `open(buf, key, { mode, memoryLimitBytes })`: rolling → WebTorrent `store` = hybridStore, no `video.select()` of the whole file (only head/tail prefetch + window selection), pieces outside [keepFrom,keepTo] are evicted from the store and cleared from the bitfield (so they are re-fetched if needed and not offered to peers); full → current disk store + whole-file selection. `setWindow(position)` called by the manager on each progress report and on segment requests (segment n → position n·6 / remux start time). Global `client.throttleUpload(limit)`.
- Full mode keeps seeding: on session end the torrent is NOT closed; the manager keeps a set of seeding torrents (persisted in cache_entries `seeding` column, migration 3), restored on startup; status page lists seeding torrents with pause/resume (`POST /api/torrents/:id/seeding {enabled}`); LRU eviction never removes a seeding torrent (pause first).
- Movie page: "Download & seed this one" toggle per start (`StartRequest.storageMode?`).
- Status page live card: window bar (behind / playhead / ahead over the file), memory used vs limit, spilled bytes; seeding list with ↑ speed and ratio.

- [ ] Steps: TDD pure parts and store; integration test with the local seeder (rolling: memory bounded, evicted pieces re-fetched on seek back); typecheck/tests/build; commit `feat(torrent): rolling memory window, full download + seeding, upload limit`.

---

### Task 24: Docker image for the NAS + NVENC encoder backend + file secrets

Spec §15.3. **Files:** `Dockerfile`, `.dockerignore`, `docker-compose.yml`, `docs/DOCKER.md`, `src/transcode/encoders.ts` (new), `src/transcode/ffmpegArgs.ts`, `src/settings/fileSecrets.ts` (new), `src/main.ts`, `src/config.ts`, tests.

- `encoders.ts`: `type Encoder = 'videotoolbox' | 'nvenc' | 'cpu'`; `detectEncoder(ffmpegEncodersOutput: string, platform: string): Encoder` (darwin + h264_videotoolbox → videotoolbox; h264_nvenc present → nvenc; else cpu); env `ENCODER` overrides. `buildFfmpegArgs` takes `encoder`: nvenc path = `-hwaccel cuda -hwaccel_output_format cuda`, scaling `scale_cuda=W:H` (HDR: `tonemap_cuda`/`scale_cuda` with `format=nv12` or a `zscale+tonemap` CPU fallback if the CUDA tone-map filter is unavailable in the build — detect via `ffmpeg -filters`), encoder `h264_nvenc -preset p4 -tune ll -rc vbr`, keyframes forced as today; cpu path = software decode, `scale`, `libx264 -preset veryfast`. Table-driven arg tests per encoder; existing VideoToolbox args unchanged.
- `fileSecrets.ts`: `fileSecretStore(path, key: Buffer): SecretStore` (AES-256-GCM, JSON map, 0600 perms); main picks Keychain on darwin unless `SECRET_STORE=file`, file store elsewhere with key from `SECRET_KEY` (hex/base64) or `/run/secrets/nstream_key`; refuse to start with a clear error if neither exists. Unit tests (round-trip, wrong key fails, perms).
- Dockerfile: stage 1 `node:25` builds web (`npm ci && npm run build`); stage 2 runtime `nvidia/cuda:12.x-runtime-ubuntu24.04` (or the closest available) + Node 25 + an ffmpeg build with `--enable-nvenc --enable-cuda --enable-cuvid --enable-libnpp` (e.g. jellyfin-ffmpeg 7 portable build or BtbN static GPL build — pick one that includes nvenc and cuda filters, document why), copies app, `ENV DATA_DIR=/data PORT=8080 HOST=0.0.0.0`, `EXPOSE 8080`, healthcheck `/api/health`, runs as non-root.
- docker-compose: `network_mode: host`, `volumes: ./data:/data`, GPU reservation (`deploy.resources.reservations.devices: [{driver: nvidia, count: 1, capabilities: [gpu, video, compute, utility]}]`), env `SECRET_KEY`, `ALLOWED_HOSTS`, `ENCODER=nvenc`.
- docs/DOCKER.md: install NVIDIA driver + nvidia-container-toolkit on the NAS, verify `nvidia-smi` in a container, generate SECRET_KEY, `docker compose up -d`, first-run setup, point the TV app (Settings → Server address) at `http://<nas-ip>:8080`, P1000 notes (NVENC H.264/HEVC, NVDEC HEVC 10-bit, no session limit), troubleshooting.
- Verification here (no NVIDIA GPU on the Mac): `docker build` must succeed (if Docker daemon available) and the container must start in `ENCODER=cpu` mode and answer `/api/health`; NVENC arg generation is covered by unit tests; real GPU verification happens on the NAS during acceptance.

- [ ] Steps: TDD encoders + fileSecrets; Dockerfile/compose/docs; `docker build` + CPU-mode container smoke test; commit `feat: Docker image for NAS with NVENC backend and file secret store`.

---

### Task 25: Multiple simultaneous viewers (spec §16.1)

**Files (expected):** `src/playback/manager.ts` (+ split helpers if it grows: e.g. `src/playback/sessions.ts`, `src/playback/torrentPool.ts`), `src/torrent/rolling.ts`/`engine.ts` (memory budget re-split), `src/api/sessions.ts`, `src/api/torrents.ts`, `src/settings/settings.ts` (+ `maxTranscodes`), `src/api/setup.ts` (schema), `src/errors.ts` (`TranscodeLimitError` → 429 `transcode_limit`), `web/src/clientId.ts` (new), `web/src/api.ts`, `web/src/pages/{Player,Torrents,Settings}.tsx`, tests.

**Behaviour / interfaces:**
- `StartRequest` gains `clientId: string` (required from the web; server falls back to `'default'` when missing for backward compatibility) and `clientName?: string`. `start()` ends only the previous session with the same clientId; other sessions continue.
- Manager keeps `Map<sessionId, Session>` and a torrent pool `Map<torrentId, { torrent, users: Set<string /* sessionId | 'download:<id>' | 'seed' */> }>`; a torrent closes when its user set becomes empty and it isn't seeding. Per-client operation queue (start/end of the same client serialized); per-torrent lock for open/close; cache eviction protects every torrent in the pool.
- All existing per-session APIs (`playlist`, `segment`, `subtitle`, `status`, `reportProgress`, `directFile`, `file`, `end`) look up by sessionId; idle sweep checks every session independently.
- Rolling: each torrent's window is the union of its sessions' windows (the controller already supports multiple readers — add per-session playhead windows). Memory budget: `memoryLimitMb` is the total; on every rolling open/close the per-torrent limit = total / open rolling torrents (applied to each hybrid store; spill beyond).
- `maxTranscodes` (default 3, 1–10): starting a session whose chosen mode is `transcode` when that many transcode sessions already run (excluding the same client's session being replaced) → `TranscodeLimitError` (429 `{ error: 'transcode_limit', message }`); the web shows the message with a "Play original instead" hint when applicable.
- `GET /api/torrents`: `active` becomes `sessions: Array<{ sessionId, clientName, tmdbId, title, mode, position, duration, torrentId }>` plus per-torrent live stats with `viewers` count (keep the response shape documented; update the web page).
- Web: `clientId.ts` creates/persists a UUID in localStorage (`nstream.clientId`) and a name from the user agent (Tizen → "Samsung TV", else "<Browser> on <OS>"); sent on every start. Torrents page shows one card per session.
- Tests: two clients different torrents both play (both HLS sessions alive); same client restart replaces only its own; two clients same torrent share one engine.open and independent HLS sessions; closing one leaves the torrent open for the other; idle sweep ends only the stale session; transcode cap (429) and replacement of own session not counted; memory budget split recomputed; eviction never removes a pooled torrent.

- [ ] Steps: TDD; full suite, typecheck, build, tizen:build; commit `feat(playback): multiple simultaneous viewers`.

---

### Task 26: Background downloads (spec §16.2)

**Files (expected):** `src/playback/downloads.ts` (new DownloadQueue), `src/db/index.ts` (migration 4: `downloads(torrent_id PK, tmdb_id, state TEXT, added_at, completed_at, error)`), `src/playback/manager.ts` (pool integration), `src/api/downloads.ts` (new), `src/api/browse.ts` + `src/api/movies.ts` (download badges), `src/settings/settings.ts` (+ `maxActiveDownloads` default 3), `web/src/pages/{Movie,Torrents,Settings}.tsx`, `web/src/components/Card.tsx`, tests.

**Behaviour / interfaces:**
- States: `queued` → `active` → `complete` (→ seeding) ; `paused`; `error` (message). `POST /api/downloads {tmdbId, torrentId}` (409 if already present; 507 `{error:'cache_full'}` if size > free cache space = cacheLimit − bytes of protected entries); `POST /api/downloads/:torrentId/pause|resume`; `DELETE /api/downloads/:torrentId?files=true|false`; `GET /api/downloads` → list with progress, speed, peers, eta, state.
- At most `maxActiveDownloads` active (FIFO from queued); opening uses the torrent pool in full mode with user `download:<id>`; on completion → state complete, seeding flag set (existing seeding mechanics), pool user switches to `seed`.
- Persisted; on startup queued/active/paused restored (active ones re-opened via the stored release download URL like seeding restore).
- A viewer starting the same release shares the torrent (full mode wins over rolling for that torrent).
- Badges: movie summaries/details get `download: { state, progress } | null`; Card shows "⬇ 45%" / "Downloaded"; Movie page "⬇ Download for later" (selected release) or the current state with pause/resume/remove.
- Torrents page: "Downloads" section above sessions (progress bar, speed, peers, ETA, actions).
- Tests: queue limit and FIFO promotion; pause/resume; remove with/without files; persistence + restore; cache_full; completion → seeding; viewer + download share one torrent; eviction never removes downloads.

- [ ] Steps: TDD; integration test with the local seeder (download completes without a viewer, then seeds); full suite, typecheck, build, tizen:build; commit `feat: background downloads queue`.

---

### Task 27: TV player polish — stats panel, TV-only control cleanup, in-app trailer (user feedback 2026-10-12)

**Behaviour:**
- On the TV (`body.tv` / `isTizen()`): hide the player's top back arrow (Back key does it); hide volume/mute and fullscreen controls in every engine/mode (hls.js transcode included). Browser keeps all of them.
- Stats panel ("nerd stats") rendered inside the controls overlay so it shows/hides with the bottom bar (same visibility/auto-hide logic); in the browser also toggled by the `i` key (persisted per device). Content (show "—" when unknown):
  - Movie: title (year), release name.
  - Playback: mode + reason, engine (AVPlay / hls.js), device name.
  - Video: source codec, resolution, bit depth, HDR/DV, container, source average bitrate (file size ÷ duration); output: "original" or encoder (VideoToolbox/NVENC/CPU) + target bitrate/resolution.
  - Audio: source codec/channels/language → output codec (copy/AAC/EAC3); active subtitle.
  - Torrent: nCore seeders/leechers and availability, connected peers, ↓/↑ speed, file progress %, buffer ahead (s), rolling window + memory used (when rolling).
  - Session: segments ready, encoder running/paused, last error.
  Server: extend `SessionInfo` with a `media` summary (codecs, resolution, bitDepth, hdr/dv, container, avgBitrate, chosen audio/output, encoder + target bitrate) and `release` (name, seeders, leechers, size); extend `GET /api/sessions/:id/status` with buffer-ahead/segments/window/memory fields as available. Pure formatting helpers (bitrate/size/channel labels) unit-tested.
- Trailer: the movie page "Trailer" opens an in-app modal with a YouTube embed (`https://www.youtube-nocookie.com/embed/<key>?autoplay=1&rel=0`) instead of navigating away; Back/Escape closes it and restores focus to the Trailer button; works on TV and browser. Add `https://www.youtube-nocookie.com` to whatever Tizen config is needed (config.xml `<access>` already allows `*` — verify) and keep the Host/Origin guards untouched (embed is client-side).
- Files: `web/src/player/{Controls.tsx,StatsPanel.tsx,stats.ts}`, `web/src/pages/{Player,Movie}.tsx`, `web/src/components/TrailerModal.tsx`, `web/src/styles.css`, `src/playback/manager.ts` (+ types), `src/api/sessions.ts`, tests.

- [ ] Steps: TDD pure helpers + server fields; UI; typecheck/tests/build/tizen:build; commit `feat(tv): player stats panel, TV control cleanup, in-app trailer`.
