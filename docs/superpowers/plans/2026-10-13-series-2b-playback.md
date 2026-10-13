# Series — Stage 2b: Episode Playback Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On the show page, an episode can be played from nCore. The server finds the show's series releases and reads their file lists (season packs). It maps each episode to a file, picks a default version, and starts a playback session on that file. Progress is kept per episode, and the show page shows per-episode progress, availability, a Play (resume / next) button and a version picker. The player runs in an "episode mode".

**Architecture:**
- **Pure logic in `src/series/`:**
  - `episodes.ts`: episode-from-path, release-name classification, a file list's episode map.
  - `versions.ts`: the default-version rule.
  - `nextUp.ts`: what Play plays.
- **`SeriesReleaseService` (`src/series/releases.ts`):**
  - Searches nCore's series categories and keeps the results in `series_releases`.
  - Downloads and parses `.torrent` files lazily, keeping them forever in `series_files`.
  - Answers "which versions contain S02E05".
- **`EpisodeProgressStore`** keeps progress per episode.
- **Playback manager:** a session can carry an `episode`. The server resolves its `fileIndex` from `series_files` (the Stage 2a engine plays it), and progress goes to the episode store. The manager looks up a release's `.torrent` URL through a composite of movie and series releases.
- **Shows API:** returns per-episode availability, progress and default version, a version-picker payload, and a watched toggle.
- **Web:**
  - The show page plays episodes.
  - The player gets an episode route, `/watch/show/:id/:season/:episode`. Without `?torrent` it plays the default version.

**Tech Stack:** Node ≥ 25 (native TS), Fastify 5, node:sqlite, parse-torrent 11 (already installed as a WebTorrent dependency; now a direct one), React 19 + React Router 7, Vitest.

**Spec:** `docs/superpowers/specs/2026-10-13-series-design.md`: §4 (data model), §5 (releases and packs), §7 (watched / next only as far as Play needs it), §8 (API), §9 (show page and player). Stage 3 adds the next-episode end card, "Continue watching" with episodes, and per-episode downloads.

## Global Constraints

- Erasable TypeScript only; `import type` for types; relative imports end in `.ts`.
- **Additive migration only** (the NAS database must keep working): new tables in a new `MIGRATIONS` entry. Movie tables are not touched.
- **Movies unchanged.** Every existing movie test keeps passing. A start without `episode` behaves exactly as before.
- **Episode pattern** (spec §3): `s(\d{1,2})[ ._-]?e(\d{1,3})|(\d{1,2})x(\d{2})`, case-insensitive. Match the file name first, then the full path. Only video files count. Skip paths containing `sample` and files under 50 MB. When two files map to one episode, keep the largest.
- **File lists:** one `.torrent` download per release, ever. Read lazily: the best **6** candidate releases when a season is opened, all candidates of that season when its version picker opens. Downloads run one at a time. A failed download is skipped and retried on the next request.
- **The file index must match the engine's.** `series_files.file_index` is the index in parse-torrent's `files` array, which WebTorrent uses unchanged for `torrent.files`.
- **Default version (spec §5), in this order:**
  1. The release this show was last watched from, if it contains the episode and is seeded.
  2. Seeded releases only: preferred language.
  3. Highest resolution within the max-resolution setting.
  4. Seeders.
  5. A pack over a single episode on a tie.
- **Watched** at 90 % (`WATCHED_RATIO`), as for movies.
- **Out of scope for 2b:** episode downloads/seeding (the Download buttons stay movie-only), the next-episode end card, the "Continue watching" row with episodes, and Torrents-page episode labels.
- After every task: `npm run typecheck` and `npx vitest run` pass. The real-WebTorrent tests (`tests/torrent/engine.test.ts`, `tests/torrent/multifile.test.ts`, `tests/playback/downloads.integration.test.ts`) can time out under full-suite load; if only those fail, re-run them alone.

## Review Focus

1. **A pack whose release name says nothing useful** (`Tronok.harca.COMPLETE`, a Hungarian title, or no season tag) must still be read for every season. Unknown seasons count as "all". Test: Task 3 `a release with no season in its name is a candidate for every season`.
2. **The same torrent listed again after a refresh** must keep its file list: no second `.torrent` download, and episodes stay available. Test: Task 3 `a refresh keeps file lists; no second .torrent download`.
3. **A `.torrent` download that fails** (nCore hiccup) must not mark the release as read and must not fail the season page. Test: Task 3 `a failed .torrent download is retried next time and does not throw`.
4. **An episode in no release, or only in unseeded ones** must be shown as unavailable with no default version. Starting it anyway must fail with 404, never play a wrong file. Tests: Task 3 `versions: unseeded releases are listed but the episode is not available` and Task 5 `an episode the release does not contain fails with 404`.
5. **Two episodes of one show must not share a resume position.** The movie `progress` table, keyed by TMDB id, must not be written for episodes. Test: Task 5 `episode progress goes to the episode store, never the movie table`.

---

### Task 1: Episode recognition and release classification

**Files:**
- Create: `src/series/episodes.ts`
- Test: `tests/series/episodes.test.ts` (uses `tests/fixtures/got-pack-files.json`)

**Interfaces:**
- Produces:
  - `episodeOf(path: string): { season: number; number: number } | null`
  - `type ReleaseKind = 'episode' | 'season' | 'multi'`
  - `classifyRelease(name: string): { kind: ReleaseKind; seasons: number[] | null }` (null = unknown, i.e. all seasons)
  - `interface EpisodeFile { fileIndex: number; season: number; number: number; size: number; path: string }`
  - `episodeFiles(files: { path: string; length: number }[]): EpisodeFile[]` (sorted by season, number)
  - `MIN_EPISODE_BYTES = 50 * 1024 * 1024`

- [ ] **Step 1: Write the failing test** — `tests/series/episodes.test.ts`:

```ts
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import { classifyRelease, episodeFiles, episodeOf } from '../../src/series/episodes.ts'

const got = JSON.parse(fs.readFileSync(new URL('../fixtures/got-pack-files.json', import.meta.url), 'utf8')) as { files: { path: string; length: number }[] }
const MB = 1024 * 1024

describe('episodeOf', () => {
  it.each([
    ['Game.of.Thrones.S06E10.720p.mkv', 6, 10],
    ['gameofthrones.s04.e01.720p.mkv', 4, 1],
    ['Show/S1E2.mkv', 1, 2],
    ['1x01.Kozeleg.a.tel.720p.BluRay.x264.ENG.DTS.HUN.DD5.1-FOX.mkv', 1, 1],
    ['The.Bear.s02_e07.mkv', 2, 7],
    ['Pack.S01-S08/Tronok.harca.S02/2x05.Harrenhal.mkv', 2, 5],
  ])('%s → S%iE%i', (p, s, e) => {
    expect(episodeOf(p)).toEqual({ season: s, number: e })
  })

  it('prefers the file name over folder names', () => {
    expect(episodeOf('Show.S01E01-E10/show.s01e07.mkv')).toEqual({ season: 1, number: 7 })
  })

  it('no episode: null', () => {
    expect(episodeOf('Show.S01/extras/making.of.mkv')).toBeNull()
    expect(episodeOf('Movie.2019.1080p.x264.mkv')).toBeNull()
  })
})

describe('classifyRelease', () => {
  it.each([
    ['Game.of.Thrones.S02E05.1080p.WEB-DL.x264-X', 'episode', [2]],
    ['Game.of.Thrones.S03.2160p.UHD.BluRay.x265-X', 'season', [3]],
    ['Game.of.Thrones.S01-S08.720p.BluRay.x264.HUN.ENG-MIXGROUP', 'multi', [1, 2, 3, 4, 5, 6, 7, 8]],
    ['Seinfeld.S01-03.DVDRip', 'multi', [1, 2, 3]],
    ['Game.of.Thrones.COMPLETE.SERIES.1080p.BluRay', 'multi', null],
    ['A.mackó.S01.HUN.WEB-DL.1080p', 'season', [1]],
    ['Tronok.harca.1080p.HUN', 'multi', null],
  ])('%s', (name, kind, seasons) => {
    expect(classifyRelease(name)).toEqual({ kind, seasons })
  })
})

describe('episodeFiles', () => {
  it('maps every episode of a real S01-S08 pack and skips samples and extras', () => {
    const eps = episodeFiles(got.files)
    expect(eps).toHaveLength(73)
    const count = (s: number) => eps.filter((e) => e.season === s).length
    expect([1, 2, 3, 4, 5, 6, 7, 8].map(count)).toEqual([10, 10, 10, 10, 10, 10, 7, 6])
    expect(eps.find((e) => e.season === 3 && e.number === 1)).toMatchObject({ fileIndex: 1, size: 2504130226 })
    expect(eps.find((e) => e.season === 1 && e.number === 1)).toMatchObject({ fileIndex: 61 })
    expect(eps.find((e) => e.season === 2 && e.number === 5)).toMatchObject({ fileIndex: 77 })
    expect(eps.some((e) => /sample/i.test(e.path))).toBe(false)
    expect(eps[0]).toMatchObject({ season: 1, number: 1 })
  })

  it('keeps the largest file when two map to one episode; ignores small files and non-video', () => {
    const eps = episodeFiles([
      { path: 'S/Show.S01E01.mkv', length: 900 * MB },
      { path: 'S/Show.S01E01.proper.mkv', length: 1200 * MB },
      { path: 'S/Show.S01E02.mkv', length: 10 * MB },
      { path: 'S/Show.S01E03.srt', length: 900 * MB },
    ])
    expect(eps).toEqual([{ fileIndex: 1, season: 1, number: 1, size: 1200 * MB, path: 'S/Show.S01E01.proper.mkv' }])
  })
})
```

Run: `npx vitest run tests/series/episodes.test.ts`. Expected: FAIL (module not found).

- [ ] **Step 2: Implement** `src/series/episodes.ts`:

```ts
import { isVideoFile } from '../torrent/engine.ts'

const EPISODE = /s(\d{1,2})[ ._-]?e(\d{1,3})|(\d{1,2})x(\d{2})/i
export const MIN_EPISODE_BYTES = 50 * 1024 * 1024

export type ReleaseKind = 'episode' | 'season' | 'multi'

export interface EpisodeFile {
  fileIndex: number
  season: number
  number: number
  size: number
  path: string
}

function match(s: string): { season: number; number: number } | null {
  const m = EPISODE.exec(s)
  if (!m) return null
  return { season: Number(m[1] ?? m[3]), number: Number(m[2] ?? m[4]) }
}

/** The episode a file path names: the file name first, then the folders (`Show.S02/2x05.mkv`). */
export function episodeOf(path: string): { season: number; number: number } | null {
  const name = path.slice(path.lastIndexOf('/') + 1)
  return match(name) ?? match(path)
}

/**
 * What a release name says about its seasons — only a hint for which file lists to read.
 * `S02E05` → one episode; `S03` → one season; `S01-S08` / `S01-03` → those seasons;
 * anything else (COMPLETE, no tag at all) → multi with unknown seasons (= all).
 */
export function classifyRelease(name: string): { kind: ReleaseKind; seasons: number[] | null } {
  const ep = /\bs(\d{1,2})[ ._-]?e\d{1,3}\b/i.exec(name)
  if (ep) return { kind: 'episode', seasons: [Number(ep[1])] }
  const span = /\bs(\d{1,2})[ ._]?-[ ._]?s?(\d{1,2})\b/i.exec(name)
  if (span) {
    const a = Number(span[1])
    const b = Number(span[2])
    if (b >= a) return { kind: 'multi', seasons: Array.from({ length: b - a + 1 }, (_, i) => a + i) }
  }
  const one = /\bs(\d{1,2})\b/i.exec(name)
  if (one) return { kind: 'season', seasons: [Number(one[1])] }
  return { kind: 'multi', seasons: null }
}

/** Episode → file map of a torrent's file list (index = position in `files`). */
export function episodeFiles(files: { path: string; length: number }[]): EpisodeFile[] {
  const best = new Map<string, EpisodeFile>()
  files.forEach((f, fileIndex) => {
    if (!isVideoFile(f.path) || /sample/i.test(f.path) || f.length < MIN_EPISODE_BYTES) return
    const ep = episodeOf(f.path)
    if (!ep) return
    const key = `${ep.season}x${ep.number}`
    const prev = best.get(key)
    if (!prev || f.length > prev.size) best.set(key, { fileIndex, season: ep.season, number: ep.number, size: f.length, path: f.path })
  })
  return [...best.values()].sort((a, b) => a.season - b.season || a.number - b.number)
}
```

- [ ] **Step 3: Verify** — Run: `npx vitest run tests/series && npm run typecheck`. Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add src/series/episodes.ts tests/series/episodes.test.ts
git commit -m "feat(series): episode recognition in file paths, release-name classification, pack episode map"
```

---

### Task 2: Series releases from nCore

**Files:**
- Modify: `src/ncore/types.ts`, `src/ncore/client.ts`, `src/db/index.ts`, `tests/db/index.test.ts`
- Create: `src/series/releases.ts`
- Test: `tests/series/releases.test.ts`

**Interfaces:**
- Consumes: Task 1 `classifyRelease`, `ReleaseKind`
- Produces:
  - `NCORE_SERIES_CATEGORIES = ['hdser_hun', 'hdser', 'xvidser_hun', 'xvidser'] as const`
  - `NcoreClient.search(query, by, categories: readonly string[] = NCORE_MOVIE_CATEGORIES)`
  - Migration 7: tables `series_releases`, `series_fetch`, `series_files`, `episode_progress`
  - `interface ShowRef { id: number; imdbId: string | null; title: string; originalTitle: string }`
  - `interface SeriesRelease { release: Release; kind: ReleaseKind; seasons: number[] | null }`
  - `class SeriesReleaseService` with `constructor(opts: { db: Db; ncore: Pick<NcoreClient, 'search' | 'downloadTorrent'>; parseFiles?: (torrent: Buffer) => Promise<{ path: string; length: number }[]>; now?: () => number })` and:
    - `refresh(show: ShowRef): Promise<SeriesRelease[]>`
    - `refreshIfStale(show: ShowRef, maxAgeMs?: number): Promise<void>`
    - `cached(showId: number): SeriesRelease[]`
    - `downloadUrl(torrentId: string): string | null`
    - `find(torrentId: string): { showId: number; release: Release } | null`

- [ ] **Step 1: Failing tests.**

In `tests/db/index.test.ts`, change the `user_version` expectation from `6` to `7`, and add to the table-list expectations of the same test (follow its existing style) `series_releases`, `series_fetch`, `series_files`, `episode_progress`.

`tests/series/releases.test.ts`:

```ts
import { describe, it, expect, vi } from 'vitest'
import { openDb } from '../../src/db/index.ts'
import { SeriesReleaseService } from '../../src/series/releases.ts'
import type { NcoreResult } from '../../src/ncore/types.ts'
import { NCORE_SERIES_CATEGORIES } from '../../src/ncore/types.ts'

export const got = { id: 1399, imdbId: 'tt0944947', title: 'Trónok harca', originalTitle: 'Game of Thrones' }

export function res(id: string, name: string, seeders = 10, category = 'hdser', imdb: string | false = 'tt0944947'): NcoreResult {
  return {
    torrent_id: id, category, release_name: name, details_url: `https://ncore.pro/torrents.php?action=details&id=${id}`,
    download_url: `https://ncore.pro/torrents.php?action=download&id=${id}&key=secret`, freeleech: false,
    imdb_id: imdb, imdb_rating: '9.2', size: '1000', type: 'hdser', leechers: '1', seeders: String(seeders),
  }
}

describe('SeriesReleaseService', () => {
  it('refresh searches the series categories by IMDb id and stores classified releases', async () => {
    const db = openDb(':memory:')
    const search = vi.fn(async () => [res('1', 'Game.of.Thrones.S01-S08.720p.BluRay.x264.HUN.ENG-MIXGROUP', 50, 'hdser_hun'), res('2', 'Game.of.Thrones.S02E05.1080p.WEB-DL.x264-X')])
    const svc = new SeriesReleaseService({ db, ncore: { search, downloadTorrent: vi.fn() }, now: () => 7 })
    const out = await svc.refresh(got)
    expect(search).toHaveBeenCalledWith('tt0944947', 'imdb', NCORE_SERIES_CATEGORIES)
    expect(out.map((r) => [r.release.torrentId, r.kind, r.seasons])).toEqual([['1', 'multi', [1, 2, 3, 4, 5, 6, 7, 8]], ['2', 'episode', [2]]])
    expect(out[0].release.lang).toBe('hu')
    expect(svc.cached(1399)).toHaveLength(2)
    expect(svc.downloadUrl('2')).toContain('action=download&id=2')
    expect(svc.find('1')).toMatchObject({ showId: 1399, release: { torrentId: '1' } })
    expect(svc.find('nope')).toBeNull()
  })

  it('falls back to a name search, keeping only releases of this show', async () => {
    const db = openDb(':memory:')
    const search = vi.fn(async (_q: string, by: string) => (by === 'imdb' ? [] : [
      res('3', 'Game.of.Thrones.S03.1080p', 5, 'hdser', false),
      res('4', 'Game.of.Thrones.Conquest.and.Rebellion.2017.1080p', 5, 'hdser', 'tt7937220'),
      res('5', 'House.of.the.Dragon.S01.1080p', 5, 'hdser', false),
    ]))
    const svc = new SeriesReleaseService({ db, ncore: { search, downloadTorrent: vi.fn() } })
    const out = await svc.refresh(got)
    expect(search).toHaveBeenNthCalledWith(2, 'Game of Thrones', 'name', NCORE_SERIES_CATEGORIES)
    expect(out.map((r) => r.release.torrentId)).toEqual(['3'])
  })

  it('a refresh replaces the show\'s release list; refreshIfStale only searches when stale', async () => {
    const db = openDb(':memory:')
    let now = 1000
    let results = [res('1', 'Game.of.Thrones.S01.720p'), res('2', 'Game.of.Thrones.S02.720p')]
    const search = vi.fn(async () => results)
    const svc = new SeriesReleaseService({ db, ncore: { search, downloadTorrent: vi.fn() }, now: () => now })
    await svc.refreshIfStale(got, 60_000)
    results = [res('2', 'Game.of.Thrones.S02.720p', 99)]
    now += 30_000
    await svc.refreshIfStale(got, 60_000)
    expect(search).toHaveBeenCalledTimes(1)
    now += 60_000
    await svc.refreshIfStale(got, 60_000)
    expect(svc.cached(1399).map((r) => [r.release.torrentId, r.release.seeders])).toEqual([['2', 99]])
  })
})
```

Run: `npx vitest run tests/series/releases.test.ts tests/db`. Expected: FAIL.

- [ ] **Step 2: nCore categories.**
- `src/ncore/types.ts`: after `NCORE_MOVIE_CATEGORIES` add

  ```ts
  export const NCORE_SERIES_CATEGORIES = ['hdser_hun', 'hdser', 'xvidser_hun', 'xvidser'] as const
  ```

- `src/ncore/client.ts`: `search(query: string, by: 'imdb' | 'name', categories: readonly string[] = NCORE_MOVIE_CATEGORIES)`, and use `kivalasztott_tipus: categories.join(',')`.

`toRelease` already maps `*_hun` categories to `hu`.

- [ ] **Step 3: Migration** — append to `MIGRATIONS` in `src/db/index.ts`:

```ts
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
```

- [ ] **Step 4: Implement** `src/series/releases.ts` (file lists come in Task 3):

```ts
import type { Db } from '../db/index.ts'
import type { NcoreClient } from '../ncore/client.ts'
import { toRelease } from '../ncore/releaseParser.ts'
import { NCORE_SERIES_CATEGORIES } from '../ncore/types.ts'
import type { NcoreResult, Release } from '../ncore/types.ts'
import { classifyRelease } from './episodes.ts'
import type { ReleaseKind } from './episodes.ts'

export interface ShowRef {
  id: number
  imdbId: string | null
  title: string
  originalTitle: string
}

export interface SeriesRelease {
  release: Release
  kind: ReleaseKind
  /** Seasons the name claims; null = unknown (all). */
  seasons: number[] | null
}

export interface SeriesReleaseOptions {
  db: Db
  ncore: Pick<NcoreClient, 'search' | 'downloadTorrent'>
  /** A .torrent's file list in torrent order (default: parse-torrent). */
  parseFiles?: (torrent: Buffer) => Promise<{ path: string; length: number }[]>
  now?: () => number
}

interface Row {
  json: string
  kind: ReleaseKind
  seasons: string | null
}

const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim()

/** A name-search hit belongs to the show when it starts with its (original or local) title. */
function sameShow(r: NcoreResult, show: ShowRef): boolean {
  if (show.imdbId && r.imdb_id) return r.imdb_id === show.imdbId
  const name = norm(r.release_name)
  return [show.originalTitle, show.title].some((t) => {
    const title = norm(t)
    return title.length > 0 && (name === title || name.startsWith(`${title} `))
  })
}

const toSeries = (row: Row): SeriesRelease => ({ release: JSON.parse(row.json) as Release, kind: row.kind, seasons: row.seasons ? (JSON.parse(row.seasons) as number[]) : null })

export class SeriesReleaseService {
  protected readonly db: Db
  protected readonly ncore: Pick<NcoreClient, 'search' | 'downloadTorrent'>
  protected readonly now: () => number
  protected readonly parseFiles: (torrent: Buffer) => Promise<{ path: string; length: number }[]>

  constructor(opts: SeriesReleaseOptions) {
    this.db = opts.db
    this.ncore = opts.ncore
    this.now = opts.now ?? Date.now
    this.parseFiles = opts.parseFiles ?? parseTorrentFiles
  }

  /** Searches nCore's series categories (IMDb id, else the name) and replaces the show's list. */
  async refresh(show: ShowRef): Promise<SeriesRelease[]> {
    let raw: NcoreResult[] = show.imdbId ? await this.ncore.search(show.imdbId, 'imdb', NCORE_SERIES_CATEGORIES) : []
    if (raw.length === 0) {
      const byName = await this.ncore.search(show.originalTitle || show.title, 'name', NCORE_SERIES_CATEGORIES)
      raw = byName.filter((r) => sameShow(r, show))
    }
    const now = this.now()
    this.db.exec('BEGIN')
    try {
      const ids = raw.map((r) => String(r.torrent_id))
      const keep = new Set(ids)
      const old = this.db.prepare('SELECT torrent_id FROM series_releases WHERE show_id = ?').all(show.id) as { torrent_id: string }[]
      const del = this.db.prepare('DELETE FROM series_releases WHERE torrent_id = ?')
      for (const o of old) if (!keep.has(o.torrent_id)) del.run(o.torrent_id)
      // Upsert: files_checked_at (the file list already read) survives a refresh.
      const upsert = this.db.prepare(
        `INSERT INTO series_releases (torrent_id, show_id, json, download_url, kind, seasons, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(torrent_id) DO UPDATE SET show_id = excluded.show_id, json = excluded.json, download_url = excluded.download_url,
           kind = excluded.kind, seasons = excluded.seasons, fetched_at = excluded.fetched_at`,
      )
      for (const r of raw) {
        const release = toRelease(r)
        const c = classifyRelease(r.release_name)
        upsert.run(release.torrentId, show.id, JSON.stringify(release), r.download_url, c.kind, c.seasons ? JSON.stringify(c.seasons) : null, now)
      }
      this.db.prepare('INSERT INTO series_fetch (show_id, fetched_at) VALUES (?, ?) ON CONFLICT(show_id) DO UPDATE SET fetched_at = excluded.fetched_at').run(show.id, now)
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
    return this.cached(show.id)
  }

  /** Refreshes when the show was never searched or its list is older than `maxAgeMs` (default 30 min). */
  async refreshIfStale(show: ShowRef, maxAgeMs = 30 * 60_000): Promise<void> {
    const row = this.db.prepare('SELECT fetched_at FROM series_fetch WHERE show_id = ?').get(show.id) as { fetched_at: number } | undefined
    if (row && this.now() - row.fetched_at < maxAgeMs) return
    await this.refresh(show)
  }

  cached(showId: number): SeriesRelease[] {
    const rows = this.db.prepare('SELECT json, kind, seasons FROM series_releases WHERE show_id = ? ORDER BY rowid').all(showId) as unknown as Row[]
    return rows.map(toSeries)
  }

  downloadUrl(torrentId: string): string | null {
    const row = this.db.prepare('SELECT download_url FROM series_releases WHERE torrent_id = ?').get(torrentId) as { download_url: string } | undefined
    return row?.download_url ?? null
  }

  find(torrentId: string): { showId: number; release: Release } | null {
    const row = this.db.prepare('SELECT show_id, json FROM series_releases WHERE torrent_id = ?').get(torrentId) as { show_id: number; json: string } | undefined
    return row ? { showId: row.show_id, release: JSON.parse(row.json) as Release } : null
  }
}

/** parse-torrent's file list (torrent order — the order WebTorrent's `torrent.files` keeps). */
async function parseTorrentFiles(torrent: Buffer): Promise<{ path: string; length: number }[]> {
  const { default: parseTorrent } = await import('parse-torrent')
  const parsed = (await parseTorrent(torrent)) as { files?: { path: string; length: number }[] }
  return (parsed.files ?? []).map((f) => ({ path: f.path.replaceAll('\\', '/'), length: f.length }))
}
```

Also run `npm install parse-torrent@^11.0.24`, so the dependency is declared directly. It is already in `node_modules` through WebTorrent. If TypeScript reports no declaration for `parse-torrent`, add `src/types/parse-torrent.d.ts` with `declare module 'parse-torrent' { const parseTorrent: (input: Buffer) => Promise<unknown>; export default parseTorrent }`, unless the repo already has a declaration folder for untyped modules (`grep -rn "declare module" src`). In that case add it there.

- [ ] **Step 5: Verify** — Run: `npx vitest run tests/series tests/db tests/ncore tests/library && npm run typecheck`. Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/ncore src/db/index.ts src/series/releases.ts tests/series/releases.test.ts tests/db/index.test.ts package.json package-lock.json src/types 2>/dev/null; git add -u
git commit -m "feat(series): nCore series releases per show (IMDb, then name), additive series tables"
```

---

### Task 3: Pack file lists, episode versions and the default version

**Files:**
- Create: `src/series/versions.ts`
- Modify: `src/series/releases.ts`
- Test: `tests/series/versions.test.ts`, `tests/series/fileLists.test.ts`

**Interfaces:**
- Consumes: Task 1 `episodeFiles`, Task 2 `SeriesReleaseService`, `res`/`got` helpers from `tests/series/releases.test.ts`. Move these helpers to `tests/helpers/series.ts` and import them from both test files: Vitest would re-register an imported test file's tests.
- Produces:
  - `interface EpisodeVersion { release: Release; kind: ReleaseKind; fileIndex: number; sizeBytes: number }`
  - `pickEpisodeVersion(versions: EpisodeVersion[], prefs: RankPrefs, lastTorrentId?: string | null): EpisodeVersion | null` (in `versions.ts`)
  - `rankCandidates(rs: SeriesRelease[], prefs: RankPrefs): SeriesRelease[]` (in `versions.ts`): seeded first, then the same order
  - `SeriesReleaseService` methods:
    - `readFiles(torrentId): Promise<boolean>` (true once the file list is known)
    - `prepareSeason(showId, season, prefs, limit = 6): Promise<void>`
    - `versions(showId, season, number): EpisodeVersion[]`
    - `seasonVersions(showId, season): Map<number, EpisodeVersion[]>`
    - `fileFor(torrentId, season, number): number | null`
    - `candidates(showId, season): SeriesRelease[]` (releases whose name hint covers the season)

- [ ] **Step 1: Failing tests.** Move `res`/`got` out of `tests/series/releases.test.ts` into `tests/helpers/series.ts` (export them; `releases.test.ts` imports them).

`tests/series/versions.test.ts`:

```ts
import { describe, it, expect } from 'vitest'
import { pickEpisodeVersion } from '../../src/series/versions.ts'
import type { EpisodeVersion } from '../../src/series/versions.ts'
import { toRelease } from '../../src/ncore/releaseParser.ts'
import { res } from '../helpers/series.ts'

const prefs = { lang: 'hu' as const, maxResolution: '1080p' as const, showAll: false }
const v = (id: string, name: string, seeders: number, kind: EpisodeVersion['kind'], category = 'hdser'): EpisodeVersion =>
  ({ release: toRelease(res(id, name, seeders, category)), kind, fileIndex: 0, sizeBytes: 1 })

describe('pickEpisodeVersion', () => {
  it('language, then resolution within the max, then seeders', () => {
    const vs = [
      v('a', 'Show.S01E01.2160p', 90, 'episode', 'hdser_hun'),
      v('b', 'Show.S01.1080p', 5, 'season', 'hdser_hun'),
      v('c', 'Show.S01.1080p', 80, 'season'),
      v('d', 'Show.S01.720p', 50, 'season', 'hdser_hun'),
    ]
    expect(pickEpisodeVersion(vs, prefs)?.release.torrentId).toBe('b')
  })

  it('a pack wins a tie over a single episode', () => {
    expect(pickEpisodeVersion([v('e', 'Show.S01E01.1080p', 10, 'episode'), v('p', 'Show.S01.1080p', 10, 'season')], prefs)?.release.torrentId).toBe('p')
  })

  it('the release the show was last watched from comes first when seeded and containing the episode', () => {
    const vs = [v('best', 'Show.S01.1080p', 99, 'season', 'hdser_hun'), v('last', 'Show.S01-S03.720p', 3, 'multi')]
    expect(pickEpisodeVersion(vs, prefs, 'last')?.release.torrentId).toBe('last')
    expect(pickEpisodeVersion([vs[0], v('last', 'Show.S01-S03.720p', 0, 'multi')], prefs, 'last')?.release.torrentId).toBe('best')
  })

  it('no seeded version: null', () => {
    expect(pickEpisodeVersion([v('x', 'Show.S01.1080p', 0, 'season')], prefs)).toBeNull()
  })
})
```

`tests/series/fileLists.test.ts`:

```ts
import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import { openDb } from '../../src/db/index.ts'
import { SeriesReleaseService } from '../../src/series/releases.ts'
import { got, res } from '../helpers/series.ts'

const pack = JSON.parse(fs.readFileSync(new URL('../fixtures/got-pack-files.json', import.meta.url), 'utf8')) as { files: { path: string; length: number }[] }
const prefs = { lang: 'hu' as const, maxResolution: '1080p' as const, showAll: false }
const GB = 1024 ** 3

function setup(results = [
  res('1', 'Game.of.Thrones.S01-S08.720p.BluRay.x264.HUN.ENG-MIXGROUP', 50, 'hdser_hun'),
  res('2', 'Game.of.Thrones.S02E05.1080p.WEB-DL.x264-X', 9),
  res('3', 'Game.of.Thrones.S03.1080p.BluRay.x264-Y', 0),
]) {
  const db = openDb(':memory:')
  const files: Record<string, { path: string; length: number }[]> = {
    '1': pack.files,
    '2': [{ path: 'Game.of.Thrones.S02E05.1080p.WEB-DL.x264-X.mkv', length: 2 * GB }, { path: 'Game.of.Thrones.S02E05.nfo', length: 100 }],
    '3': [{ path: 'S03/Game.of.Thrones.S03E01.mkv', length: 3 * GB }],
  }
  const downloadTorrent = vi.fn(async (url: string) => Buffer.from(/id=(\d+)/.exec(url)![1]))
  const parseFiles = vi.fn(async (buf: Buffer) => files[buf.toString()])
  const svc = new SeriesReleaseService({ db, ncore: { search: vi.fn(async () => results), downloadTorrent }, parseFiles, now: () => 5 })
  return { db, svc, downloadTorrent, parseFiles }
}

describe('pack file lists', () => {
  it('prepareSeason reads the file lists of the season\'s candidates and maps episodes to files', async () => {
    const { svc, downloadTorrent } = setup()
    await svc.refresh(got)
    await svc.prepareSeason(1399, 2, prefs)
    expect(downloadTorrent).toHaveBeenCalledTimes(2) // pack + the S02E05 release; the S03 pack does not cover season 2
    expect(svc.fileFor('1', 2, 5)).toBe(77)
    expect(svc.fileFor('2', 2, 5)).toBe(0)
    expect(svc.fileFor('1', 9, 1)).toBeNull()
    const vs = svc.versions(1399, 2, 5)
    expect(vs.map((x) => [x.release.torrentId, x.fileIndex, x.kind])).toEqual([['1', 77, 'multi'], ['2', 0, 'episode']])
    expect(vs[0].sizeBytes).toBe(2501034037)
    expect(svc.seasonVersions(1399, 2).get(1)?.map((x) => x.release.torrentId)).toEqual(['1'])
  })

  it('a refresh keeps file lists; no second .torrent download', async () => {
    const { svc, downloadTorrent } = setup()
    await svc.refresh(got)
    await svc.prepareSeason(1399, 2, prefs)
    await svc.refresh(got)
    await svc.prepareSeason(1399, 2, prefs)
    expect(downloadTorrent).toHaveBeenCalledTimes(2)
    expect(svc.versions(1399, 2, 5)).toHaveLength(2)
  })

  it('a release with no season in its name is a candidate for every season', async () => {
    const { svc } = setup([res('1', 'Tronok.harca.COMPLETE.720p.HUN', 50, 'hdser_hun')])
    await svc.refresh(got)
    expect(svc.candidates(1399, 7).map((r) => r.release.torrentId)).toEqual(['1'])
    await svc.prepareSeason(1399, 7, prefs)
    expect(svc.versions(1399, 7, 7)).toHaveLength(1)
  })

  it('a failed .torrent download is retried next time and does not throw', async () => {
    const { svc, downloadTorrent } = setup()
    await svc.refresh(got)
    downloadTorrent.mockRejectedValueOnce(new Error('nCore request failed: HTTP 502'))
    await expect(svc.prepareSeason(1399, 2, prefs)).resolves.toBeUndefined()
    const after1 = downloadTorrent.mock.calls.length
    await svc.prepareSeason(1399, 2, prefs)
    expect(downloadTorrent.mock.calls.length).toBe(after1 + 1) // only the failed one again
    expect(svc.versions(1399, 2, 5)).toHaveLength(2)
  })

  it('versions: unseeded releases are listed but the episode is not available', async () => {
    const { svc } = setup()
    await svc.refresh(got)
    await svc.readFiles('3')
    const vs = svc.versions(1399, 3, 1).filter((x) => x.release.torrentId === '3')
    expect(vs).toHaveLength(1)
    expect(vs[0].release.seeders).toBe(0)
  })

  it('prepareSeason reads at most `limit` unread candidates, best first', async () => {
    const many = Array.from({ length: 8 }, (_, i) => res(String(10 + i), `Game.of.Thrones.S02.720p.R${i}`, 10 + i))
    const { svc, downloadTorrent } = setup(many)
    await svc.refresh(got)
    await svc.prepareSeason(1399, 2, prefs, 6)
    expect(downloadTorrent).toHaveBeenCalledTimes(6)
    expect(downloadTorrent.mock.calls.map((c) => /id=(\d+)/.exec(c[0] as string)![1])).toEqual(['17', '16', '15', '14', '13', '12'])
  })
})
```

The fixture files are mapped through the `files` record: unknown ids return `undefined`. Release '3'''s file list is read directly with `readFiles` in the unavailable test.

Run: `npx vitest run tests/series`. Expected: FAIL.

- [ ] **Step 2: Implement** `src/series/versions.ts`:

```ts
import { matchesLang, RESOLUTION_ORDER, visibleReleases } from '../ncore/ranking.ts'
import type { RankPrefs } from '../ncore/ranking.ts'
import type { Release, Resolution } from '../ncore/types.ts'
import type { ReleaseKind } from './episodes.ts'
import type { SeriesRelease } from './releases.ts'

export interface EpisodeVersion {
  release: Release
  kind: ReleaseKind
  fileIndex: number
  /** The episode file's size (not the whole pack's). */
  sizeBytes: number
}

const resRank = (r: Resolution) => RESOLUTION_ORDER.indexOf(r)

/** Language, then the highest resolution within the max, then seeders (seeded releases only). */
function compare(prefs: RankPrefs) {
  return (a: Release, b: Release) =>
    Number(matchesLang(b, prefs.lang)) - Number(matchesLang(a, prefs.lang)) ||
    resRank(a.parsed.resolution) - resRank(b.parsed.resolution) ||
    b.seeders - a.seeders
}

function withinMax<T>(items: T[], release: (t: T) => Release, prefs: RankPrefs): T[] {
  const ok = items.filter((t) => resRank(release(t).parsed.resolution) >= resRank(prefs.maxResolution))
  return ok.length > 0 ? ok : items
}

/** The version an episode plays by default (spec §5); null when no seeded release contains it. */
export function pickEpisodeVersion(versions: EpisodeVersion[], prefs: RankPrefs, lastTorrentId?: string | null): EpisodeVersion | null {
  const visible = new Set(visibleReleases(versions.map((v) => v.release), false))
  const seeded = versions.filter((v) => v.release.seeders > 0 && visible.has(v.release))
  if (seeded.length === 0) return null
  const last = lastTorrentId ? seeded.find((v) => v.release.torrentId === lastTorrentId) : undefined
  if (last) return last
  const cmp = compare(prefs)
  return [...withinMax(seeded, (v) => v.release, prefs)].sort((a, b) => cmp(a.release, b.release) || Number(a.kind === 'episode') - Number(b.kind === 'episode'))[0]
}

/** File-list reading order for a season: seeded first, then the default ranking. */
export function rankCandidates(rs: SeriesRelease[], prefs: RankPrefs): SeriesRelease[] {
  const cmp = compare(prefs)
  return [...rs].sort((a, b) => Number(b.release.seeders > 0) - Number(a.release.seeders > 0) || cmp(a.release, b.release))
}
```

(Within `rankCandidates` the max-resolution filter does not apply: an over-max pack still gets read, after the others.)

In `src/series/releases.ts` add (imports: `episodeFiles`, `rankCandidates`, `EpisodeVersion`, `RankPrefs`):

```ts
  /** Releases whose name hint covers `season` (unknown seasons = all). */
  candidates(showId: number, season: number): SeriesRelease[] {
    return this.cached(showId).filter((r) => r.seasons === null || r.seasons.includes(season))
  }

  /**
   * Reads a release's file list once (downloads its .torrent from nCore — not a tracker
   * download) and stores its episode → file map. A failure leaves it unread (retried next time).
   */
  async readFiles(torrentId: string): Promise<boolean> {
    const row = this.db.prepare('SELECT download_url, files_checked_at FROM series_releases WHERE torrent_id = ?').get(torrentId) as { download_url: string; files_checked_at: number | null } | undefined
    if (!row) return false
    if (row.files_checked_at !== null) return true
    let files: { path: string; length: number }[]
    try {
      files = await this.parseFiles(await this.ncore.downloadTorrent(row.download_url))
    } catch {
      return false
    }
    const eps = episodeFiles(files ?? [])
    this.db.exec('BEGIN')
    try {
      this.db.prepare('DELETE FROM series_files WHERE torrent_id = ?').run(torrentId)
      const ins = this.db.prepare('INSERT INTO series_files (torrent_id, file_index, season, number, size, path) VALUES (?, ?, ?, ?, ?, ?)')
      for (const e of eps) ins.run(torrentId, e.fileIndex, e.season, e.number, e.size, e.path)
      this.db.prepare('UPDATE series_releases SET files_checked_at = ? WHERE torrent_id = ?').run(this.now(), torrentId)
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
    return true
  }

  /** Reads the file lists of the season's best `limit` unread candidates, one at a time. */
  async prepareSeason(showId: number, season: number, prefs: RankPrefs, limit = 6): Promise<void> {
    const read = new Set((this.db.prepare('SELECT torrent_id FROM series_releases WHERE show_id = ? AND files_checked_at IS NOT NULL').all(showId) as { torrent_id: string }[]).map((r) => r.torrent_id))
    const todo = rankCandidates(this.candidates(showId, season), prefs).filter((r) => !read.has(r.release.torrentId)).slice(0, limit)
    for (const r of todo) await this.readFiles(r.release.torrentId)
  }

  /** Every release of the show whose file list has this episode (seeded or not), in list order. */
  versions(showId: number, season: number, number: number): EpisodeVersion[] {
    return this.seasonVersions(showId, season).get(number) ?? []
  }

  /** Episode number → its versions, for one season. */
  seasonVersions(showId: number, season: number): Map<number, EpisodeVersion[]> {
    const rows = this.db.prepare(
      `SELECT f.number, f.file_index, f.size, r.json, r.kind, r.seasons FROM series_files f JOIN series_releases r ON r.torrent_id = f.torrent_id
       WHERE r.show_id = ? AND f.season = ? ORDER BY r.rowid, f.number`,
    ).all(showId, season) as unknown as (Row & { number: number; file_index: number; size: number })[]
    const out = new Map<number, EpisodeVersion[]>()
    for (const row of rows) {
      const s = toSeries(row)
      const list = out.get(row.number) ?? []
      list.push({ release: s.release, kind: s.kind, fileIndex: row.file_index, sizeBytes: row.size })
      out.set(row.number, list)
    }
    return out
  }

  /** The file of (season, number) in a release, or null. */
  fileFor(torrentId: string, season: number, number: number): number | null {
    const row = this.db.prepare('SELECT file_index FROM series_files WHERE torrent_id = ? AND season = ? AND number = ?').get(torrentId, season, number) as { file_index: number } | undefined
    return row?.file_index ?? null
  }
```

- [ ] **Step 3: Verify** — Run: `npx vitest run tests/series && npm run typecheck`. Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add src/series tests/series tests/helpers/series.ts
git commit -m "feat(series): pack file lists read lazily and kept, episode versions, default version rule"
```

---

### Task 4: Episode progress and "next up"

**Files:**
- Create: `src/series/progress.ts`, `src/series/nextUp.ts`
- Test: `tests/series/progress.test.ts`

**Interfaces:**
- Produces:
  - `interface EpisodeKey { showId: number; season: number; number: number }`
  - `interface EpisodeProgress extends EpisodeKey { torrentId: string | null; fileIndex: number | null; position: number; duration: number; watched: boolean; updatedAt: number }`
  - `class EpisodeProgressStore(db, now?)`:
    - `get(key)`
    - `save(p: EpisodeKey & { torrentId?: string | null; fileIndex?: number | null; position: number; duration: number })`
    - `setWatched(key, watched)`
    - `forSeason(showId, season): Map<number, EpisodeProgress>`
    - `forShow(showId): EpisodeProgress[]` (newest first)
    - `watchedCounts(showId): Map<number, number>` (season → watched episodes)
  - `nextUp(history: EpisodeProgress[], seasons: { number: number; episodeCount: number }[]): { season: number; number: number; position: number } | null` (in `nextUp.ts`, pure)

- [ ] **Step 1: Failing tests** — `tests/series/progress.test.ts`:

```ts
import { describe, it, expect } from 'vitest'
import { openDb } from '../../src/db/index.ts'
import { EpisodeProgressStore } from '../../src/series/progress.ts'
import type { EpisodeProgress } from '../../src/series/progress.ts'
import { nextUp } from '../../src/series/nextUp.ts'

const key = { showId: 1399, season: 2, number: 5 }

describe('EpisodeProgressStore', () => {
  it('saves per episode; watched at 90 %, sticky; per season and per show', () => {
    let now = 1
    const store = new EpisodeProgressStore(openDb(':memory:'), () => now++)
    store.save({ ...key, torrentId: '1', fileIndex: 77, position: 600, duration: 3000 })
    store.save({ showId: 1399, season: 2, number: 6, position: 2900, duration: 3000 })
    store.save({ showId: 1399, season: 2, number: 6, position: 10, duration: 3000 })
    store.save({ showId: 82856, season: 1, number: 1, position: 5, duration: 100 })
    expect(store.get(key)).toMatchObject({ position: 600, watched: false, torrentId: '1', fileIndex: 77 })
    expect(store.get({ ...key, number: 6 })).toMatchObject({ position: 10, watched: true })
    expect([...store.forSeason(1399, 2).keys()].sort()).toEqual([5, 6])
    expect(store.forShow(1399).map((p) => p.number)).toEqual([6, 5])
    expect(store.watchedCounts(1399)).toEqual(new Map([[2, 1]]))
    store.setWatched(key, true)
    expect(store.get(key)?.watched).toBe(true)
    store.setWatched(key, false)
    expect(store.get(key)).toMatchObject({ watched: false, position: 0 })
    expect(store.get({ ...key, number: 9 })).toBeNull()
  })
})

const p = (season: number, number: number, position: number, watched: boolean, updatedAt: number): EpisodeProgress =>
  ({ showId: 1, season, number, torrentId: null, fileIndex: null, position, duration: 3000, watched, updatedAt })
const seasons = [{ number: 1, episodeCount: 3 }, { number: 2, episodeCount: 2 }, { number: 0, episodeCount: 4 }]

describe('nextUp', () => {
  it('nothing watched: the first episode of the first regular season', () => {
    expect(nextUp([], seasons)).toEqual({ season: 1, number: 1, position: 0 })
  })
  it('the latest episode, unfinished: resume it', () => {
    expect(nextUp([p(1, 2, 700, false, 9), p(1, 1, 3000, true, 5)], seasons)).toEqual({ season: 1, number: 2, position: 700 })
  })
  it('the latest one finished: the next one, across a season boundary', () => {
    expect(nextUp([p(1, 2, 3000, true, 9)], seasons)).toEqual({ season: 1, number: 3, position: 0 })
    expect(nextUp([p(1, 3, 3000, true, 9)], seasons)).toEqual({ season: 2, number: 1, position: 0 })
  })
  it('the last episode finished: null', () => {
    expect(nextUp([p(2, 2, 3000, true, 9)], seasons)).toBeNull()
  })
  it('a just-started episode (< 60 s) counts as not started: plays from 0', () => {
    expect(nextUp([p(1, 2, 20, false, 9)], seasons)).toEqual({ season: 1, number: 2, position: 0 })
  })
})
```

Run: `npx vitest run tests/series/progress.test.ts`. Expected: FAIL.

- [ ] **Step 2: Implement** `src/series/progress.ts`:

```ts
import type { Db } from '../db/index.ts'
import { WATCHED_RATIO } from '../library/progress.ts'

export interface EpisodeKey {
  showId: number
  season: number
  number: number
}

export interface EpisodeProgress extends EpisodeKey {
  torrentId: string | null
  fileIndex: number | null
  position: number
  duration: number
  watched: boolean
  updatedAt: number
}

interface Row {
  show_id: number
  season: number
  number: number
  torrent_id: string | null
  file_index: number | null
  position_s: number
  duration_s: number
  watched: number
  updated_at: number
}

const toProgress = (r: Row): EpisodeProgress => ({
  showId: r.show_id, season: r.season, number: r.number, torrentId: r.torrent_id, fileIndex: r.file_index,
  position: r.position_s, duration: r.duration_s, watched: r.watched === 1, updatedAt: r.updated_at,
})

/** Per-episode progress (spec §4); movies keep the `progress` table. */
export class EpisodeProgressStore {
  private readonly db: Db
  private readonly now: () => number

  constructor(db: Db, now: () => number = Date.now) {
    this.db = db
    this.now = now
  }

  get(k: EpisodeKey): EpisodeProgress | null {
    const row = this.db.prepare('SELECT * FROM episode_progress WHERE show_id = ? AND season = ? AND number = ?').get(k.showId, k.season, k.number) as Row | undefined
    return row ? toProgress(row) : null
  }

  save(p: EpisodeKey & { torrentId?: string | null; fileIndex?: number | null; position: number; duration: number }): EpisodeProgress {
    const prev = this.get(p)
    const watched = (prev?.watched ?? false) || (p.duration > 0 && p.position >= p.duration * WATCHED_RATIO)
    this.write({ ...p, torrentId: p.torrentId ?? prev?.torrentId ?? null, fileIndex: p.fileIndex ?? prev?.fileIndex ?? null, watched, updatedAt: this.now() })
    return this.get(p)!
  }

  setWatched(k: EpisodeKey, watched: boolean): EpisodeProgress {
    const prev = this.get(k)
    this.write({
      ...k, torrentId: prev?.torrentId ?? null, fileIndex: prev?.fileIndex ?? null,
      position: watched ? (prev?.position ?? 0) : 0, duration: prev?.duration ?? 0, watched, updatedAt: this.now(),
    })
    return this.get(k)!
  }

  forSeason(showId: number, season: number): Map<number, EpisodeProgress> {
    const rows = this.db.prepare('SELECT * FROM episode_progress WHERE show_id = ? AND season = ?').all(showId, season) as unknown as Row[]
    return new Map(rows.map((r) => [r.number, toProgress(r)]))
  }

  /** Newest first. */
  forShow(showId: number): EpisodeProgress[] {
    const rows = this.db.prepare('SELECT * FROM episode_progress WHERE show_id = ? ORDER BY updated_at DESC').all(showId) as unknown as Row[]
    return rows.map(toProgress)
  }

  /** Season → number of watched episodes. */
  watchedCounts(showId: number): Map<number, number> {
    const rows = this.db.prepare('SELECT season, COUNT(*) AS n FROM episode_progress WHERE show_id = ? AND watched = 1 GROUP BY season').all(showId) as { season: number; n: number }[]
    return new Map(rows.map((r) => [r.season, r.n]))
  }

  private write(p: EpisodeProgress): void {
    this.db.prepare(
      `INSERT INTO episode_progress (show_id, season, number, torrent_id, file_index, position_s, duration_s, watched, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(show_id, season, number) DO UPDATE SET torrent_id = excluded.torrent_id, file_index = excluded.file_index,
         position_s = excluded.position_s, duration_s = excluded.duration_s, watched = excluded.watched, updated_at = excluded.updated_at`,
    ).run(p.showId, p.season, p.number, p.torrentId, p.fileIndex, p.position, p.duration, p.watched ? 1 : 0, p.updatedAt)
  }
}
```

`src/series/nextUp.ts`:

```ts
import type { EpisodeProgress } from './progress.ts'

/** Below this a started episode plays from the start (as the movie resume rule). */
const MIN_RESUME_SEC = 60

/**
 * What the show page's Play plays: the most recently watched episode if unfinished, else the one
 * after it (next season's first after a season's last); nothing watched → S1E1 (the first regular
 * season with episodes). Null when the latest watched episode was the show's last.
 */
export function nextUp(history: EpisodeProgress[], seasons: { number: number; episodeCount: number }[]): { season: number; number: number; position: number } | null {
  const regular = seasons.filter((s) => s.number > 0 && s.episodeCount > 0).sort((a, b) => a.number - b.number)
  const latest = [...history].sort((a, b) => b.updatedAt - a.updatedAt)[0]
  if (!latest) {
    const first = regular[0] ?? seasons.find((s) => s.episodeCount > 0)
    return first ? { season: first.number, number: 1, position: 0 } : null
  }
  if (!latest.watched) return { season: latest.season, number: latest.number, position: latest.position >= MIN_RESUME_SEC ? latest.position : 0 }
  const cur = seasons.find((s) => s.number === latest.season)
  if (cur && latest.number < cur.episodeCount) return { season: latest.season, number: latest.number + 1, position: 0 }
  const next = regular.find((s) => s.number > latest.season)
  return next ? { season: next.number, number: 1, position: 0 } : null
}
```

- [ ] **Step 3: Verify** — Run: `npx vitest run tests/series && npm run typecheck`. Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add src/series/progress.ts src/series/nextUp.ts tests/series/progress.test.ts
git commit -m "feat(series): per-episode progress store and the show's next-up episode"
```

---

### Task 5: Episode sessions

**Files:**
- Modify: `src/playback/manager.ts`, `src/playback/status.ts`, `src/api/sessions.ts`, `src/main.ts`, `tests/helpers/manager.ts`
- Create: `src/series/releaseLookup.ts`
- Test: `tests/playback/manager.episodes.test.ts`, `tests/series/releaseLookup.test.ts`

**Interfaces:**
- Consumes:
  - Task 3: `SeriesReleaseService.fileFor/find/downloadUrl`
  - Task 4: `EpisodeProgressStore`, `EpisodeKey`
  - Stage 2a: `StartRequest.fileIndex`, the `sessionFile` validation
- Produces:
  - `StartRequest.episode?: { season: number; number: number }`. The show id is `tmdbId`: for an episode session `tmdbId` is the TMDB **TV** id.
  - `SessionInfo.episode: { season: number; number: number } | null`, plus the same field on `LiveSession` and `ActiveSession`.
  - `ManagerDeps.series?: { fileFor(torrentId: string, season: number, number: number): number | null }`
  - `ManagerDeps.episodes?: Pick<EpisodeProgressStore, 'get' | 'save'>`
  - `combinedReleases(movies, series): Pick<ReleaseService, 'downloadUrl' | 'find'>` (`src/series/releaseLookup.ts`). For a series torrent it returns `{ tmdbId: showId, release }`.

- [ ] **Step 1: Failing tests.**

`tests/series/releaseLookup.test.ts`:

```ts
import { it, expect } from 'vitest'
import { combinedReleases } from '../../src/series/releaseLookup.ts'

it('looks a torrent up among movie releases, then series releases', () => {
  const rel = (id: string) => ({ torrentId: id }) as never
  const movies = { downloadUrl: (id: string) => (id === 'm' ? 'https://ncore.pro/m' : null), find: (id: string) => (id === 'm' ? { tmdbId: 603, release: rel('m') } : null) }
  const series = { downloadUrl: (id: string) => (id === 's' ? 'https://ncore.pro/s' : null), find: (id: string) => (id === 's' ? { showId: 1399, release: rel('s') } : null) }
  const r = combinedReleases(movies, series)
  expect(r.downloadUrl('m')).toBe('https://ncore.pro/m')
  expect(r.downloadUrl('s')).toBe('https://ncore.pro/s')
  expect(r.downloadUrl('x')).toBeNull()
  expect(r.find('s')).toEqual({ tmdbId: 1399, release: { torrentId: 's' } })
  expect(r.find('x')).toBeNull()
})
```

`tests/playback/manager.episodes.test.ts`:

```ts
import { describe, it, expect, vi } from 'vitest'
import { setup } from '../helpers/manager.ts'
import { NotFoundError } from '../../src/errors.ts'

/** The helper's fake torrent as a two-episode pack: file 0 = S01E01 (movie.mkv), file 2 = S01E02. */
function pack(h: ReturnType<typeof setup>) {
  const open = h.engine.open.getMockImplementation()!
  h.engine.open.mockImplementation(async (buf, key, opts) => {
    const t = await open(buf, key, opts)
    if (t.files.length === 2) t.files.push({ name: 'Show.S01E02.mkv', path: 'S/Show.S01E02.mkv', length: 200 })
    return t
  })
}

describe('episode sessions', () => {
  it('the server resolves the episode\'s file; progress goes to the episode store, never the movie table', async () => {
    const h = setup({ series: true })
    pack(h)
    const s = await h.mgr.start({ tmdbId: 1399, torrentId: '42', episode: { season: 1, number: 2 } })
    expect(h.series.fileFor).toHaveBeenCalledWith('42', 1, 2)
    expect(s.fileIndex).toBe(2)
    expect(s.episode).toEqual({ season: 1, number: 2 })
    expect(h.mgr.file(s.sessionId).name).toBe('Show.S01E02.mkv')
    h.mgr.reportProgress(s.sessionId, 300, 6000)
    expect(h.episodes.get({ showId: 1399, season: 1, number: 2 })).toMatchObject({ position: 300, torrentId: '42', fileIndex: 2 })
    expect(h.progress.get(1399)).toBeNull()
  })

  it('resumes from the episode\'s own position', async () => {
    const h = setup({ series: true })
    pack(h)
    h.episodes.save({ showId: 1399, season: 1, number: 2, position: 1200, duration: 6000 })
    h.progress.save({ tmdbId: 1399, position: 4000, duration: 6000 }) // a movie with the same TMDB id
    const s = await h.mgr.start({ tmdbId: 1399, torrentId: '42', episode: { season: 1, number: 2 } })
    expect(s.startAt).toBe(1200)
  })

  it('an episode the release does not contain fails with 404', async () => {
    const h = setup({ series: true })
    await expect(h.mgr.start({ tmdbId: 1399, torrentId: '42', episode: { season: 3, number: 1 } })).rejects.toBeInstanceOf(NotFoundError)
    expect(h.engine.close).toHaveBeenCalledWith('42')
  })

  it('without the series service an episode start is a 404 (never the default file)', async () => {
    const h = setup()
    await expect(h.mgr.start({ tmdbId: 1399, torrentId: '42', episode: { season: 1, number: 1 } })).rejects.toBeInstanceOf(NotFoundError)
  })

  it('movie sessions are unchanged: no episode, movie progress', async () => {
    const h = setup({ series: true })
    const s = await h.mgr.start({ tmdbId: 603, torrentId: '42' })
    expect(s.episode).toBeNull()
    h.mgr.reportProgress(s.sessionId, 100, 6000)
    expect(h.progress.get(603)?.position).toBe(100)
  })
})
```

In `tests/helpers/manager.ts`:
- Extend `SetupOptions` with `series?: boolean`.
- In `setup`, create `const episodes = new EpisodeProgressStore(db)` and `const series = { fileFor: vi.fn((torrentId: string, season: number, number: number) => (season === 1 && number === 1 ? 0 : season === 1 && number === 2 ? 2 : null)) }`.
- Pass `...(opts.series ? { series, episodes } : {})` into the `PlaybackManager` deps.
- Return `series` and `episodes` too.

Also add to `tests/api/sessions.test.ts` (follow its existing inject style) a test: POST `/api/sessions` with `episode: { season: 1, number: 2 }` reaches `manager.start` with that field, and `episode: { season: 1 }` (no number) is rejected with 400.

Run: `npx vitest run tests/playback/manager.episodes.test.ts tests/series/releaseLookup.test.ts tests/api/sessions.test.ts`. Expected: FAIL.

- [ ] **Step 2: Implement.**

`src/series/releaseLookup.ts`:

```ts
import type { ReleaseService } from '../library/releases.ts'
import type { SeriesReleaseService } from './releases.ts'

/** Movie releases first, then series releases — the playback manager's `.torrent` / name lookup. */
export function combinedReleases(
  movies: Pick<ReleaseService, 'downloadUrl' | 'find'>,
  series: Pick<SeriesReleaseService, 'downloadUrl' | 'find'>,
): Pick<ReleaseService, 'downloadUrl' | 'find'> {
  return {
    downloadUrl: (id) => movies.downloadUrl(id) ?? series.downloadUrl(id),
    find: (id) => {
      const m = movies.find(id)
      if (m) return m
      const s = series.find(id)
      return s ? { tmdbId: s.showId, release: s.release } : null
    },
  }
}
```

`src/playback/manager.ts`:
- `StartRequest`: add

  ```ts
    /** An episode of the show `tmdbId` (a TMDB TV id); the server picks its file in the release. */
    episode?: { season: number; number: number }
  ```

- `SessionInfo`: add `episode: { season: number; number: number } | null`.
- `ManagerDeps`: add

  ```ts
    /** Episode → file of series releases (absent: episode starts are 404). */
    series?: { fileFor(torrentId: string, season: number, number: number): number | null }
    /** Per-episode progress (absent: episode progress is not kept). */
    episodes?: Pick<EpisodeProgressStore, 'get' | 'save'>
  ```

  with `import type { EpisodeProgressStore } from '../series/progress.ts'`.
- In `startInner`, replace `fileIndex = this.sessionFile(entry, req.fileIndex)` with:

  ```ts
      fileIndex = this.sessionFile(entry, req.episode ? this.episodeFile(req.torrentId, req.episode) : req.fileIndex)
  ```

  and add the method:

  ```ts
  /** The file of an episode in a release (from its .torrent file list); 404 when it has none. */
  private episodeFile(torrentId: string, ep: { season: number; number: number }): number {
    const i = this.deps.series?.fileFor(torrentId, ep.season, ep.number) ?? null
    if (i === null) throw new NotFoundError(`S${ep.season}E${ep.number} is not in this release`)
    return i
  }
  ```

- In the `session` literal add `episode: req.episode ?? null,`.
- In `prepare()`, replace `const startAt = req.startAt ?? this.resumePosition(req.tmdbId, media.duration)` with `const startAt = req.startAt ?? this.resumePosition(session, media.duration)`. In the returned `SessionInfo` add `episode: session.episode,`. In the `cache.touch` meta, use `tmdbId: session.episode ? undefined : req.tmdbId`, so a TV id is not stored as a movie id. If `CacheEntryMeta.tmdbId` is not optional, make it `tmdbId?: number`; its DB column is already nullable.
- `resumePosition(s: Session, duration: number)`:

  ```ts
  private resumePosition(s: Session, duration: number): number {
    const p = s.episode
      ? this.deps.episodes?.get({ showId: s.tmdbId, season: s.episode.season, number: s.episode.number })
      : this.deps.progress.get(s.tmdbId)
    if (!p || p.watched || p.position > duration - 60) return 0
    return p.position
  }
  ```

- `reportProgress`: after the `setWindow` line, replace the `progress.save(...)` call with:

  ```ts
    if (s.episode) {
      this.deps.episodes?.save({ showId: s.tmdbId, season: s.episode.season, number: s.episode.number, torrentId: s.torrentId, fileIndex: s.fileIndex, position, duration })
      return
    }
    // Per movie, last writer wins (two viewers of one movie overwrite each other's position).
    this.deps.progress.save(/* unchanged */)
  ```

`src/playback/status.ts`: add `episode: { season: number; number: number } | null` to `LiveSession` (after `fileIndex`) and to `ActiveSession`, and `episode: s.episode,` in `sessionRows`. Tests that build an `ActiveSession` by hand get `episode: null` (`tests/api/torrents.test.ts`).

`src/api/sessions.ts`, in `startSchema.body.properties`:

```ts
      episode: {
        type: 'object',
        required: ['season', 'number'],
        additionalProperties: false,
        properties: { season: { type: 'integer', minimum: 0 }, number: { type: 'integer', minimum: 1 } },
      },
```

`src/main.ts`:
- Create `const series = new SeriesReleaseService({ db, ncore })` and `const episodes = new EpisodeProgressStore(db)` next to `releases`.
- The manager gets `releases: combinedReleases(releases, series), series, episodes`.
- Keep `series` and `episodes` for Task 6.

- [ ] **Step 3: Verify** — Run: `npx vitest run tests/playback tests/api tests/series && npm run typecheck`. Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add src/playback src/api/sessions.ts src/main.ts src/series/releaseLookup.ts tests
git commit -m "feat(playback): episode sessions — the server picks the episode's file; per-episode progress and resume"
```

---

### Task 6: Shows API for playback

**Files:**
- Modify: `src/api/shows.ts`, `src/main.ts`, `src/app.ts` (only if `AppDeps.shows` needs the type), `tests/api/shows.test.ts`

**Interfaces:**
- Consumes:
  - Task 3: `SeriesReleaseService` (`refreshIfStale`, `prepareSeason`, `seasonVersions`, `versions`, `candidates`, `readFiles`), `pickEpisodeVersion`
  - Task 4: `EpisodeProgressStore`, `nextUp`
- Produces:
  - `ShowPage` gains:
    - `nextUp: { season: number; number: number; position: number } | null`
    - `watchedCounts: Record<number, number>`
  - `interface EpisodeRow extends Episode { progress: EpisodeProgress | null; available: boolean; defaultTorrentId: string | null; sizeBytes: number | null }`
  - `interface SeasonPage extends Omit<SeasonDetails, 'episodes'> { episodes: EpisodeRow[]; error?: 'refresh_failed' }`
  - `interface EpisodeRelease extends Release { fileIndex: number; packKind: ReleaseKind }`: `sizeBytes` is the episode file's size.
  - `interface EpisodeReleasesPayload { groups: { resolution: Resolution; releases: EpisodeRelease[] }[]; defaultTorrentId: string | null }`
  - Routes:
    - `GET /api/shows/:id` (extended)
    - `GET /api/shows/:id/season/:n` → `SeasonPage`
    - `GET /api/shows/:id/episode/:s/:e/releases` → `EpisodeReleasesPayload`
    - `POST /api/shows/:id/episode/:s/:e/watched` `{ watched }` → `EpisodeProgress`
  - `ShowsDeps` adds:
    - `series: Pick<SeriesReleaseService, 'refreshIfStale' | 'prepareSeason' | 'seasonVersions' | 'versions' | 'candidates' | 'readFiles'>`
    - `episodes: EpisodeProgressStore`
    - `getPrefs: () => RankPrefs`

- [ ] **Step 1: Failing tests.** Extend `setup()` in `tests/api/shows.test.ts`:
- Use a real in-memory DB.
- Add `const episodes = new EpisodeProgressStore(db)`.
- Add a fake `series`:

  ```ts
  const rel = (id: string, seeders: number, res = '1080p') => ({ ...toRelease(res2(id, `Game.of.Thrones.S01.${res}`, seeders)) })
  const versionsS1 = new Map([
    [1, [{ release: rel('p', 20), kind: 'season' as const, fileIndex: 3, sizeBytes: 2e9 }, { release: rel('e', 50, '720p'), kind: 'episode' as const, fileIndex: 0, sizeBytes: 1e9 }]],
    [2, [{ release: rel('dead', 0), kind: 'season' as const, fileIndex: 4, sizeBytes: 2e9 }]],
  ])
  const series = {
    refreshIfStale: vi.fn(async () => {}),
    prepareSeason: vi.fn(async () => {}),
    seasonVersions: vi.fn((_id: number, n: number) => (n === 1 ? versionsS1 : new Map())),
    versions: vi.fn((_id: number, s: number, e: number) => (s === 1 ? versionsS1.get(e) ?? [] : [])),
    candidates: vi.fn(() => [{ release: rel('p', 20), kind: 'season' as const, seasons: [1] }]),
    readFiles: vi.fn(async () => true),
  }
  ```

  Here `res2` is the `res` helper from `tests/helpers/series.ts` imported under that name, and `toRelease` comes from `src/ncore/releaseParser.ts`.
- Make the fake TMDB season return episodes 1, 2 and 3.
- Register with `{ tmdb, imdb, series, episodes, getPrefs: () => ({ lang: 'en', maxResolution: '2160p', showAll: false }) }` and return `series` and `episodes`.

New tests:

```ts
  it('show page: next-up and watched counts per season', async () => {
    const { app, episodes } = setup()
    episodes.save({ showId: 1399, season: 1, number: 1, position: 3000, duration: 3000 })
    const body = (await app.inject('/api/shows/1399')).json()
    expect(body.nextUp).toEqual({ season: 1, number: 2, position: 0 })
    expect(body.watchedCounts).toEqual({ 1: 1 })
  })

  it('season page: refreshes releases, reads the season\'s file lists; per-episode availability, default version, size, progress', async () => {
    const { app, series, episodes } = setup()
    episodes.save({ showId: 1399, season: 1, number: 1, position: 500, duration: 3000 })
    const body = (await app.inject('/api/shows/1399/season/1')).json()
    expect(series.refreshIfStale).toHaveBeenCalledWith(expect.objectContaining({ id: 1399, imdbId: 'tt0944947' }))
    expect(series.prepareSeason).toHaveBeenCalledWith(1399, 1, expect.anything())
    expect(body.episodes.map((e: { number: number; available: boolean; defaultTorrentId: string | null; sizeBytes: number | null }) => [e.number, e.available, e.defaultTorrentId, e.sizeBytes]))
      .toEqual([[1, true, 'p', 2e9], [2, false, null, null], [3, false, null, null]])
    expect(body.episodes[0].progress).toMatchObject({ position: 500 })
    expect(body.error).toBeUndefined()
  })

  it('season page: the release last watched from is the default when it has the episode', async () => {
    const { app, episodes } = setup()
    episodes.save({ showId: 1399, season: 1, number: 9, torrentId: 'e', position: 10, duration: 3000 })
    const body = (await app.inject('/api/shows/1399/season/1')).json()
    expect(body.episodes[0].defaultTorrentId).toBe('e')
  })

  it('season page: an nCore failure still returns the episodes, flagged', async () => {
    const { app, series } = setup()
    series.refreshIfStale.mockRejectedValueOnce(new Error('nCore request failed: HTTP 502'))
    const res = await app.inject('/api/shows/1399/season/1')
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ error: 'refresh_failed' })
    expect(res.json().episodes).toHaveLength(3)
  })

  it('season page: nCore auth errors are not swallowed', async () => {
    const { app, series } = setup()
    series.refreshIfStale.mockRejectedValueOnce(new NcoreAuthError())
    expect((await app.inject('/api/shows/1399/season/1')).statusCode).toBe(401)
  })

  it('episode releases: reads every candidate\'s file list, groups by resolution, episode-file sizes, default', async () => {
    const { app, series } = setup()
    const body = (await app.inject('/api/shows/1399/episode/1/1/releases')).json()
    expect(series.readFiles).toHaveBeenCalledWith('p')
    expect(body.defaultTorrentId).toBe('p')
    expect(body.groups.map((g: { resolution: string; releases: { torrentId: string; sizeBytes: number; fileIndex: number; packKind: string }[] }) => [g.resolution, g.releases.map((r) => [r.torrentId, r.sizeBytes, r.fileIndex, r.packKind])]))
      .toEqual([['1080p', [['p', 2e9, 3, 'season']]], ['720p', [['e', 1e9, 0, 'episode']]]])
  })

  it('watched toggle per episode', async () => {
    const { app, episodes } = setup()
    const res = await app.inject({ method: 'POST', url: '/api/shows/1399/episode/1/2/watched', payload: { watched: true } })
    expect(res.json()).toMatchObject({ season: 1, number: 2, watched: true })
    expect(episodes.get({ showId: 1399, season: 1, number: 2 })?.watched).toBe(true)
  })
```

Check that `registerErrorHandler` maps `NcoreAuthError` to 401 (see `tests/api/errors.test.ts`). If it maps to another status, assert that one.

Run: `npx vitest run tests/api/shows.test.ts`. Expected: FAIL.

- [ ] **Step 2: Implement** in `src/api/shows.ts` (keep the existing 404 mapping helpers):

```ts
import { NcoreAuthError, NotFoundError } from '../errors.ts'
import { groupByResolution } from '../ncore/ranking.ts'
import type { RankPrefs } from '../ncore/ranking.ts'
import type { Release, Resolution } from '../ncore/types.ts'
import type { ReleaseKind } from '../series/episodes.ts'
import { nextUp } from '../series/nextUp.ts'
import type { EpisodeProgress, EpisodeProgressStore } from '../series/progress.ts'
import type { SeriesReleaseService } from '../series/releases.ts'
import { pickEpisodeVersion } from '../series/versions.ts'
import type { EpisodeVersion } from '../series/versions.ts'
import type { Episode, SeasonDetails, ShowDetails, TmdbClient } from '../tmdb/client.ts'
```

```ts
export interface ShowPage {
  show: ShowDetails
  imdb: { rating: number; votes: number } | null
  /** What Play plays (null: the last episode is watched). */
  nextUp: { season: number; number: number; position: number } | null
  /** Season → watched episodes. */
  watchedCounts: Record<number, number>
}

export interface EpisodeRow extends Episode {
  progress: EpisodeProgress | null
  /** A seeded release contains it. */
  available: boolean
  defaultTorrentId: string | null
  /** The default version's episode file size. */
  sizeBytes: number | null
}

export interface SeasonPage extends Omit<SeasonDetails, 'episodes'> {
  episodes: EpisodeRow[]
  error?: 'refresh_failed'
}

export interface EpisodeRelease extends Release {
  fileIndex: number
  packKind: ReleaseKind
}

export interface EpisodeReleasesPayload {
  groups: { resolution: Resolution; releases: EpisodeRelease[] }[]
  defaultTorrentId: string | null
}
```

`ShowsDeps` gets `series`, `episodes`, `getPrefs` (types as in Interfaces). Helpers:

```ts
const tmdb404 = <T>(p: Promise<T>, what: string): Promise<T> => p.catch((err: unknown) => {
  if (err instanceof Error && /HTTP 404/.test(err.message)) throw new NotFoundError(`Unknown ${what}`)
  throw err
})

const num = (v: string, what: string): number => {
  if (!/^\d+$/.test(v)) throw new NotFoundError(`Unknown ${what}`)
  return Number(v)
}

/** The release this show was last played from (keeps a pack across episodes). */
const lastTorrent = (history: EpisodeProgress[]): string | null => history.find((p) => p.torrentId)?.torrentId ?? null

const asRelease = (v: EpisodeVersion): EpisodeRelease => ({ ...v.release, sizeBytes: v.sizeBytes, fileIndex: v.fileIndex, packKind: v.kind })
```

Use `tmdb404` in the existing routes in place of their inline catches (same behaviour). Routes:

```ts
  app.get<{ Params: { id: string } }>('/api/shows/:id', async (req): Promise<ShowPage> => {
    const id = num(req.params.id, 'show')
    const show = await tmdb404(deps.tmdb.showDetails(id), 'show')
    deps.imdb?.remember(id, show.imdbId)
    const score = deps.imdb?.forImdb(show.imdbId) ?? null
    return {
      show,
      imdb: score ? { rating: score.rating, votes: score.votes } : null,
      nextUp: nextUp(deps.episodes.forShow(id), show.seasons),
      watchedCounts: Object.fromEntries(deps.episodes.watchedCounts(id)),
    }
  })

  app.get<{ Params: { id: string; n: string } }>('/api/shows/:id/season/:n', async (req): Promise<SeasonPage> => {
    const id = num(req.params.id, 'show')
    const n = num(req.params.n, 'season')
    const [show, season] = await Promise.all([tmdb404(deps.tmdb.showDetails(id), 'show'), tmdb404(deps.tmdb.season(id, n), 'season')])
    let error: 'refresh_failed' | undefined
    try {
      await deps.series.refreshIfStale({ id, imdbId: show.imdbId, title: show.title, originalTitle: show.originalTitle })
      await deps.series.prepareSeason(id, n, deps.getPrefs())
    } catch (err) {
      if (err instanceof NcoreAuthError) throw err
      req.log.warn({ err: String(err) }, 'series releases refresh failed')
      error = 'refresh_failed'
    }
    const prefs = deps.getPrefs()
    const last = lastTorrent(deps.episodes.forShow(id))
    const versions = deps.series.seasonVersions(id, n)
    const progress = deps.episodes.forSeason(id, n)
    const episodes = season.episodes.map((e): EpisodeRow => {
      const best = pickEpisodeVersion(versions.get(e.number) ?? [], prefs, last)
      return { ...e, progress: progress.get(e.number) ?? null, available: best !== null, defaultTorrentId: best?.release.torrentId ?? null, sizeBytes: best?.sizeBytes ?? null }
    })
    return { ...season, episodes, ...(error ? { error } : {}) }
  })

  app.get<{ Params: { id: string; s: string; e: string } }>('/api/shows/:id/episode/:s/:e/releases', async (req): Promise<EpisodeReleasesPayload> => {
    const id = num(req.params.id, 'show')
    const s = num(req.params.s, 'season')
    const e = num(req.params.e, 'episode')
    // The version picker lists every candidate: read the file lists not read yet (cap: 15 per request).
    for (const r of deps.series.candidates(id, s).slice(0, 15)) await deps.series.readFiles(r.release.torrentId)
    const prefs = deps.getPrefs()
    const versions = deps.series.versions(id, s, e)
    const best = pickEpisodeVersion(versions, prefs, lastTorrent(deps.episodes.forShow(id)))
    const byId = new Map(versions.map((v) => [v.release.torrentId, v]))
    const groups = groupByResolution(versions.map((v) => v.release), prefs).map((g) => ({
      resolution: g.resolution,
      releases: g.releases.map((r) => asRelease(byId.get(r.torrentId)!)),
    }))
    return { groups, defaultTorrentId: best?.release.torrentId ?? null }
  })

  app.post<{ Params: { id: string; s: string; e: string }; Body: { watched: boolean } }>(
    '/api/shows/:id/episode/:s/:e/watched',
    { schema: { body: { type: 'object', required: ['watched'], properties: { watched: { type: 'boolean' } } } } },
    async (req) => deps.episodes.setWatched({ showId: num(req.params.id, 'show'), season: num(req.params.s, 'season'), number: num(req.params.e, 'episode') }, req.body.watched),
  )
```

`src/main.ts`: `shows: { tmdb, imdb: imdbTv, series, episodes, getPrefs }`.

- [ ] **Step 3: Verify** — Run: `npx vitest run tests/api tests/series && npm run typecheck`. Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add src/api/shows.ts src/main.ts src/app.ts tests/api/shows.test.ts
git commit -m "feat(api): show next-up, season availability/progress/default version, episode version picker, watched toggle"
```

---

### Task 7: Player episode mode

**Files:**
- Create: `web/src/player/target.ts`
- Modify: `web/src/api.ts`, `web/src/App.tsx`, `web/src/pages/Player.tsx`
- Test: `tests/web/playerTarget.test.ts`

**Interfaces:**
- Consumes: Task 5 `StartRequest.episode`, `SessionInfo.episode`; Task 6 routes and types
- Produces:
  - `type PlayerTarget = { kind: 'movie'; tmdbId: number } | { kind: 'episode'; showId: number; season: number; number: number }`
  - `playerTarget(params: Record<string, string | undefined>): PlayerTarget`
  - `watchUrl(target, torrentId: string | null, t?: number, storage?: 'full' | 'rolling'): string`
  - `backUrl(target): string`
  - `episodeCode(season, number): string` → `S02E05`
  - `episodeTitle(show: string, season: number, number: number, name: string | null): string` → `Show · S02E05 · Name`
  - `api.season(id, n)` returns `SeasonPage`
  - `api.episodeReleases(id, s, e)`
  - `api.setEpisodeWatched(id, s, e, watched)`
  - route `/watch/show/:showId/:season/:episode`

- [ ] **Step 1: Failing test** — `tests/web/playerTarget.test.ts`:

```ts
import { it, expect } from 'vitest'
import { backUrl, episodeCode, episodeTitle, playerTarget, watchUrl } from '../../web/src/player/target.ts'

it('targets from route params', () => {
  expect(playerTarget({ id: '603' })).toEqual({ kind: 'movie', tmdbId: 603 })
  expect(playerTarget({ showId: '1399', season: '2', episode: '5' })).toEqual({ kind: 'episode', showId: 1399, season: 2, number: 5 })
})

it('urls', () => {
  const ep = { kind: 'episode' as const, showId: 1399, season: 2, number: 5 }
  expect(watchUrl({ kind: 'movie', tmdbId: 603 }, '42', 61.7, 'full')).toBe('/watch/603?torrent=42&t=61&storage=full')
  expect(watchUrl(ep, '42', 10)).toBe('/watch/show/1399/2/5?torrent=42&t=10')
  expect(watchUrl(ep, null)).toBe('/watch/show/1399/2/5')
  expect(backUrl(ep)).toBe('/show/1399')
  expect(backUrl({ kind: 'movie', tmdbId: 603 })).toBe('/movie/603')
})

it('labels', () => {
  expect(episodeCode(2, 5)).toBe('S02E05')
  expect(episodeCode(10, 112)).toBe('S10E112')
  expect(episodeTitle('Trónok harca', 2, 5, 'Harrenhal szelleme')).toBe('Trónok harca · S02E05 · Harrenhal szelleme')
  expect(episodeTitle('Trónok harca', 2, 5, null)).toBe('Trónok harca · S02E05')
})
```

Run: `npx vitest run tests/web/playerTarget.test.ts`. Expected: FAIL.

- [ ] **Step 2: Implement** `web/src/player/target.ts`:

```ts
/** What the player plays: a movie, or an episode of a show (TMDB TV id). */
export type PlayerTarget = { kind: 'movie'; tmdbId: number } | { kind: 'episode'; showId: number; season: number; number: number }

/** From the route params of `/watch/:id` or `/watch/show/:showId/:season/:episode`. */
export function playerTarget(p: Record<string, string | undefined>): PlayerTarget {
  if (p.showId !== undefined) return { kind: 'episode', showId: Number(p.showId), season: Number(p.season), number: Number(p.episode) }
  return { kind: 'movie', tmdbId: Number(p.id) }
}

/** Player URL; no torrent → the episode's default version (episodes only). */
export function watchUrl(target: PlayerTarget, torrentId: string | null, t?: number, storage?: 'full' | 'rolling'): string {
  const base = target.kind === 'movie' ? `/watch/${target.tmdbId}` : `/watch/show/${target.showId}/${target.season}/${target.number}`
  const q = [torrentId ? `torrent=${encodeURIComponent(torrentId)}` : null, t !== undefined ? `t=${Math.floor(t)}` : null, storage ? `storage=${storage}` : null].filter(Boolean)
  return q.length ? `${base}?${q.join('&')}` : base
}

export function backUrl(target: PlayerTarget): string {
  return target.kind === 'movie' ? `/movie/${target.tmdbId}` : `/show/${target.showId}`
}

const pad = (n: number) => String(n).padStart(2, '0')

export function episodeCode(season: number, number: number): string {
  return `S${pad(season)}E${pad(number)}`
}

export function episodeTitle(show: string, season: number, number: number, name: string | null): string {
  return [show, episodeCode(season, number), name].filter(Boolean).join(' · ')
}
```

`web/src/player/sessionFlow.ts`: `qualityUrl(tmdbId, torrentId, t, storage)` becomes `watchUrl({ kind: 'movie', tmdbId }, torrentId, t, storage)`. Keep its export, so `tests/web/sessionFlow.test.ts` stays green, and note in its doc that it is the movie case of `watchUrl`.

`web/src/api.ts`:
- Type imports: `SeasonPage`, `EpisodeReleasesPayload`, `EpisodeRelease`, `EpisodeRow` from `../../src/api/shows.ts`; `EpisodeProgress` from `../../src/series/progress.ts`. Re-export them.
- `season: (id, n) => request<SeasonPage>(...)`.
- Add:

  ```ts
  episodeReleases: (id: number, s: number, e: number) => request<EpisodeReleasesPayload>('GET', `/api/shows/${id}/episode/${s}/${e}/releases`),
  setEpisodeWatched: (id: number, s: number, e: number, watched: boolean) => request<EpisodeProgress>('POST', `/api/shows/${id}/episode/${s}/${e}/watched`, { watched }),
  ```

`web/src/App.tsx`: add `<Route path="/watch/show/:showId/:season/:episode" element={<Player />} />` before `/watch/:id`.

`web/src/pages/Player.tsx`:
1. Replace `const tmdbId = Number(useParams().id)` with:

   ```ts
   const routeParams = useParams()
   const target = useMemo(() => playerTarget(routeParams), [routeParams.id, routeParams.showId, routeParams.season, routeParams.episode])
   /** The TMDB id the session carries: the movie, or the show (TV id) of an episode. */
   const tmdbId = target.kind === 'movie' ? target.tmdbId : target.showId
   const episode = target.kind === 'episode' ? { season: target.season, number: target.number } : undefined
   ```

   (import `useMemo` if missing, and `playerTarget`, `watchUrl`, `backUrl`, `episodeTitle` from `../player/target.ts`).
2. In `start`, send the episode: `api.startSession({ tmdbId, ...(episode ? { episode } : {}), ...opts, caps: … })`. Add `episode?.season, episode?.number` to its dependency list next to `tmdbId`.
3. The "(re)start on URL change" effect:
   - For an episode with no `torrentParam`, it must not start. The metadata effect (step 4) resolves the default version and replaces the URL.
   - Guard: `if (!torrentParam) return` at the top. Movies always have one: today's links always set `?torrent=`.
4. Replace the metadata effect with:

   ```ts
   useEffect(() => {
     let cancelled = false
     if (target.kind === 'movie') {
       api.movie(target.tmdbId).then((p) => {
         if (cancelled) return
         setReleases(p.releases.groups)
         setTitle(p.movie.title)
         setYear(p.movie.year)
         setAvailability(p.availability)
       }).catch(() => {})
     } else {
       const { showId, season, number } = target
       Promise.all([api.show(showId), api.season(showId, season), api.episodeReleases(showId, season, number)]).then(([show, s, rel]) => {
         if (cancelled) return
         setTitle(episodeTitle(show.show.title, season, number, s.episodes.find((e) => e.number === number)?.name ?? null))
         setYear(null)
         setReleases(rel.groups)
         if (!torrentParam) {
           if (rel.defaultTorrentId) navigate(watchUrl(target, rel.defaultTorrentId, tParam !== null ? Number(tParam) : undefined), { replace: true })
           else setError('No seeded version of this episode on nCore right now.')
         }
       }).catch((e: unknown) => { if (!cancelled) setError(errorText(e)) })
     }
     return () => { cancelled = true }
   }, [target, torrentParam])
   ```

   Use the page's existing error state setter. If it is named differently (`grep -n "useState<string | null>" web/src/pages/Player.tsx`), use that one, as long as it shows as the player's error screen. `availability` stays `null` for episodes; it is only used for the movie's "no seeders" hint.
5. `onQuality`: `navigate(watchUrl(target, torrentId, now(), storageRef.current), { replace: true })`.
6. `back`: `navigate(backUrl(target))`.

- [ ] **Step 3: Verify** — Run: `npx vitest run tests/web && npm run typecheck && npm run build --prefix web 2>&1 | tail -3` (if the repo builds the web app with another script, see `package.json` scripts, use that one). Expected: PASS, build OK.

- [ ] **Step 4: Commit**

```bash
git add web/src tests/web/playerTarget.test.ts
git commit -m "feat(web): player episode mode — /watch/show/:id/:s/:e, default version, episode title and versions"
```

---

### Task 8: Show page plays episodes

**Files:**
- Create: `web/src/episodes.ts`
- Modify: `web/src/pages/Show.tsx`, `web/src/styles.css`
- Test: `tests/web/episodes.test.ts`

**Interfaces:**
- Consumes: Task 6 `ShowPage.nextUp/watchedCounts`, `SeasonPage`, `EpisodeRow`; Task 7 `watchUrl`, `episodeCode`, `api.episodeReleases`, `api.setEpisodeWatched`; `ReleasePicker`
- Produces:
  - `playLabel(nextUp: ShowPage['nextUp']): string`
  - `episodeState(row: EpisodeRow): { watched: boolean; percent: number | null; available: boolean }`
  - `seasonPillCount(watched: number | undefined, episodeCount: number): string`

- [ ] **Step 1: Failing test** — `tests/web/episodes.test.ts`:

```ts
import { it, expect } from 'vitest'
import { episodeState, playLabel, seasonPillCount } from '../../web/src/episodes.ts'

const row = (o: object) => ({ number: 1, name: 'n', overview: '', stillPath: null, runtime: 50, airDate: null, rating: 0, progress: null, available: true, defaultTorrentId: 'p', sizeBytes: 1, ...o })

it('play button label', () => {
  expect(playLabel({ season: 1, number: 1, position: 0 })).toBe('Play S01E01')
  expect(playLabel({ season: 2, number: 5, position: 700 })).toBe('Resume S02E05')
  expect(playLabel({ season: 2, number: 6, position: 0 })).toBe('Play S02E06')
  expect(playLabel(null)).toBe('Watch again')
})

it('episode row state', () => {
  expect(episodeState(row({}) as never)).toEqual({ watched: false, percent: null, available: true })
  expect(episodeState(row({ progress: { position: 900, duration: 3000, watched: false } }) as never)).toEqual({ watched: false, percent: 30, available: true })
  expect(episodeState(row({ progress: { position: 2900, duration: 3000, watched: true }, available: false }) as never)).toEqual({ watched: true, percent: null, available: false })
})

it('season pill count', () => {
  expect(seasonPillCount(undefined, 10)).toBe('10')
  expect(seasonPillCount(6, 10)).toBe('6/10')
})
```

Run: `npx vitest run tests/web/episodes.test.ts`. Expected: FAIL.

- [ ] **Step 2: Implement** `web/src/episodes.ts`:

```ts
import type { EpisodeRow, ShowPage } from './api.ts'
import { episodeCode } from './player/target.ts'

/** The show page's Play button: resume (a position to resume) / next / first episode; null next-up = all watched. */
export function playLabel(next: ShowPage['nextUp']): string {
  if (!next) return 'Watch again'
  const code = episodeCode(next.season, next.number)
  return next.position > 0 ? `Resume ${code}` : `Play ${code}`
}

export function episodeState(row: EpisodeRow): { watched: boolean; percent: number | null; available: boolean } {
  const p = row.progress
  const watched = p?.watched ?? false
  const percent = p && !watched && p.duration > 0 && p.position > 0 ? Math.round((p.position / p.duration) * 100) : null
  return { watched, percent, available: row.available }
}

/** Season pill badge: "6/10" once some are watched, else the episode count. */
export function seasonPillCount(watched: number | undefined, episodeCount: number): string {
  return watched ? `${watched}/${episodeCount}` : String(episodeCount)
}
```

`web/src/pages/Show.tsx`:
- `season` state is now `SeasonPage`.
- Remove the "Episode playback is coming…" note and update the component doc comment.
- **Hero actions:** before the Trailer button (it takes `data-autofocus`, the Trailer button loses it):

  ```tsx
  <button className="btn btn--primary" data-autofocus onClick={() => page.nextUp ? navigate(watchUrl({ kind: 'episode', showId: id, season: page.nextUp.season, number: page.nextUp.number }, null, page.nextUp.position || undefined)) : setSeasonNo(defaultSeason(s.seasons))}>
    ▶ {playLabel(page.nextUp)}
  </button>
  ```

  "Watch again" (all watched) just goes back to the first season. The season pills keep `data-autofocus` only when there is no Play button, which never happens now, so drop it from them.
- **Season pill count:** `<span className="season-pill__count">{seasonPillCount(page.watchedCounts[x.number], x.episodeCount)}</span>`.
- **Refresh error:** `{season?.error === 'refresh_failed' && <p className="muted">nCore did not answer — availability may be out of date.</p>}`
- **Each episode `<li>`** becomes a row with a play target and two small buttons:

  ```tsx
  {season.episodes.map((e) => {
    const st = episodeState(e)
    const play = () => navigate(watchUrl({ kind: 'episode', showId: id, season: season.number, number: e.number }, e.defaultTorrentId))
    return (
      <li key={e.number} className={`episode${st.available ? '' : ' episode--unavailable'}${st.watched ? ' episode--watched' : ''}`}>
        <button className="episode__main" disabled={!st.available} onClick={play} aria-label={`Play ${episodeCode(season.number, e.number)} ${e.name}`}>
          {e.stillPath ? <img className="episode__still" src={tmdbImage(e.stillPath, 'w300') ?? ''} alt="" loading="lazy" /> : <span className="episode__still episode__still--empty" />}
          {st.percent !== null && <span className="episode__progress"><span style={{ width: `${st.percent}%` }} /></span>}
          <div className="episode__text">
            <strong>{e.number}. {e.name}{st.watched && <span className="episode__check" aria-label="watched"> ✓</span>}</strong>
            <span className="muted">{[e.airDate, e.runtime ? formatRuntime(e.runtime) : null, e.sizeBytes ? formatBytes(e.sizeBytes) : null, st.available ? null : 'Not available'].filter(Boolean).join(' · ')}</span>
            {e.overview && <p className="episode__overview">{e.overview}</p>}
          </div>
        </button>
        <div className="episode__actions">
          {st.available && <button className="btn btn--small" onClick={() => setVersionsFor(versionsFor === e.number ? null : e.number)}>Versions</button>}
          <button className="btn btn--small" onClick={() => toggleWatched(e.number, !st.watched)}>{st.watched ? 'Unwatch' : 'Mark watched'}</button>
        </div>
        {versionsFor === e.number && <EpisodeVersions showId={id} season={season.number} number={e.number} />}
      </li>
    )
  })}
  ```

  - With `navigate = useNavigate()` and `const [versionsFor, setVersionsFor] = useState<number | null>(null)`.
  - `toggleWatched(n, w)` calls `api.setEpisodeWatched(id, season.number, n, w)`, then reloads the season (`setReload((x) => x + 1)`) and the show (`api.show(id).then(setPage)`, so the counts and Play update).
- **`EpisodeVersions`** is a small component in the same file:
  - On mount it loads `api.episodeReleases(showId, season, number)`.
  - It shows `<ReleasePicker groups={groups} selectedId={selected} onSelect={setSelected} checking={loading} />` with `selected` defaulting to `defaultTorrentId`.
  - It has a `<button className="btn btn--primary">▶ Play this version</button>` that navigates to `watchUrl(target, selected)`.
  - Loading shows `<div className="skeleton-row" />`; an error shows `<p className="error">`.
  - `groups` are `ReleaseGroup`-compatible, since `EpisodeRelease` extends `Release`, so `ReleasePicker` works unchanged and its sizes are the episode file sizes.
- **Imports:** `useNavigate`, `formatBytes` (from `../format.ts`), `ReleasePicker`, `episodeState`, `playLabel`, `seasonPillCount`, `watchUrl`, `episodeCode`.

`web/src/styles.css`, next to the existing `.episode` rules:

```css
.episode { display: grid; grid-template-columns: 1fr auto; gap: 8px 16px; align-items: start; }
.episode__main { display: grid; grid-template-columns: auto 1fr; gap: 16px; text-align: left; background: none; border: 0; color: inherit; padding: 8px; border-radius: 10px; cursor: pointer; position: relative; font: inherit; }
.episode__main:hover, .episode__main:focus-visible { background: rgba(255, 255, 255, 0.06); outline: 2px solid var(--accent, #e50914); outline-offset: 2px; }
.episode__main:disabled { cursor: default; }
.episode--unavailable .episode__main { opacity: 0.45; }
.episode__actions { display: flex; flex-direction: column; gap: 6px; padding-top: 8px; }
.episode__progress { position: absolute; left: 8px; bottom: 8px; width: 160px; height: 4px; background: rgba(255, 255, 255, 0.25); border-radius: 2px; overflow: hidden; }
.episode__progress > span { display: block; height: 100%; background: var(--accent, #e50914); }
.episode__check { color: #46d369; }
.episode > .release-picker, .episode > .episode__versions { grid-column: 1 / -1; }
@media (max-width: 640px) { .episode { grid-template-columns: 1fr; } .episode__actions { flex-direction: row; } }
```

Match the existing token names: if `styles.css` defines the accent colour under another variable (`grep -n "^\s*--" web/src/styles.css`), use that one and drop the fallback. Also reuse an existing small-button class if there is one (`grep -n "btn--" web/src/styles.css`).

- [ ] **Step 3: Verify** — Run: `npx vitest run tests/web && npm run typecheck && npm run build --prefix web 2>&1 | tail -3`. Expected: PASS, build OK.

- [ ] **Step 4: Manual check (local, port 8083 — never the NAS):** start the server locally as earlier in this project (port 8083), open a show with nCore releases (Game of Thrones, TMDB TV 1399).
  - Season pills, availability and Play work.
  - An episode from a pack starts.
  - The player title reads "Trónok harca · S01E01 · …".
  - Quality lists the versions, and Back returns to the show.
  - Progress shows on the episode row after leaving.
  - Arrow keys reach Play, the pills, episodes, Versions and Mark watched.

- [ ] **Step 5: Commit**

```bash
git add web/src tests/web/episodes.test.ts
git commit -m "feat(web): show page plays episodes — Play/next-up, availability, progress, versions, watched"
```

---

## After Stage 2b

Stage 3:
- **Next episode:** the end card with a countdown, and a ⏭ button. It continues in the same torrent when possible.
- **"Continue watching" with episodes:** one card per show.
- **Per-episode downloads and seeding:**
  - full-mode packs selecting only the chosen files;
  - `downloads` / `cache_entries` per file;
  - Torrents-page labels "Show · S02E05".
- **The Stage 2a review deferrals:** cache row size, subtitle base-name matching, `sample.mkv`.
