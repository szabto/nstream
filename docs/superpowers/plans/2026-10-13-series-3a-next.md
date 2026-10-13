# Series — Stage 3a: Next Episode and "Continue watching" Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A show is watched without leaving the player, and a show in progress is one press away from the home page.
- **End card:** in the last 30 seconds of an episode, the player shows the next episode with a 10-second countdown and plays it: in the same torrent when the pack has it, otherwise in its default version. Without a next episode, the card offers "Back to the show".
- **⏭ button:** the player gets a "Next episode" button.
- **Continue watching:** the row mixes movies and shows, one card per show, labelled "S02E05 · 12 min left" or "Next: S02E06". The hero's Play resumes or plays that episode.
- **Review leftovers:** five small defects from the 2a/2b reviews are fixed.

**Architecture:**
- **Next episode on the server:** a pure `nextEpisodeOf` decides it from the TMDB episode list. A new route, `GET /api/shows/:id/episode/:s/:e/next?torrent=`, resolves that episode and the release to play it from.
- **Continue row:** its loader merges movie progress and per-show episode progress by recency. Each show card carries `episode: { season, number, position, duration }`, worked out with the existing `nextUp`.
- **Web:**
  - **Player:** a `NextEpisodeCard` component, with its visibility and countdown rules in a pure helper, and a ⏭ button in `Controls`.
  - **Home:** the card label and the hero's Play target come from pure helpers.

**Tech Stack:** Node ≥ 25 (native TS), Fastify 5, node:sqlite, React 19 + React Router 7, Vitest.

**Spec:** `docs/superpowers/specs/2026-10-13-series-design.md` §7 (watched, next episode, player end card, ⏭ button, "Continue watching") and §9 (player). Per-episode downloads (§6 full mode, §8 `POST /api/downloads`, §9 Torrents labels) are Stage 3b.

## Global Constraints

- Erasable TypeScript only; `import type` for types; relative imports end in `.ts`.
- **No schema change** in 3a (no migration).
- **Next episode (spec §7):**
  - `(season, number + 1)` if TMDB lists it, else `(season + 1, 1)`, where the later season must be a regular season with episodes.
  - It plays from the current torrent if that torrent has it, else from the default version (spec §5).
  - It is not offered when no seeded release contains it.
- **End card (spec §7):**
  - Shown in the last **30 s**, with a **10 s** countdown. Enter/OK plays the next episode at once; Back cancels. On the TV the card's button has focus.
  - Without a next episode, the card says "Back to the show".
  - It is never shown for movies, or for episodes shorter than 2 minutes (bad metadata).
- **Continue watching (spec §7):**
  - Mixed with movies, newest first, one card per show, with the show's poster.
  - A started, unfinished episode shows "S02E05 · 12 min left", and Play resumes it. After a finished episode the card shows "Next: S02E06", and Play starts that one.
  - The show leaves the row once its last aired episode is watched (`nextUp` is null).
- **TMDB TV ids overlap movie ids.** Show cards never get movie progress, availability or download data (`annotate` already guards this; keep it).
- **Movies unchanged:** every existing movie test keeps passing.
- After every task, `npm run typecheck` and `npx vitest run` pass. The real-WebTorrent tests can time out under full-suite load; if only those fail, re-run them alone.

## Review Focus

1. **A pack that holds this episode but not the next one** (`S01` pack at S01E10), and a show whose next season is announced but not on nCore. In the first case the card must switch to the next season's default version. In the second there is no next episode: "Back to the show", with no countdown and no dead button. Tests: Task 2 `next: the current pack lacks the next episode — the next season's default version` and `next: no seeded release has it — null`.
2. **Backing out of the end card** must stop the countdown for good for that episode. Pausing near the end must not auto-advance while the user is looking at a paused frame. Seeking back out of the last 30 s and in again must not re-arm a cancelled card. Tests: Task 5 `a dismissed card stays dismissed` and `the countdown does not run while paused`.
3. **A show whose last watched episode is the finale** must leave Continue watching, while an older half-watched movie stays. Test: Task 3 `a finished show leaves the row; movies and shows are ordered by recency`.
4. **Unwatching an old episode** must not move Play or the Continue card to that episode. Test: Task 1 `unwatching an episode does not make it the latest`.
5. **nCore auth errors while reading file lists** must surface (re-login flow), not quietly make every episode "Not available". Test: Task 1 `an nCore auth error while reading a file list is not swallowed`.

---

### Task 1: Review leftovers from Stages 2a/2b

**Files:**
- Modify: `src/series/progress.ts`, `src/series/releases.ts`, `src/series/episodes.ts`, `src/playback/subtitleFiles.ts`, `src/playback/manager.ts`
- Test: `tests/series/progress.test.ts`, `tests/series/fileLists.test.ts`, `tests/series/episodes.test.ts`, `tests/playback/subtitleFiles.test.ts`, `tests/playback/manager.multifile.test.ts`

**Interfaces:**
- Produces: no new names. `subtitlesForFile` uses `episodeOf` from `src/series/episodes.ts` instead of its own pattern.

- [ ] **Step 1: Failing tests.** Append each block to the named file.

`tests/series/progress.test.ts`:

```ts
describe('watched toggles', () => {
  it('unwatching an episode does not make it the latest', () => {
    let now = 100
    const store = new EpisodeProgressStore(openDb(':memory:'), () => now++)
    store.save({ showId: 1, season: 1, number: 7, position: 3000, duration: 3000 }) // watched, at 100
    store.setWatched({ showId: 1, season: 1, number: 1 }, false) // a fresh row: never "latest"
    store.setWatched({ showId: 1, season: 1, number: 7 }, false)
    expect(store.forShow(1).map((p) => p.number)).toEqual([7, 1])
    expect(store.get({ showId: 1, season: 1, number: 7 })?.updatedAt).toBe(100)
    expect(store.get({ showId: 1, season: 1, number: 1 })?.updatedAt).toBe(0)
  })

  it('marking an episode watched makes it the latest (the show continues after it)', () => {
    let now = 100
    const store = new EpisodeProgressStore(openDb(':memory:'), () => now++)
    store.save({ showId: 1, season: 1, number: 2, position: 600, duration: 3000 })
    store.setWatched({ showId: 1, season: 1, number: 5 }, true)
    expect(store.forShow(1)[0].number).toBe(5)
  })
})
```

`tests/series/fileLists.test.ts`:

```ts
describe('nCore auth', () => {
  it('an nCore auth error while reading a file list is not swallowed', async () => {
    const { svc, downloadTorrent } = setup()
    await svc.refresh(got)
    downloadTorrent.mockRejectedValueOnce(new NcoreAuthError())
    await expect(svc.prepareSeason(1399, 2, prefs)).rejects.toBeInstanceOf(NcoreAuthError)
  })
})
```

(Add `import { NcoreAuthError } from '../../src/errors.ts'` to the imports.)

`tests/series/episodes.test.ts`, inside `describe('episodeOf')`:

```ts
  it('a resolution is not an episode', () => {
    expect(episodeOf('Show - 105 [1920x1080].mkv')).toBeNull()
    expect(episodeOf('Show.1280x720.mkv')).toBeNull()
    expect(episodeOf('Show.3x07.720p.mkv')).toEqual({ season: 3, number: 7 })
  })
```

`tests/playback/subtitleFiles.test.ts`:

```ts
it('a name prefix is not a match: "Episode 1" does not take "Episode 10" subtitles', () => {
  const files = [f('S/Episode 1.mkv'), f('S/Episode 10.mkv'), f('S/Episode 1.hun.srt'), f('S/Episode 10.hun.srt')]
  expect(subtitlesForFile(files, [2, 3], 0)).toEqual([2])
  expect(subtitlesForFile(files, [2, 3], 1)).toEqual([3])
})
```

`tests/playback/manager.multifile.test.ts`, inside the describe:

```ts
  it('a sample file is not playable', async () => {
    const h = setup()
    const open = h.engine.open.getMockImplementation()!
    h.engine.open.mockImplementation(async (buf, key, opts) => {
      const t = await open(buf, key, opts)
      if (t.files.length === 2) t.files.push({ name: 'sample.mkv', path: 'M/Sample/sample.mkv', length: 50 })
      return t
    })
    await expect(h.mgr.start({ tmdbId: 1, torrentId: '42', fileIndex: 2 })).rejects.toBeInstanceOf(NotFoundError)
  })
```

Run: `npx vitest run tests/series tests/playback/subtitleFiles.test.ts tests/playback/manager.multifile.test.ts`. Expected: the five new tests FAIL.

- [ ] **Step 2: Implement.**

1. `src/series/progress.ts`, `setWatched`. Only marking watched counts as activity. Unwatching keeps the row's time, and a fresh row gets 0, so it never becomes "latest":

   ```ts
   setWatched(k: EpisodeKey, watched: boolean): EpisodeProgress {
     const prev = this.get(k)
     this.write({
       ...k, torrentId: prev?.torrentId ?? null, fileIndex: prev?.fileIndex ?? null,
       position: watched ? (prev?.position ?? 0) : 0, duration: prev?.duration ?? 0, watched,
       // Marking watched moves the show on (next-up after it); unwatching is a correction, not activity.
       updatedAt: watched ? this.now() : (prev?.updatedAt ?? 0),
     })
     return this.get(k)!
   }
   ```

2. `src/series/releases.ts`, in `readFilesNow`, the download/parse `catch`:

   ```ts
       } catch (err) {
         // Login trouble must reach the user (re-login), not look like "no episodes".
         if (err instanceof NcoreAuthError) throw err
         return false
       }
   ```

   Add `import { NcoreAuthError } from '../errors.ts'`.
3. `src/series/episodes.ts`: the pattern becomes

   ```ts
   const EPISODE = /s(\d{1,2})[ ._-]?e(\d{1,3})|(?<![\dx])(\d{1,2})x(\d{2})(?!\d)/i
   ```

   (`(?<![\dx])` keeps `1920x1080` from matching at `20x10`.) Export it as `EPISODE_PATTERN` only if Step 4 needs it. It doesn't: use `episodeOf`.
4. `src/playback/subtitleFiles.ts`:
   - Drop its own `EPISODE` and `episodeKey`. Import `episodeOf` from `../series/episodes.ts` and compare `` `${e.season}x${e.number}` `` strings built from `episodeOf(path)`.
   - Replace `if (sName.startsWith(base)) return true` with a match that must end at a non-alphanumeric character:

     ```ts
         if (sName.startsWith(base) && !/[a-z0-9]/.test(sName.charAt(base.length))) return true
     ```

5. `src/playback/manager.ts`, `sessionFile`: `if (!f || !isVideoFile(f.name) || /sample/i.test(f.path)) throw new NotFoundError(...)`.

- [ ] **Step 3: Verify.** Run `npx vitest run tests/series tests/playback && npm run typecheck`. Expected: PASS. The existing subtitle tests still pass: `show.s01e01.hun.srt` starts with `show.s01e01` followed by `.`.

- [ ] **Step 4: Commit**

```bash
git add src tests
git commit -m "fix(series): unwatch is not activity; nCore auth errors surface; resolutions are not episodes; exact subtitle base names; samples not playable"
```

---

### Task 2: Next episode on the server

**Files:**
- Modify: `src/series/nextUp.ts`, `src/api/shows.ts`, `tests/api/shows.test.ts`
- Test: `tests/series/progress.test.ts` (pure function), `tests/api/shows.test.ts` (route)

**Interfaces:**
- Consumes: `SeriesReleaseService.fileFor/prepareSeason/versions`, `pickEpisodeVersion`, `lastTorrent` (shows.ts), `tmdb.season`, `tmdb.showDetails`.
- Produces:
  - `nextEpisodeOf(cur: { season: number; number: number }, seasonEpisodes: number[], seasons: { number: number; episodeCount: number }[]): { season: number; number: number } | null` (nextUp.ts)
  - `interface NextEpisode { season: number; number: number; name: string | null; torrentId: string }`
  - `GET /api/shows/:id/episode/:s/:e/next?torrent=<id>` → `{ next: NextEpisode | null }`
  - `ShowsDeps.series` gains `'fileFor'`.

- [ ] **Step 1: Failing tests.**

`tests/series/progress.test.ts`:

```ts
import { nextEpisodeOf } from '../../src/series/nextUp.ts'

describe('nextEpisodeOf', () => {
  const seasons = [{ number: 1, episodeCount: 3 }, { number: 2, episodeCount: 2 }, { number: 3, episodeCount: 0 }, { number: 0, episodeCount: 5 }]
  it('the next one in the season (TMDB numbering may skip)', () => {
    expect(nextEpisodeOf({ season: 1, number: 1 }, [1, 2, 3], seasons)).toEqual({ season: 1, number: 2 })
    expect(nextEpisodeOf({ season: 1, number: 1 }, [1, 3], seasons)).toEqual({ season: 1, number: 3 })
  })
  it('after a season\'s last episode: the next regular season with episodes', () => {
    expect(nextEpisodeOf({ season: 1, number: 3 }, [1, 2, 3], seasons)).toEqual({ season: 2, number: 1 })
    expect(nextEpisodeOf({ season: 2, number: 2 }, [1, 2], seasons)).toBeNull() // season 3 has no episodes yet
  })
  it('specials do not continue into season 1', () => {
    expect(nextEpisodeOf({ season: 0, number: 5 }, [1, 2, 3, 4, 5], seasons)).toBeNull()
  })
})
```

`tests/api/shows.test.ts`: in `setup()`, give the fake `series` a `fileFor`:

```ts
    fileFor: vi.fn((torrentId: string, s: number, e: number) => (torrentId === 'pack' && s === 1 && e <= 2 ? e : null)),
```

Make the fake `tmdb.showDetails` return seasons `[{ number: 1, ..., episodeCount: 3 }, { number: 2, ..., episodeCount: 2 }]`, keeping the existing fields: add the second season object.

Make `series.versions` return for `(2, 1)` `[{ release: rel('s2', 30), kind: 'season', fileIndex: 0, sizeBytes: 2e9 }]`. Season 1 keeps its existing map, which has no versions for E03, and every other episode returns `[]`.

New tests:

```ts
  it('next: the same pack when it has the next episode', async () => {
    const { app } = setup()
    const body = (await app.inject('/api/shows/1399/episode/1/1/next?torrent=pack')).json()
    expect(body.next).toEqual({ season: 1, number: 2, name: 'A királyi út', torrentId: 'pack' })
  })

  it('next: the current pack lacks the next episode — the next season\'s default version', async () => {
    const { app, series } = setup()
    const body = (await app.inject('/api/shows/1399/episode/1/3/next?torrent=pack')).json()
    expect(series.prepareSeason).toHaveBeenCalledWith(1399, 2, expect.anything())
    expect(body.next).toMatchObject({ season: 2, number: 1, torrentId: 's2' })
  })

  it('next: no seeded release has it — null', async () => {
    const { app } = setup()
    expect((await app.inject('/api/shows/1399/episode/1/2/next?torrent=other')).json()).toEqual({ next: null }) // S01E03 has no versions
  })

  it('next: after the show\'s last episode — null', async () => {
    const { app } = setup()
    expect((await app.inject('/api/shows/1399/episode/2/2/next')).json()).toEqual({ next: null })
  })
```

For the fake TMDB `season(id, 2)`, return episodes 1 and 2 (names `'S2E1'`, `'S2E2'`); season 1 keeps episodes 1–3. The second test expects `name: 'S2E1'` under `toMatchObject`.

Run: `npx vitest run tests/series/progress.test.ts tests/api/shows.test.ts`. Expected: FAIL.

- [ ] **Step 2: Implement.**

`src/series/nextUp.ts`:

```ts
/**
 * The episode after `cur` (spec §7): the next one TMDB lists in its season, else episode 1 of the
 * next regular season that has episodes. Specials (season 0) do not continue anywhere.
 */
export function nextEpisodeOf(cur: { season: number; number: number }, seasonEpisodes: number[], seasons: { number: number; episodeCount: number }[]): { season: number; number: number } | null {
  if (cur.season === 0) {
    const n = seasonEpisodes.filter((x) => x > cur.number).sort((a, b) => a - b)[0]
    return n !== undefined ? { season: 0, number: n } : null
  }
  const inSeason = seasonEpisodes.filter((x) => x > cur.number).sort((a, b) => a - b)[0]
  if (inSeason !== undefined) return { season: cur.season, number: inSeason }
  const next = seasons.filter((s) => s.number > cur.season && s.episodeCount > 0).sort((a, b) => a.number - b.number)[0]
  return next ? { season: next.number, number: 1 } : null
}
```

Specials do continue within season 0 (S00E05 → S00E06 when listed). In the test, S00E05 is the last listed one, so the result is null.

`src/api/shows.ts`:
- `ShowsDeps.series` adds `'fileFor'` to its `Pick`.
- Export `interface NextEpisode { season: number; number: number; name: string | null; torrentId: string }`.
- Add the route:

  ```ts
  app.get<{ Params: { id: string; s: string; e: string }; Querystring: { torrent?: string } }>('/api/shows/:id/episode/:s/:e/next', async (req): Promise<{ next: NextEpisode | null }> => {
    const id = num(req.params.id, 'show')
    const s = num(req.params.s, 'season')
    const e = num(req.params.e, 'episode')
    const [show, season] = await Promise.all([tmdb404(deps.tmdb.showDetails(id), 'show'), tmdb404(deps.tmdb.season(id, s), 'season')])
    const n = nextEpisodeOf({ season: s, number: e }, season.episodes.map((x) => x.number), show.seasons)
    if (!n) return { next: null }
    const nextSeason = n.season === s ? season : await deps.tmdb.season(id, n.season).catch(() => null)
    const name = nextSeason?.episodes.find((x) => x.number === n.number)?.name ?? null
    // The playing pack first: the next episode continues in the same torrent.
    const current = req.query.torrent
    if (current && deps.series.fileFor(current, n.season, n.number) !== null) return { next: { ...n, name, torrentId: current } }
    try {
      await deps.series.prepareSeason(id, n.season, deps.getPrefs())
    } catch (err) {
      if (err instanceof NcoreAuthError) throw err
      req.log.warn({ err: String(err) }, 'next episode: series file lists')
    }
    const best = pickEpisodeVersion(deps.series.versions(id, n.season, n.number), deps.getPrefs(), lastTorrent(deps.episodes.forShow(id)))
    return { next: best ? { ...n, name, torrentId: best.release.torrentId } : null }
  })
  ```

  (import `nextEpisodeOf`).

- [ ] **Step 3: Verify.** Run `npx vitest run tests/series tests/api && npm run typecheck`. Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add src/series/nextUp.ts src/api/shows.ts tests/series/progress.test.ts tests/api/shows.test.ts
git commit -m "feat(series): next episode — same pack first, else the next season's default version"
```

---

### Task 3: Shows in "Continue watching"

**Files:**
- Modify: `src/series/progress.ts`, `src/api/browse.ts`, `src/main.ts`, `tests/api/browse.test.ts`
- Test: `tests/series/progress.test.ts`, `tests/api/browse.test.ts`

**Interfaces:**
- Consumes: `nextUp`, `EpisodeProgressStore`, `tmdb.showDetails`.
- Produces:
  - `EpisodeProgressStore.recentShows(limit = 20): { showId: number; updatedAt: number }[]` (newest first; rows with `updated_at = 0` excluded)
  - `CardMovie.episode: { season: number; number: number; position: number; duration: number } | null`
  - `BrowseDeps.episodes?: Pick<EpisodeProgressStore, 'recentShows' | 'forShow'>`
  - `annotate(db, progress, items, imdb?, imdbTv?)`: a show item may carry `continueEpisode`, which becomes `episode`, and `progress` gets `{ position, duration, watched: false }`.

- [ ] **Step 1: Failing tests.**

`tests/series/progress.test.ts`:

```ts
it('recentShows: one row per show, newest activity first, corrections (time 0) ignored', () => {
  let now = 10
  const store = new EpisodeProgressStore(openDb(':memory:'), () => now++)
  store.save({ showId: 1, season: 1, number: 1, position: 100, duration: 3000 })
  store.save({ showId: 2, season: 1, number: 1, position: 100, duration: 3000 })
  store.save({ showId: 1, season: 1, number: 2, position: 100, duration: 3000 })
  store.setWatched({ showId: 3, season: 1, number: 1 }, false)
  expect(store.recentShows()).toEqual([{ showId: 1, updatedAt: 12 }, { showId: 2, updatedAt: 11 }])
})
```

`tests/api/browse.test.ts`:
- `setup()` accepts `opts.episodes` and passes it through (it already spreads `opts` into the deps).
- The fake `showDetails` gets seasons `[{ number: 1, name: 'S1', episodeCount: 10, airYear: 2011, posterPath: null }]`.

```ts
  it('continue watching: shows (one card each, resume or next) mixed with movies by recency; finished shows leave', async () => {
    const db0 = openDb(':memory:')
    let t = Date.now() + 60_000
    const episodes = new EpisodeProgressStore(db0, () => t++) // newer than the movie, strictly increasing
    episodes.save({ showId: 1399, season: 1, number: 4, position: 3000, duration: 3000 }) // watched → next: S01E05
    episodes.save({ showId: 1400, season: 1, number: 2, position: 720, duration: 3000 }) // resume S01E02
    episodes.save({ showId: 1401, season: 1, number: 10, position: 3000, duration: 3000 }) // finale watched → leaves
    const { app, progress } = setup(false, { episodes })
    progress.save({ tmdbId: 50, position: 600, duration: 6000 })
    const row = (await app.inject('/api/browse/home')).json().rows[0]
    expect(row.id).toBe('continue')
    expect(row.items.map((i: { kind?: string; id: number }) => `${i.kind ?? 'movie'}-${i.id}`)).toEqual(['show-1400', 'show-1399', 'movie-50'])
    expect(row.items[0]).toMatchObject({ kind: 'show', episode: { season: 1, number: 2, position: 720, duration: 3000 }, progress: { position: 720, duration: 3000, watched: false }, availability: null })
    expect(row.items[1].episode).toMatchObject({ season: 1, number: 5, position: 0 })
    expect(row.items[2].episode).toBeNull()
  })

  it('a finished show leaves the row; movies and shows are ordered by recency', async () => {
    const db0 = openDb(':memory:')
    const episodes = new EpisodeProgressStore(db0, () => 1) // older than the movie (Date.now())
    episodes.save({ showId: 1399, season: 1, number: 3, position: 100, duration: 3000 })
    episodes.save({ showId: 1401, season: 1, number: 10, position: 3000, duration: 3000 })
    const { app, progress } = setup(false, { episodes })
    progress.save({ tmdbId: 50, position: 600, duration: 6000 })
    const row = (await app.inject('/api/browse/home')).json().rows[0]
    expect(row.items.map((i: { id: number }) => i.id)).toEqual([50, 1399])
  })
```

`EpisodeProgressStore` lives in its own database here, as the browse route only reads it. Widen the `opts` type of `setup` with `episodes?: Pick<EpisodeProgressStore, 'recentShows' | 'forShow'>`.

Run: `npx vitest run tests/series/progress.test.ts tests/api/browse.test.ts`. Expected: FAIL.

- [ ] **Step 2: Implement.**

`src/series/progress.ts`:

```ts
  /** Shows with recent activity, newest first (unwatch corrections, time 0, are not activity). */
  recentShows(limit = 20): { showId: number; updatedAt: number }[] {
    const rows = this.db.prepare('SELECT show_id, MAX(updated_at) AS at FROM episode_progress WHERE updated_at > 0 GROUP BY show_id ORDER BY at DESC LIMIT ?').all(limit) as { show_id: number; at: number }[]
    return rows.map((r) => ({ showId: r.show_id, updatedAt: r.at }))
  }
```

`src/api/browse.ts`:
- `CardMovie` gets

  ```ts
    /** Continue watching, shows: the episode its Play resumes / starts (position 0 = from the start). */
    episode: { season: number; number: number; position: number; duration: number } | null
  ```

- `BrowseDeps` gets `episodes?: Pick<EpisodeProgressStore, 'recentShows' | 'forShow'>`.
- Type for loaders: `type Item = MovieSummary & { continueEpisode?: CardMovie['episode'] }`. `RowSpec.load` returns `Promise<Item[]>`, and `annotate` takes `items: Item[]`.
- In `annotate`:
  - Shows map to `{ ...item, progress: e ? { position: e.position, duration: e.duration, watched: false } : null, availability: null, download: null, imdb: ..., episode: e }`, where `const e = item.continueEpisode ?? null`. Then delete `continueEpisode` from the output: build the object without it via destructuring, `const { continueEpisode, ...rest } = item`.
  - Movies get `episode: null`.
- Continue loader:

  ```ts
  /** One card per show: the episode Play resumes or starts; null once the last aired one is watched. */
  const showCard = async (showId: number): Promise<Item | null> => {
    const d = await tmdb.showDetails(showId)
    const history = deps.episodes!.forShow(showId)
    const up = nextUp(history, d.seasons)
    if (!up) return null
    const row = history.find((p) => p.season === up.season && p.number === up.number)
    const { id, title, originalTitle, year, overview, posterPath, backdropPath, rating, genreIds } = d
    return { id, title, originalTitle, year, overview, posterPath, backdropPath, rating, genreIds, kind: 'show', continueEpisode: { season: up.season, number: up.number, position: up.position, duration: row?.duration ?? 0 } }
  }

  const continueItems = async (): Promise<Item[]> => {
    const movies = progress.continueWatching().map((p) => ({ show: false, id: p.tmdbId, at: p.updatedAt }))
    const shows = (deps.episodes?.recentShows() ?? []).map((s) => ({ show: true, id: s.showId, at: s.updatedAt }))
    const order = [...movies, ...shows].sort((a, b) => b.at - a.at).slice(0, 20)
    const settled = await Promise.allSettled(order.map((o) => (o.show ? showCard(o.id) : tmdb.details(o.id))))
    return settled.flatMap((s) => (s.status === 'fulfilled' && s.value ? [s.value] : []))
  }
  ```

  The `continue` spec's `load` becomes `continueItems`.
- `src/main.ts`: `browse: { ..., episodes }`.

- [ ] **Step 3: Verify.** Run `npx vitest run tests/series tests/api && npm run typecheck`. Expected: PASS. The existing browse tests stay green: movie cards gain `episode: null`. Those tests use `toMatchObject`; if one uses `toEqual` on a whole card, add `episode: null` to its expectation.

- [ ] **Step 4: Commit**

```bash
git add src tests
git commit -m "feat(browse): shows in Continue watching — one card per show, resume or next episode, mixed with movies by recency"
```

---

### Task 4: Continue cards and the hero on the home page

**Files:**
- Modify: `web/src/episodes.ts`, `web/src/components/Card.tsx`, `web/src/components/Hero.tsx`, `web/src/styles.css`
- Test: `tests/web/episodes.test.ts`

**Interfaces:**
- Consumes: Task 3 `CardMovie.episode`; `watchUrl`, `episodeCode` (web/src/player/target.ts).
- Produces:
  - `continueLabel(ep: NonNullable<CardMovie['episode']>): string`
  - `heroPlayHref(movie: { id: number; kind?: 'movie' | 'show'; episode?: CardMovie['episode'] }): string`

- [ ] **Step 1: Failing test** — append to `tests/web/episodes.test.ts`:

```ts
import { continueLabel, heroPlayHref } from '../../web/src/episodes.ts'

it('continue card label', () => {
  expect(continueLabel({ season: 2, number: 5, position: 2280, duration: 3000 })).toBe('S02E05 · 12 min left')
  expect(continueLabel({ season: 2, number: 6, position: 0, duration: 0 })).toBe('Next: S02E06')
  expect(continueLabel({ season: 2, number: 5, position: 2990, duration: 3000 })).toBe('S02E05 · 1 min left')
})

it('hero Play target', () => {
  expect(heroPlayHref({ id: 603 })).toBe('/movie/603?play=1')
  expect(heroPlayHref({ id: 1399, kind: 'show', episode: null })).toBe('/show/1399')
  expect(heroPlayHref({ id: 1399, kind: 'show', episode: { season: 2, number: 5, position: 2280, duration: 3000 } })).toBe('/watch/show/1399/2/5')
})
```

Run: `npx vitest run tests/web/episodes.test.ts`. Expected: FAIL.

- [ ] **Step 2: Implement** — `web/src/episodes.ts`:

```ts
import type { CardMovie } from './api.ts'
import { watchUrl } from './player/target.ts'

/** "S02E05 · 12 min left" for a started episode, "Next: S02E06" otherwise. */
export function continueLabel(ep: NonNullable<CardMovie['episode']>): string {
  const code = episodeCode(ep.season, ep.number)
  if (ep.position > 0 && ep.duration > 0) return `${code} · ${Math.max(1, Math.round((ep.duration - ep.position) / 60))} min left`
  return `Next: ${code}`
}

/** Where the home hero's Play goes: a movie's page (autoplay), a show's episode, else the show page. */
export function heroPlayHref(m: { id: number; kind?: 'movie' | 'show'; episode?: CardMovie['episode'] }): string {
  if (m.kind !== 'show') return `/movie/${m.id}?play=1`
  if (!m.episode) return `/show/${m.id}`
  return watchUrl({ kind: 'episode', showId: m.id, season: m.episode.season, number: m.episode.number }, null)
}
```

(Merge the imports with the file's existing ones. The player resumes from the server-side position, so the URL needs no `t`.)

- `web/src/components/Card.tsx`: inside `card__meta`, after the facts line, add `{movie.episode && <span className="card__episode">{continueLabel(movie.episode)}</span>}`. The progress bar already shows from `movie.progress`.
- `web/src/components/Hero.tsx`: Play becomes `<Link to={heroPlayHref(movie)} ...>`. Keep the same node, as the comment requires. When `movie.episode` is set, the text after the title facts reads `{movie.episode && <p className="hero__episode">{continueLabel(movie.episode)}</p>}`.
- `web/src/styles.css`, next to the `.card__meta` rules:

  ```css
  .card__episode { display: block; font-size: 12px; color: var(--muted); margin-top: 2px; }
  .hero__episode { margin: 4px 0 0; font-weight: 600; }
  ```

- [ ] **Step 3: Verify.** Run `npx vitest run tests/web && npm run typecheck && npm run build 2>&1 | tail -1`. Expected: PASS, build OK.

- [ ] **Step 4: Commit**

```bash
git add web/src tests/web/episodes.test.ts
git commit -m "feat(web): Continue watching show cards (S02E05 · 12 min left / Next: S02E06); hero Play resumes the episode"
```

---

### Task 5: End card, countdown and ⏭ in the player

**Files:**
- Create: `web/src/player/endCard.ts`, `web/src/player/NextEpisodeCard.tsx`
- Modify: `web/src/api.ts`, `web/src/pages/Player.tsx`, `web/src/player/Controls.tsx`, `web/src/styles.css`
- Test: `tests/web/endCard.test.ts`

**Interfaces:**
- Consumes: Task 2 route and `NextEpisode`; `MediaControl` (`time()`, `paused()`, `subscribe`), `watchUrl`, `episodeCode`.
- Produces:
  - `END_CARD_SEC = 30`, `COUNTDOWN_SEC = 10`
  - `endCardVisible(time: number, duration: number, dismissed: boolean): boolean`
  - `countdownTick(left: number, paused: boolean, elapsedSec: number): number`
  - `api.nextEpisode(id, s, e, torrentId)`
  - `Controls` prop `onNextEpisode?: () => void`

- [ ] **Step 1: Failing test** — `tests/web/endCard.test.ts`:

```ts
import { it, expect } from 'vitest'
import { COUNTDOWN_SEC, countdownTick, endCardVisible } from '../../web/src/player/endCard.ts'

it('visible in the last 30 s of an episode, unless dismissed or the duration is implausible', () => {
  expect(endCardVisible(3000 - 31, 3000, false)).toBe(false)
  expect(endCardVisible(3000 - 30, 3000, false)).toBe(true)
  expect(endCardVisible(3000, 3000, false)).toBe(true)
  expect(endCardVisible(2990, 3000, true)).toBe(false)
  expect(endCardVisible(100, 110, false)).toBe(false) // < 2 min: bad metadata
  expect(endCardVisible(0, 0, false)).toBe(false)
})

it('the countdown does not run while paused', () => {
  expect(countdownTick(COUNTDOWN_SEC, false, 0.25)).toBe(COUNTDOWN_SEC - 0.25)
  expect(countdownTick(5, true, 3)).toBe(5)
  expect(countdownTick(0.1, false, 0.25)).toBe(0)
})
```

Also, in the same file, a test for the "dismissed stays dismissed" rule. It is a property of `endCardVisible` with the `dismissed` flag, which the Player keeps per episode:

```ts
it('a dismissed card stays dismissed (seeking back out and in does not re-arm it)', () => {
  const dismissed = true
  expect(endCardVisible(2900, 3000, dismissed)).toBe(false)
  expect(endCardVisible(2990, 3000, dismissed)).toBe(false)
})
```

Run: `npx vitest run tests/web/endCard.test.ts`. Expected: FAIL.

- [ ] **Step 2: Implement** — `web/src/player/endCard.ts`:

```ts
/** The end card appears this many seconds before an episode ends (spec §7). */
export const END_CARD_SEC = 30
/** …and counts down this long before playing the next episode. */
export const COUNTDOWN_SEC = 10
/** Shorter "episodes" are bad metadata: no end card. */
const MIN_EPISODE_SEC = 120

export function endCardVisible(time: number, duration: number, dismissed: boolean): boolean {
  if (dismissed || !(duration >= MIN_EPISODE_SEC)) return false
  return duration - time <= END_CARD_SEC
}

/** Seconds left after `elapsedSec` more; frozen while paused (no auto-advance on a paused frame). */
export function countdownTick(left: number, paused: boolean, elapsedSec: number): number {
  return paused ? left : Math.max(0, left - elapsedSec)
}
```

`web/src/api.ts`:
- Import `NextEpisode` from `../../src/api/shows.ts` and re-export it.
- Add:

  ```ts
  nextEpisode: (id: number, s: number, e: number, torrentId: string) => request<{ next: NextEpisode | null }>('GET', `/api/shows/${id}/episode/${s}/${e}/next?torrent=${encodeURIComponent(torrentId)}`),
  ```

`web/src/player/NextEpisodeCard.tsx`:

```tsx
import { useEffect, useRef, useState } from 'react'
import type { NextEpisode } from '../api.ts'
import type { MediaControl } from './media.ts'
import { COUNTDOWN_SEC, countdownTick, endCardVisible } from './endCard.ts'
import { episodeCode } from './target.ts'

interface Props {
  media: MediaControl | null
  duration: number
  /** undefined: still resolving; null: there is no next episode. */
  next: NextEpisode | null | undefined
  dismissed: boolean
  onVisibleChange: (visible: boolean) => void
  onPlayNext: () => void
  onBackToShow: () => void
}

/** Episode end card (spec §7): next episode with a countdown, or "Back to the show". */
export function NextEpisodeCard(p: Props) {
  const [visible, setVisible] = useState(false)
  const [left, setLeft] = useState(COUNTDOWN_SEC)
  const btn = useRef<HTMLButtonElement>(null)
  const fired = useRef(false)

  // Visibility follows the playhead; reaching the end plays the next episode at once.
  useEffect(() => {
    const m = p.media
    if (!m) return
    const check = () => setVisible(endCardVisible(m.time(), p.duration, p.dismissed))
    check()
    return m.subscribe((ev) => {
      if (ev === 'ended' && p.next && !p.dismissed && !fired.current) { fired.current = true; p.onPlayNext() }
      else check()
    })
  }, [p.media, p.duration, p.dismissed, p.next, p.onPlayNext])

  useEffect(() => { p.onVisibleChange(visible) }, [visible, p.onVisibleChange])

  // On appearing: focus the button (TV remote) and restart the countdown.
  useEffect(() => {
    if (!visible) return
    setLeft(COUNTDOWN_SEC)
    btn.current?.focus({ preventScroll: true })
  }, [visible])

  useEffect(() => {
    if (!visible || !p.next) return
    const id = setInterval(() => setLeft((l) => countdownTick(l, p.media?.paused() ?? true, 0.25)), 250)
    return () => clearInterval(id)
  }, [visible, p.next, p.media])

  useEffect(() => {
    if (visible && p.next && left === 0 && !fired.current) { fired.current = true; p.onPlayNext() }
  }, [visible, p.next, left, p.onPlayNext])

  if (!visible || p.next === undefined) return null
  return (
    <div className="end-card" role="dialog" aria-label={p.next ? 'Next episode' : 'Episode finished'}>
      {p.next ? (
        <>
          <span className="end-card__label">Next episode</span>
          <strong className="end-card__title">{episodeCode(p.next.season, p.next.number)}{p.next.name ? ` – ${p.next.name}` : ''}</strong>
          <button ref={btn} className="btn btn--primary" onClick={() => { if (!fired.current) { fired.current = true; p.onPlayNext() } }}>
            ▶ Play now ({Math.ceil(left)})
          </button>
        </>
      ) : (
        <button ref={btn} className="btn btn--primary" onClick={p.onBackToShow}>Back to the show</button>
      )}
    </div>
  )
}
```

`web/src/player/Controls.tsx`:
- Add the prop `/** Episodes: ⏭ next episode (absent: no button). */ onNextEpisode?: () => void`.
- After the forward-10 button: `{p.onNextEpisode && <button className="icon-btn" onClick={p.onNextEpisode} aria-label="Next episode">⏭</button>}`.

`web/src/pages/Player.tsx`:
1. State:

   ```ts
   const [nextEp, setNextEp] = useState<NextEpisode | null | undefined>(undefined)
   const [endDismissed, setEndDismissed] = useState(false)
   const endCardRef = useRef(false)
   ```

   Reset both state values when the episode changes: `useEffect(() => { setNextEp(undefined); setEndDismissed(false) }, [target])`.
2. Resolve the next episode once a session plays:

   ```ts
   useEffect(() => {
     if (target.kind !== 'episode' || !session) return
     let cancelled = false
     api.nextEpisode(target.showId, target.season, target.number, session.torrentId)
       .then((r) => { if (!cancelled) setNextEp(r.next) }, () => { if (!cancelled) setNextEp(null) })
     return () => { cancelled = true }
   }, [target, session?.torrentId])
   ```

3. Actions (stable callbacks):

   ```ts
   const playNext = useCallback(() => {
     if (target.kind !== 'episode' || !nextEp) return
     navigate(watchUrl({ kind: 'episode', showId: target.showId, season: nextEp.season, number: nextEp.number }, nextEp.torrentId), { replace: true })
   }, [target, nextEp, navigate])
   const backToShow = useCallback(() => navigate(backUrl(target)), [target, navigate])
   const onEndCardVisible = useCallback((v: boolean) => { endCardRef.current = v }, [])
   ```

4. Key handling: at the top of the `action === 'back'` branch in `onKeyRef.current`:

   ```ts
   if (endCardRef.current && !endDismissed) { setEndDismissed(true); endCardRef.current = false; e.preventDefault(); return }
   ```

5. Render: inside the shell, after `Controls`:

   ```tsx
   {session && target.kind === 'episode' && (
     // Keyed per episode: a fresh card (countdown, "already advanced" flag) for every episode.
     <NextEpisodeCard key={`${target.season}x${target.number}`} media={media} duration={session.duration} next={nextEp} dismissed={endDismissed}
       onVisibleChange={onEndCardVisible} onPlayNext={playNext} onBackToShow={backToShow} />
   )}
   ```

   Pass `onNextEpisode={target.kind === 'episode' && nextEp ? playNext : undefined}` to `Controls`.
6. Moving to the next episode keeps the Player mounted. The restart effect already reports the old session's progress (the 90 % watched rule applies) and starts the new one, because `start` depends on `epSeason`/`epNumber`. Nothing else is needed.

`web/src/styles.css`:

```css
.end-card { position: absolute; right: 48px; bottom: 120px; z-index: 30; display: grid; gap: 8px; justify-items: start; max-width: 420px;
  padding: 20px 24px; border-radius: var(--radius); background: rgba(20, 20, 20, .92); box-shadow: 0 12px 40px rgba(0, 0, 0, .6); }
.end-card__label { color: var(--muted); font-size: 13px; text-transform: uppercase; letter-spacing: .06em; }
.end-card__title { font-size: 20px; }
@media (max-width: 640px) { .end-card { right: 16px; left: 16px; bottom: 96px; } }
```

Check that the player shell is `position: relative` (`grep -n "\.player\b\|\.player {" web/src/styles.css`). If it isn't, put `.end-card` under the shell's own positioned wrapper.

- [ ] **Step 3: Verify.** Run `npx vitest run tests/web && npm run typecheck && npm run build 2>&1 | tail -1`. Expected: PASS, build OK.

- [ ] **Step 4: Manual check (local, port 8083 — never the NAS):**
  - Play a GoT episode from a pack and seek to 0:45 before the end. The card appears with "S01E03 – …" and counts down from 10.
  - Pause: the countdown freezes. Resume: at 0 the next episode plays in the same torrent.
  - Back on the card hides it, and seeking around the end does not bring it back.
  - On S08E06, the card shows "Back to the show".
  - ⏭ jumps to the next episode.
  - On the home page, Continue watching shows the GoT card "S01E04 · … min left" or "Next: …", and the hero's Play resumes it.

- [ ] **Step 5: Commit**

```bash
git add web/src tests/web/endCard.test.ts
git commit -m "feat(web): episode end card with countdown, Back cancels, ⏭ next episode in the player"
```

---

## After Stage 3a

Stage 3b covers per-episode downloads:
- full-mode packs selecting only the chosen files;
- `downloads` / `cache_entries` keyed per file;
- "Download for later" / "Download & seed" in the episode version picker;
- Torrents and Downloads pages labelled "Show · S02E05", with episode-file sizes.
