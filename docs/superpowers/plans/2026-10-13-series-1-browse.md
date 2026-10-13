# Series — Stage 1: Browse Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Series appear in nStream next to movies (home rows, series genre rows, search, genres page), and every show has a page with its seasons and episodes. Playback of episodes comes in Stage 2.

**Architecture:** The TMDB client gains TV methods that map shows onto the existing `MovieSummary` shape with `kind: 'show'` (absent = movie, so movie code and tests stay untouched). The browse API mixes TV rows and TV genre rows into the paged home, the grids, the genres directory and a TMDB multi-search. A new `/api/shows` API serves show details and seasons. IMDb scores for shows use their own TMDB→IMDb table, because TMDB movie and TV ids can collide. On the web, cards route by kind, carry a "Series" tag, and a new `/show/:id` page lists seasons and episodes.

**Tech Stack:** Node ≥ 25 (native TS), Fastify 5, `node:sqlite`, Vitest, React 19 + React Router 7, TMDB v3 API.

**Spec:** `docs/superpowers/specs/2026-10-13-series-design.md` (§8 API and §9 Web UI; this plan covers the browse parts only).

## Global Constraints

- Erasable TypeScript only (no enums, no parameter properties); `import type` for types; relative imports end in `.ts`.
- Schema changes are **appended** to `MIGRATIONS` in `src/db/index.ts` (the NAS database must keep working).
- Movies must behave exactly as before. `kind` is optional on `MovieSummary`; absent means movie.
- UI chrome stays English; row titles follow `lang` (hu/en) like the existing ones.
- TMDB caching via `cachedJson` with the existing TTLs: lists 6 h, details 7 days, search 24 h. Season episode lists use the 6 h list TTL, because airing seasons change.
- `npm run typecheck` and `npx vitest run` pass at the end of every task.

## Review Focus

1. **Movie/show id collisions:** TMDB movie 1399 and TV 1399 are different titles. Progress, availability, downloads and IMDb mapping must never cross over. Tests: Task 2 `movie and TV mappings never collide`, Task 3 `shows never pick up a movie's progress or availability`.
2. **The "Only available" filter** must not hide every series (they have no availability yet). Test: Task 5 `passesAvailability`.
3. **Specials (season 0)** must not become the default season. Test: Task 1 `showDetails maps seasons, specials last`.
4. **Same-named genres** (e.g. "Krimi" for movies and TV) must stay distinguishable on the home page. Test: Task 3 `tv genre rows are labelled as series`.
5. **A season TMDB doesn't know** returns 404, not 500. Test: Task 4 `unknown season → 404`.

---

### Task 1: TMDB TV client

**Files:**
- Modify: `src/tmdb/client.ts`
- Test: `tests/tmdb/client.test.ts`

**Interfaces:**
- Produces:
  - `MovieSummary.kind?: 'movie' | 'show'`
  - `type TvListKind = 'trending' | 'popular' | 'top_rated'`
  - `SeasonSummary { number; name; episodeCount; airYear: number | null; posterPath: string | null }`
  - `ShowDetails extends MovieSummary { kind: 'show'; imdbId: string | null; genres: Genre[]; cast: CastMember[]; trailerKey: string | null; lastYear: number | null; inProduction: boolean; seasons: SeasonSummary[] }`
  - `Episode { number; name; overview; stillPath: string | null; runtime: number | null; airDate: string | null; rating: number }`
  - `SeasonDetails { showId: number; number: number; name: string; overview: string; episodes: Episode[] }`
  - `TmdbClient.tvList(kind, page = 1)`, `discoverTvGenre(id, page = 1)`, `tvGenres()`, `showDetails(id)`, `season(showId, n)`, `searchMulti(query, page = 1)`

- [ ] **Step 1: Write the failing tests** — append inside `describe('TmdbClient', …)` in `tests/tmdb/client.test.ts`:

```ts
  it('tv lists and genre discovery map shows with kind "show"', async () => {
    const show = { id: 1399, name: 'Trónok harca', original_name: 'Game of Thrones', first_air_date: '2011-04-17', overview: 'o', poster_path: '/p.jpg', backdrop_path: '/b.jpg', vote_average: 8.5, genre_ids: [18] }
    const { client, urls } = setup('abc', { '/3/trending/tv/week': { results: [show] }, '/3/tv/popular': { results: [show] }, '/3/discover/tv': { results: [show] } })
    const [s] = await client.tvList('trending')
    expect(s).toEqual({ id: 1399, title: 'Trónok harca', originalTitle: 'Game of Thrones', year: 2011, overview: 'o', posterPath: '/p.jpg', backdropPath: '/b.jpg', rating: 8.5, genreIds: [18], kind: 'show' })
    await client.tvList('popular', 2)
    await client.discoverTvGenre(80, 3)
    expect(urls.map((u) => u.pathname)).toEqual(['/3/trending/tv/week', '/3/tv/popular', '/3/discover/tv'])
    expect(urls[1].searchParams.get('page')).toBe('2')
    expect(Object.fromEntries(urls[2].searchParams)).toMatchObject({ with_genres: '80', sort_by: 'popularity.desc', page: '3' })
  })

  it('tvGenres reads the TV genre list', async () => {
    const { client, urls } = setup('abc', { '/3/genre/tv/list': { genres: [{ id: 80, name: 'Krimi' }] } })
    expect(await client.tvGenres()).toEqual([{ id: 80, name: 'Krimi' }])
    expect(urls[0].pathname).toBe('/3/genre/tv/list')
  })

  it('showDetails maps seasons, specials last, IMDb id, trailer and years', async () => {
    const { client, urls } = setup('abc', {
      '/3/tv/1399': {
        id: 1399, name: 'Trónok harca', original_name: 'Game of Thrones', first_air_date: '2011-04-17', last_air_date: '2019-05-19', in_production: false,
        overview: 'o', poster_path: null, backdrop_path: '/b.jpg', vote_average: 8.5, genres: [{ id: 18, name: 'Dráma' }],
        external_ids: { imdb_id: 'tt0944947' },
        credits: { cast: [{ name: 'Emilia Clarke', character: 'Daenerys', profile_path: null }] },
        videos: { results: [{ site: 'YouTube', type: 'Trailer', key: 'KPLWWIOCOOQ' }] },
        seasons: [
          { season_number: 0, name: 'Specials', episode_count: 15, air_date: '2010-12-05', poster_path: null },
          { season_number: 1, name: '1. évad', episode_count: 10, air_date: '2011-04-17', poster_path: '/s1.jpg' },
          { season_number: 2, name: '2. évad', episode_count: 10, air_date: '2012-04-01', poster_path: null },
        ],
      },
    })
    const d = await client.showDetails(1399)
    expect(d).toMatchObject({ kind: 'show', title: 'Trónok harca', year: 2011, lastYear: 2019, inProduction: false, imdbId: 'tt0944947', trailerKey: 'KPLWWIOCOOQ' })
    expect(d.seasons.map((s) => s.number)).toEqual([1, 2, 0])
    expect(d.seasons[0]).toEqual({ number: 1, name: '1. évad', episodeCount: 10, airYear: 2011, posterPath: '/s1.jpg' })
    expect(urls[0].searchParams.get('append_to_response')).toBe('credits,videos,external_ids')
  })

  it('season maps episodes', async () => {
    const { client, urls } = setup('abc', {
      '/3/tv/1399/season/1': {
        season_number: 1, name: '1. évad', overview: 'so',
        episodes: [{ episode_number: 1, name: 'Közeleg a tél', overview: 'eo', still_path: '/e1.jpg', runtime: 62, air_date: '2011-04-17', vote_average: 8.1 }],
      },
    })
    expect(await client.season(1399, 1)).toEqual({
      showId: 1399, number: 1, name: '1. évad', overview: 'so',
      episodes: [{ number: 1, name: 'Közeleg a tél', overview: 'eo', stillPath: '/e1.jpg', runtime: 62, airDate: '2011-04-17', rating: 8.1 }],
    })
    expect(urls[0].pathname).toBe('/3/tv/1399/season/1')
  })

  it('searchMulti returns movies and shows, drops people', async () => {
    const { client } = setup('abc', {
      '/3/search/multi': { results: [
        { media_type: 'movie', id: 603, title: 'Mátrix', original_title: 'The Matrix', release_date: '1999-03-31', vote_average: 8.2, genre_ids: [] },
        { media_type: 'tv', id: 1399, name: 'Trónok harca', original_name: 'Game of Thrones', first_air_date: '2011-04-17', vote_average: 8.5, genre_ids: [] },
        { media_type: 'person', id: 1, name: 'Keanu Reeves' },
      ] },
    })
    const r = await client.searchMulti('  Mátrix ')
    expect(r.map((x) => [x.id, x.kind ?? 'movie'])).toEqual([[603, 'movie'], [1399, 'show']])
  })
```

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run tests/tmdb/client.test.ts`
Expected: the five new tests FAIL (`client.tvList is not a function`, …).

- [ ] **Step 3: Implement** in `src/tmdb/client.ts`.

Extend `MovieSummary` (after `genreIds`):

```ts
  /** 'show' for a TV series; absent (or 'movie') for a movie. */
  kind?: 'movie' | 'show'
```

Add the types after `ListKind`:

```ts
export type TvListKind = 'trending' | 'popular' | 'top_rated'

export interface SeasonSummary {
  number: number
  name: string
  episodeCount: number
  airYear: number | null
  posterPath: string | null
}

export interface ShowDetails extends MovieSummary {
  kind: 'show'
  imdbId: string | null
  genres: Genre[]
  cast: CastMember[]
  trailerKey: string | null
  lastYear: number | null
  inProduction: boolean
  /** Regular seasons in order, specials (season 0) last. */
  seasons: SeasonSummary[]
}

export interface Episode {
  number: number
  name: string
  overview: string
  stillPath: string | null
  runtime: number | null
  airDate: string | null
  rating: number
}

export interface SeasonDetails {
  showId: number
  number: number
  name: string
  overview: string
  episodes: Episode[]
}
```

Add the mappers after `toDetails`:

```ts
const yearOf = (date: unknown): number | null => (date ? Number(String(date).slice(0, 4)) || null : null)

function toShowSummary(r: Raw): MovieSummary {
  return {
    id: r.id,
    title: r.name ?? r.original_name ?? '',
    originalTitle: r.original_name ?? r.name ?? '',
    year: yearOf(r.first_air_date),
    overview: r.overview ?? '',
    posterPath: r.poster_path ?? null,
    backdropPath: r.backdrop_path ?? null,
    rating: r.vote_average ?? 0,
    genreIds: r.genre_ids ?? (r.genres ?? []).map((g: Genre) => g.id),
    kind: 'show',
  }
}

function toShowDetails(r: Raw, overview: string): ShowDetails {
  const trailer = (r.videos?.results ?? []).find((v: Raw) => v.site === 'YouTube' && v.type === 'Trailer')
  const seasons: SeasonSummary[] = (r.seasons ?? []).map((s: Raw) => ({
    number: s.season_number,
    name: s.name ?? '',
    episodeCount: s.episode_count ?? 0,
    airYear: yearOf(s.air_date),
    posterPath: s.poster_path ?? null,
  }))
  seasons.sort((a, b) => (a.number === 0 ? 1 : b.number === 0 ? -1 : a.number - b.number))
  return {
    ...toShowSummary(r),
    kind: 'show',
    overview,
    imdbId: r.external_ids?.imdb_id ?? null,
    genres: (r.genres ?? []).map((g: Raw) => ({ id: g.id, name: g.name })),
    cast: (r.credits?.cast ?? []).slice(0, 12).map((c: Raw) => ({ name: c.name, character: c.character ?? '', profilePath: c.profile_path ?? null })),
    trailerKey: trailer?.key ?? null,
    lastYear: yearOf(r.last_air_date),
    inProduction: Boolean(r.in_production),
    seasons,
  }
}
```

Give `cachedList` a mapper parameter (default `toSummary`):

```ts
  private cachedList(key: string, path: string, params: Record<string, string>, ttl: number, map: (r: Raw) => MovieSummary | null = toSummary): Promise<MovieSummary[]> {
    const lang = this.opts.getLang()
    return cachedJson(this.opts.db, `${key}:${lang}`, ttl, this.now(), async () => {
      const raw = await this.get(path, params)
      return (raw.results ?? []).map(map).filter((m: MovieSummary | null): m is MovieSummary => m !== null)
    })
  }
```

Add the methods after `details`:

```ts
  tvList(kind: TvListKind, page = 1): Promise<MovieSummary[]> {
    const path = kind === 'trending' ? '/3/trending/tv/week' : `/3/tv/${kind}`
    return this.cachedList(`tvlist:${kind}:${page}`, path, { page: String(page) }, LIST_TTL, toShowSummary)
  }

  discoverTvGenre(genreId: number, page = 1): Promise<MovieSummary[]> {
    return this.cachedList(
      `tvgenre:${genreId}:${page}`,
      '/3/discover/tv',
      { with_genres: String(genreId), sort_by: 'popularity.desc', 'vote_count.gte': '100', page: String(page) },
      LIST_TTL,
      toShowSummary,
    )
  }

  tvGenres(): Promise<Genre[]> {
    const lang = this.opts.getLang()
    return cachedJson(this.opts.db, `tvgenres:${lang}`, LONG_TTL, this.now(), async () => {
      const raw = await this.get('/3/genre/tv/list', {})
      return (raw.genres ?? []).map((g: Raw) => ({ id: g.id, name: g.name }))
    })
  }

  showDetails(id: number): Promise<ShowDetails> {
    const lang = this.opts.getLang()
    return cachedJson(this.opts.db, `tv:${id}:${lang}`, LONG_TTL, this.now(), async () => {
      const raw = await this.get(`/3/tv/${id}`, { append_to_response: 'credits,videos,external_ids', include_video_language: `${lang},en,null` })
      let overview: string = raw.overview ?? ''
      if (!overview && lang !== 'en') overview = (await this.get(`/3/tv/${id}`, {}, 'en-US')).overview ?? ''
      return toShowDetails(raw, overview)
    })
  }

  /** Episode lists change while a season airs: list TTL, not the long one. */
  season(showId: number, n: number): Promise<SeasonDetails> {
    const lang = this.opts.getLang()
    return cachedJson(this.opts.db, `season:${showId}:${n}:${lang}`, LIST_TTL, this.now(), async () => {
      const raw = await this.get(`/3/tv/${showId}/season/${n}`, {})
      return {
        showId,
        number: raw.season_number ?? n,
        name: raw.name ?? '',
        overview: raw.overview ?? '',
        episodes: (raw.episodes ?? []).map((e: Raw) => ({
          number: e.episode_number,
          name: e.name ?? '',
          overview: e.overview ?? '',
          stillPath: e.still_path ?? null,
          runtime: e.runtime ?? null,
          airDate: e.air_date ?? null,
          rating: e.vote_average ?? 0,
        })),
      }
    })
  }

  /** Movies and shows in one search (people dropped). */
  searchMulti(query: string, page = 1): Promise<MovieSummary[]> {
    const q = query.trim().toLowerCase()
    return this.cachedList(`multi:${q}:${page}`, '/3/search/multi', { query: q, include_adult: 'false', page: String(page) }, SEARCH_TTL, (r) =>
      r.media_type === 'movie' ? toSummary(r) : r.media_type === 'tv' ? toShowSummary(r) : null,
    )
  }
```

- [ ] **Step 4: Run the tests**

Run: `npx vitest run tests/tmdb && npm run typecheck`
Expected: PASS (the existing list test still gets no `kind` for movies).

- [ ] **Step 5: Commit**

```bash
git add src/tmdb/client.ts tests/tmdb/client.test.ts
git commit -m "feat(tmdb): TV lists, genres, show details, seasons and multi-search"
```

---

### Task 2: IMDb ids for shows (own table)

**Files:**
- Modify: `src/db/index.ts` (append migration), `src/library/imdbScores.ts`
- Test: `tests/library/imdbScores.test.ts`, `tests/db/index.test.ts`

**Interfaces:**
- Consumes: `ImdbScores` (existing)
- Produces: `ImdbScoresOptions.table?: 'tmdb_imdb' | 'tmdb_tv_imdb'` (default `'tmdb_imdb'`); table `tmdb_tv_imdb (tmdb_id INTEGER PRIMARY KEY, imdb_id TEXT, fetched_at INTEGER NOT NULL)`

- [ ] **Step 1: Failing test** — append to `tests/library/imdbScores.test.ts` (inside the describe):

```ts
  it('movie and TV mappings never collide (TMDB ids overlap across the two)', async () => {
    const db = openDb(':memory:')
    const ratings = { many: (ids: string[]) => new Map(ids.map((i) => [i, { rating: 8, votes: 10 }])) }
    const movies = new ImdbScores({ db, ratings, details: async () => ({ imdbId: 'tt-movie' }), now: () => 1 })
    const shows = new ImdbScores({ db, ratings, details: async () => ({ imdbId: 'tt-show' }), table: 'tmdb_tv_imdb', now: () => 1 })
    movies.forTmdb([1399])
    shows.forTmdb([1399])
    await movies.idle()
    await shows.idle()
    expect(movies.forTmdb([1399]).get(1399)?.imdbId).toBe('tt-movie')
    expect(shows.forTmdb([1399]).get(1399)?.imdbId).toBe('tt-show')
  })
```

Run: `npx vitest run tests/library/imdbScores.test.ts`. Expected: FAIL (both get the same id, or there is a type error on `table`).

- [ ] **Step 2: Migration.** Append to `MIGRATIONS` in `src/db/index.ts`:

```ts
  // TMDB TV → IMDb ids (TV and movie TMDB ids overlap, so a separate table). Additive.
  `
  CREATE TABLE tmdb_tv_imdb (tmdb_id INTEGER PRIMARY KEY, imdb_id TEXT, fetched_at INTEGER NOT NULL);
  `,
```

In `tests/db/index.test.ts`:
- `toBe(5)` → `toBe(6)` (three places);
- add `'tmdb_tv_imdb'` to the expected table list, after `'tmdb_imdb'`;
- in the v3 test, add `DROP TABLE tmdb_tv_imdb;` to the `DROP TABLE imdb_ratings; …` line.

- [ ] **Step 3: Implement** — in `src/library/imdbScores.ts`:
- add `table?: 'tmdb_imdb' | 'tmdb_tv_imdb'` to `ImdbScoresOptions`;
- add a field `private readonly table: string` set in the constructor to `opts.table ?? 'tmdb_imdb'`;
- replace the literal `tmdb_imdb` in both SQL strings (`SELECT … FROM tmdb_imdb …` and `INSERT INTO tmdb_imdb …`) with `${this.table}`. The value is one of two fixed literals, so interpolating it is safe.

- [ ] **Step 4: Verify** — Run: `npx vitest run tests/library tests/db && npm run typecheck`. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/db/index.ts src/library/imdbScores.ts tests/library/imdbScores.test.ts tests/db/index.test.ts
git commit -m "feat(imdb): separate TMDB TV → IMDb id table"
```

---

### Task 3: Browse API — shows mixed in

**Files:**
- Modify: `src/api/browse.ts`
- Test: `tests/api/browse.test.ts`

**Interfaces:**
- Consumes: Task 1 methods; `ImdbScores` with `table: 'tmdb_tv_imdb'` (Task 2)
- Produces:
  - `annotate(db, progress, items, imdb?, imdbTv?)`
  - `BrowseDeps.tmdb` also picks `tvList | discoverTvGenre | tvGenres | searchMulti | showDetails`
  - `BrowseDeps.imdbTv?: Pick<ImdbScores, 'forTmdb'>`
  - home rows `tv-trending`, `tv-popular`, `tv-top_rated` (seeAll `/browse/tvlist/<kind>`) and `tvgenre-<id>` (seeAll `/browse/tvgenre/<id>`)
  - grid kinds `tvlist`, `tvgenre`
  - `GET /api/browse/genres` → `{ movie: GenreTile[]; tv: GenreTile[] }`
  - `GET /api/search` uses `searchMulti`
  - `GET /api/browse/trailer/:id?kind=show`

- [ ] **Step 1: Update the test fake and write the failing tests.** In `tests/api/browse.test.ts`, inside `setup()`'s `tmdb` object, add:

```ts
    tvList: vi.fn(async (kind: string) => { if (failAll) throw new NotConfiguredError(); return [s(1399), s(kind === 'popular' ? 1400 : 1401)] }),
    discoverTvGenre: vi.fn(async (id: number) => { if (failAll) throw new NotConfiguredError(); return [s(2000 + id)] }),
    tvGenres: vi.fn(async () => { if (failAll) throw new NotConfiguredError(); return [{ id: 80, name: 'Krimi' }] }),
    searchMulti: vi.fn(async () => [m(7), s(1399)]),
    showDetails: vi.fn(async (id: number) => ({ ...s(id), kind: 'show' as const, imdbId: 'tt0944947', genres: [], cast: [], trailerKey: 'KPLWWIOCOOQ' as string | null, lastYear: 2019, inProduction: false, seasons: [] })),
```

Add next to the `m()` helper:

```ts
const s = (id: number): MovieSummary => ({ id, title: `S${id}`, originalTitle: `S${id}`, year: 2011, overview: '', posterPath: '/p.jpg', backdropPath: '/b.jpg', rating: 8, genreIds: [], kind: 'show' })
```

Also extend the opts type of `setup()` with `imdbTv?: { forTmdb: (ids: number[]) => Map<number, { imdbId: string; rating: number; votes: number }> }`; it is passed through via `...opts`. Change the existing search test's expectation from `[7]` to `[7, 1399]` (search is now multi), and the genres test to:

```ts
    expect(body).toEqual({
      movie: [{ id: 28, name: 'Akció', backdropPath: '/b.jpg' }, { id: 99, name: 'Dokumentum', backdropPath: '/b.jpg' }],
      tv: [{ id: 80, name: 'Krimi', backdropPath: '/b.jpg' }],
    })
```

Then append these tests inside the describe:

```ts
  it('home: series rows follow the movie lists; tv genre rows are labelled as series', async () => {
    const { app } = setup(false, { homePageSize: 100 })
    const rows = (await app.inject('/api/browse/home')).json().rows as { id: string; title: string; seeAll: string; items: { id: number; kind?: string }[] }[]
    const ids = rows.map((r) => r.id)
    // no 'continue' (nothing in progress); the fake's movie 'popular' list throws, so that row is dropped
    expect(ids.slice(0, 6)).toEqual(['trending', 'top_rated', 'now_playing', 'tv-trending', 'tv-popular', 'tv-top_rated'])
    const tv = rows.find((r) => r.id === 'tv-popular')!
    expect(tv).toMatchObject({ title: 'Népszerű sorozatok', seeAll: '/browse/tvlist/popular' })
    expect(tv.items[0].kind).toBe('show')
    const krimi = rows.find((r) => r.id === 'tvgenre-80')!
    expect(krimi).toMatchObject({ title: 'Krimi (sorozatok)', seeAll: '/browse/tvgenre/80' })
  })

  it('shows never pick up a movie\'s progress or availability; they get their own IMDb scores', async () => {
    const imdbTv = { forTmdb: vi.fn((ids: number[]) => new Map(ids.map((id) => [id, { imdbId: 'tt0944947', rating: 9.2, votes: 2400000 }]))) }
    const { app, progress, db } = setup(false, { imdbTv })
    progress.save({ tmdbId: 1399, position: 600, duration: 6000 })
    saveAvailability(db, 1399, 'tt1', { available: true, bestSeeders: 10 }, 1)
    const results = (await app.inject('/api/search?q=x')).json().results as { id: number; kind?: string; progress: unknown; availability: unknown; imdb: unknown }[]
    const show = results.find((r) => r.kind === 'show')!
    expect(show).toMatchObject({ id: 1399, progress: null, availability: null, imdb: { rating: 9.2, votes: 2400000 } })
    expect(imdbTv.forTmdb).toHaveBeenCalledWith([1399])
  })

  it('grid: tv lists and tv genres', async () => {
    const { app, tmdb } = setup()
    expect((await app.inject('/api/browse/grid/tvlist/top_rated?page=2')).json()).toMatchObject({ title: 'Legjobbra értékelt sorozatok', nextPage: 3 })
    expect(tmdb.tvList).toHaveBeenCalledWith('top_rated', 2)
    expect((await app.inject('/api/browse/grid/tvgenre/80')).json()).toMatchObject({ title: 'Krimi (sorozatok)' })
    expect((await app.inject('/api/browse/grid/tvlist/now_playing')).statusCode).toBe(404)
  })

  it('trailer for a show', async () => {
    const { app } = setup()
    expect((await app.inject('/api/browse/trailer/1399?kind=show')).json()).toEqual({ key: 'KPLWWIOCOOQ' })
  })
```

Run: `npx vitest run tests/api/browse.test.ts`. Expected: the new tests FAIL; the edited search and genres tests FAIL.

- [ ] **Step 2: Implement** in `src/api/browse.ts`.

Imports: `import type { CollectionId, ListKind, MovieSummary, TmdbClient, TvListKind } from '../tmdb/client.ts'`.

`BrowseDeps.tmdb`: `Pick<TmdbClient, 'list' | 'discoverGenre' | 'collection' | 'genres' | 'search' | 'details' | 'tvList' | 'discoverTvGenre' | 'tvGenres' | 'searchMulti' | 'showDetails'>`, and add `imdbTv?: Pick<ImdbScores, 'forTmdb'>`.

Constants and titles:

```ts
const TV_LISTS: readonly TvListKind[] = ['trending', 'popular', 'top_rated']
```

In `TITLES.hu` add `'tv-trending': 'Felkapott sorozatok', 'tv-popular': 'Népszerű sorozatok', 'tv-top_rated': 'Legjobbra értékelt sorozatok', tvGenre: '{name} (sorozatok)'`. In `TITLES.en` add `'tv-trending': 'Trending series', 'tv-popular': 'Popular series', 'tv-top_rated': 'Top rated series', tvGenre: '{name} (series)'`.

Replace `annotate`:

```ts
export function annotate(db: Db, progress: ProgressStore, items: MovieSummary[], imdb?: Pick<ImdbScores, 'forTmdb'>, imdbTv?: Pick<ImdbScores, 'forTmdb'>): CardMovie[] {
  // Movie ids only: TMDB TV ids overlap movie ids, and progress/availability/downloads are movie tables.
  const movieIds = items.filter((i) => i.kind !== 'show').map((i) => i.id)
  const showIds = items.filter((i) => i.kind === 'show').map((i) => i.id)
  const prog = progress.many(movieIds)
  const avail = getAvailability(db, movieIds)
  const downloads = downloadBadges(db, movieIds)
  const scores = imdb?.forTmdb(movieIds)
  const showScores = showIds.length ? imdbTv?.forTmdb(showIds) : undefined
  const score = (s: { rating: number; votes: number } | undefined) => (s ? { rating: s.rating, votes: s.votes } : null)
  return items.map((item) => {
    if (item.kind === 'show') return { ...item, progress: null, availability: null, download: null, imdb: score(showScores?.get(item.id)) }
    const p = prog.get(item.id)
    const a = avail.get(item.id)
    return {
      ...item,
      progress: p ? { position: p.position, duration: p.duration, watched: p.watched } : null,
      availability: a ? { available: a.available, checkedAt: a.checkedAt } : null,
      download: downloads.get(item.id) ?? null,
      imdb: score(scores?.get(item.id)),
    }
  })
}
```

Every call site passes `deps.imdb, deps.imdbTv` (the home rows, grid, genre and search calls).

In the home handler:
- after `const genres = await tmdb.genres().catch(() => [])` add `const tvGenres = await tmdb.tvGenres().catch(() => [])`;
- after the `...LISTS.map(…)` spec line add:

```ts
      ...TV_LISTS.map((kind) => ({ id: `tv-${kind}`, title: t[`tv-${kind}`], seeAll: `/browse/tvlist/${kind}`, load: () => tmdb.tvList(kind) })),
```

- inside the `dailyShuffle` array add:

```ts
          ...tvGenres.map((g) => ({ id: `tvgenre-${g.id}`, title: t.tvGenre.replace('{name}', g.name), seeAll: `/browse/tvgenre/${g.id}`, load: () => tmdb.discoverTvGenre(g.id) })),
```

In the grid handler, before the final `else`:

```ts
    } else if (kind === 'tvlist' && (TV_LISTS as string[]).includes(id)) {
      title = t[`tv-${id}`]
      items = await tmdb.tvList(id as TvListKind, page)
    } else if (kind === 'tvgenre' && /^\d+$/.test(id)) {
      const genres = await tmdb.tvGenres().catch(() => [])
      title = t.tvGenre.replace('{name}', genres.find((g) => g.id === Number(id))?.name ?? '')
      items = await tmdb.discoverTvGenre(Number(id), page)
```

Genres directory (replace the handler):

```ts
  app.get('/api/browse/genres', async (): Promise<{ movie: GenreTile[]; tv: GenreTile[] }> => {
    const tiles = async (list: Promise<{ id: number; name: string }[]>, top: (id: number) => Promise<MovieSummary[]>): Promise<GenreTile[]> => {
      const genres = await list
      const firsts = await Promise.allSettled(genres.map((g) => top(g.id)))
      return genres.map((g, i) => {
        const r = firsts[i]
        return { id: g.id, name: g.name, backdropPath: r.status === 'fulfilled' ? (r.value.find((m) => m.backdropPath)?.backdropPath ?? null) : null }
      })
    }
    const [movie, tv] = await Promise.all([
      tiles(tmdb.genres(), (id) => tmdb.discoverGenre(id)),
      tiles(tmdb.tvGenres().catch(() => []), (id) => tmdb.discoverTvGenre(id)),
    ])
    return { movie, tv }
  })
```

Trailer (replace the handler):

```ts
  app.get<{ Params: { id: string }; Querystring: { kind?: string } }>('/api/browse/trailer/:id', async (req): Promise<{ key: string | null }> => {
    const id = Number(req.params.id)
    const load = req.query.kind === 'show' ? tmdb.showDetails(id) : tmdb.details(id)
    return { key: await load.then((d) => d.trailerKey, () => null) }
  })
```

Search: replace `tmdb.search(q, …)` with `tmdb.searchMulti(q, …)`.

- [ ] **Step 3: Verify** — Run: `npx vitest run tests/api/browse.test.ts && npm run typecheck`.

Expected: browse tests PASS. `typecheck` also flags `web/src/pages/Genres.tsx`, because the genres response is now `{ movie, tv }`. To keep this task green on its own, change its fetch line to `api.genres().then((g) => setGenres(g.movie))` and the `api.genres` return type in `web/src/api.ts` to `{ movie: GenreTile[]; tv: GenreTile[] }`. Task 5 builds the TV section.

- [ ] **Step 4: Commit**

```bash
git add src/api/browse.ts tests/api/browse.test.ts web/src/pages/Genres.tsx web/src/api.ts
git commit -m "feat(api): series rows, series genre rows, tv grids and genres, multi-search, show trailers"
```

---

### Task 4: Shows API and wiring

**Files:**
- Create: `src/api/shows.ts`
- Modify: `src/app.ts`, `src/main.ts`
- Test: `tests/api/shows.test.ts`

**Interfaces:**
- Consumes: `TmdbClient.showDetails`, `season` (Task 1); `ImdbScores` (TV table, Task 2)
- Produces:
  - `ShowPage { show: ShowDetails; imdb: { rating: number; votes: number } | null }`
  - `GET /api/shows/:id` → `ShowPage`
  - `GET /api/shows/:id/season/:n` → `SeasonDetails` (404 when TMDB doesn't know it)
  - `registerShowRoutes(app, deps: ShowsDeps)`
  - `AppDeps.shows`; `main.ts` gets an `imdbTv` instance, also passed to browse.

- [ ] **Step 1: Failing test** — `tests/api/shows.test.ts`:

```ts
import { describe, it, expect, vi } from 'vitest'
import Fastify from 'fastify'
import { registerShowRoutes } from '../../src/api/shows.ts'
import { registerErrorHandler } from '../../src/app.ts'

const show = {
  id: 1399, title: 'Trónok harca', originalTitle: 'Game of Thrones', year: 2011, overview: 'o', posterPath: null, backdropPath: '/b.jpg', rating: 8.5, genreIds: [],
  kind: 'show' as const, imdbId: 'tt0944947', genres: [], cast: [], trailerKey: null, lastYear: 2019, inProduction: false,
  seasons: [{ number: 1, name: '1. évad', episodeCount: 10, airYear: 2011, posterPath: null }],
}

function setup() {
  const tmdb = {
    showDetails: vi.fn(async () => show),
    season: vi.fn(async (id: number, n: number) => {
      if (n === 9) throw new Error('TMDB request failed: HTTP 404')
      return { showId: id, number: n, name: '1. évad', overview: '', episodes: [{ number: 1, name: 'Közeleg a tél', overview: '', stillPath: null, runtime: 62, airDate: '2011-04-17', rating: 8 }] }
    }),
  }
  const imdb = { forImdb: vi.fn((id: string | null) => (id ? { imdbId: id, rating: 9.2, votes: 2400000 } : null)), remember: vi.fn() }
  const app = Fastify()
  registerErrorHandler(app)
  registerShowRoutes(app, { tmdb, imdb })
  return { app, tmdb, imdb }
}

describe('shows API', () => {
  it('show page: details + IMDb score, remembers the TV IMDb id', async () => {
    const { app, imdb } = setup()
    const body = (await app.inject('/api/shows/1399')).json()
    expect(body.show).toMatchObject({ id: 1399, kind: 'show', seasons: [{ number: 1 }] })
    expect(body.imdb).toEqual({ rating: 9.2, votes: 2400000 })
    expect(imdb.remember).toHaveBeenCalledWith(1399, 'tt0944947')
  })

  it('season: episodes', async () => {
    const { app, tmdb } = setup()
    const body = (await app.inject('/api/shows/1399/season/1')).json()
    expect(body.episodes[0]).toMatchObject({ number: 1, name: 'Közeleg a tél', runtime: 62 })
    expect(tmdb.season).toHaveBeenCalledWith(1399, 1)
  })

  it('unknown season → 404; bad ids → 404', async () => {
    const { app } = setup()
    expect((await app.inject('/api/shows/1399/season/9')).statusCode).toBe(404)
    expect((await app.inject('/api/shows/abc')).statusCode).toBe(404)
    expect((await app.inject('/api/shows/1399/season/x')).statusCode).toBe(404)
  })
})
```

Run: `npx vitest run tests/api/shows.test.ts`. Expected: FAIL (module not found).

- [ ] **Step 2: Implement** `src/api/shows.ts`:

```ts
import type { FastifyInstance } from 'fastify'
import { NotFoundError } from '../errors.ts'
import type { ImdbScores } from '../library/imdbScores.ts'
import type { SeasonDetails, ShowDetails, TmdbClient } from '../tmdb/client.ts'

export interface ShowPage {
  show: ShowDetails
  imdb: { rating: number; votes: number } | null
}

export interface ShowsDeps {
  tmdb: Pick<TmdbClient, 'showDetails' | 'season'>
  /** The TV-id IMDb scores (table tmdb_tv_imdb). */
  imdb?: Pick<ImdbScores, 'forImdb' | 'remember'>
}

const idOf = (v: string): number => {
  if (!/^\d+$/.test(v)) throw new NotFoundError('Unknown show')
  return Number(v)
}

export function registerShowRoutes(app: FastifyInstance, deps: ShowsDeps): void {
  app.get<{ Params: { id: string } }>('/api/shows/:id', async (req): Promise<ShowPage> => {
    const id = idOf(req.params.id)
    const show = await deps.tmdb.showDetails(id)
    deps.imdb?.remember(id, show.imdbId)
    const score = deps.imdb?.forImdb(show.imdbId) ?? null
    return { show, imdb: score ? { rating: score.rating, votes: score.votes } : null }
  })

  app.get<{ Params: { id: string; n: string } }>('/api/shows/:id/season/:n', async (req): Promise<SeasonDetails> => {
    const id = idOf(req.params.id)
    if (!/^\d+$/.test(req.params.n)) throw new NotFoundError('Unknown season')
    try {
      return await deps.tmdb.season(id, Number(req.params.n))
    } catch (err) {
      if (err instanceof Error && /HTTP 404/.test(err.message)) throw new NotFoundError('Unknown season')
      throw err
    }
  })
}
```

Wire it in:
- **`src/app.ts`:** `import { registerShowRoutes } from './api/shows.ts'`, `import type { ShowsDeps } from './api/shows.ts'`; add `shows: ShowsDeps` to `AppDeps`; call `registerShowRoutes(app, deps.shows)` after `registerMovieRoutes`.
- **`src/main.ts`:** after `const imdb = new ImdbScores(…)` add `const imdbTv = new ImdbScores({ db, ratings: imdbRatings, details: (id) => tmdb.showDetails(id), table: 'tmdb_tv_imdb' })`. Pass `imdbTv` in `browse: { …, imdb, imdbTv, … }` and add `shows: { tmdb, imdb: imdbTv },` to `buildApp(…)`.

- [ ] **Step 3: Verify** — Run: `npx vitest run tests/api && npm run typecheck`. Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add src/api/shows.ts src/app.ts src/main.ts tests/api/shows.test.ts
git commit -m "feat(api): show details and season episodes"
```

---

### Task 5: Web — kind-aware cards, links, filter, hero, genres

**Files:**
- Create: `web/src/media.ts`
- Modify: `web/src/api.ts`, `web/src/components/Card.tsx`, `web/src/components/Row.tsx`, `web/src/pages/Grid.tsx`, `web/src/pages/Search.tsx`, `web/src/filter.tsx`, `web/src/components/Hero.tsx`, `web/src/components/HeroTrailer.tsx`, `web/src/pages/Genres.tsx`, `web/src/styles.css`
- Test: `tests/web/media.test.ts`

**Interfaces:**
- Produces:
  - `isShow(m)`, `cardHref(m)` (`/show/:id` or `/movie/:id`), `cardKey(m)` (`show-1399` / `movie-603`), `passesAvailability(m, onlyAvailable)`
  - `api.show(id)`, `api.season(id, n)`, `api.trailer(id, kind?)`, `api.genres()` → `{ movie, tv }`

- [ ] **Step 1: Failing test** — `tests/web/media.test.ts`:

```ts
import { it, expect } from 'vitest'
import { cardHref, cardKey, isShow, passesAvailability } from '../../web/src/media.ts'

const movie = { id: 603, kind: undefined, availability: { available: false, checkedAt: 0 } }
const show = { id: 1399, kind: 'show' as const, availability: null }

it('routes and keys cards by kind (TMDB movie and TV ids overlap)', () => {
  expect(isShow(show)).toBe(true)
  expect(isShow(movie)).toBe(false)
  expect(cardHref(movie)).toBe('/movie/603')
  expect(cardHref(show)).toBe('/show/1399')
  expect(cardKey(movie)).toBe('movie-603')
  expect(cardKey({ ...show, id: 603 })).toBe('show-603')
})

it('passesAvailability: "Only available" keeps series (availability unknown until playback lands)', () => {
  expect(passesAvailability(movie, true)).toBe(false)
  expect(passesAvailability({ ...movie, availability: { available: true, checkedAt: 0 } }, true)).toBe(true)
  expect(passesAvailability(show, true)).toBe(true)
  expect(passesAvailability(movie, false)).toBe(true)
})
```

Run: `npx vitest run tests/web/media.test.ts`. Expected: FAIL.

- [ ] **Step 2: Implement** `web/src/media.ts`:

```ts
interface MediaRef {
  id: number
  kind?: 'movie' | 'show'
  availability?: { available: boolean } | null
}

export const isShow = (m: MediaRef): boolean => m.kind === 'show'
export const cardHref = (m: MediaRef): string => (isShow(m) ? `/show/${m.id}` : `/movie/${m.id}`)
/** TMDB movie and TV ids overlap: list keys need the kind. */
export const cardKey = (m: MediaRef): string => `${isShow(m) ? 'show' : 'movie'}-${m.id}`

/** "Only available" filter. Series have no availability until episode playback exists: keep them. */
export function passesAvailability(m: MediaRef, onlyAvailable: boolean): boolean {
  return !onlyAvailable || isShow(m) || Boolean(m.availability?.available)
}
```

Run the test: PASS.

- [ ] **Step 3: Use it everywhere.**
- **`web/src/filter.tsx`:** `const apply = <T extends CardMovie>(items: T[]): T[] => items.filter((i) => passesAvailability(i, onlyAvailable))`, plus the import.
- **`web/src/components/Card.tsx`:**
  - import `cardHref, isShow`;
  - `to={cardHref(movie)}`;
  - after the watched check add `{isShow(movie) && <span className="card__kind">Series</span>}`.
- **Row, Grid and Search:** `key={cardKey(m)}` (import `cardKey`).
- **`web/src/components/Hero.tsx`:**
  - the Play link goes to `isShow(movie) ? cardHref(movie) : \`/movie/${movie.id}?play=1\``;
  - More info goes to `cardHref(movie)`;
  - `<HeroTrailer movieId={movie.id} kind={isShow(movie) ? 'show' : 'movie'} />`.
- **`web/src/components/HeroTrailer.tsx`:**
  - props `{ movieId: number; kind?: 'movie' | 'show' }`;
  - key the module cache by `` `${kind}-${id}` ``;
  - fetch with `api.trailer(id, kind)`;
  - effect deps `[movieId, kind, visible]`.
- **`web/src/api.ts`:**
  - `trailer: (id: number, kind: 'movie' | 'show' = 'movie') => request<{ key: string | null }>('GET', \`/api/browse/trailer/${id}${kind === 'show' ? '?kind=show' : ''}\`)`;
  - `genres: () => request<{ movie: GenreTile[]; tv: GenreTile[] }>('GET', '/api/browse/genres')`;
  - `show: (id: number) => request<ShowPage>('GET', \`/api/shows/${id}\`)`;
  - `season: (id: number, n: number) => request<SeasonDetails>('GET', \`/api/shows/${id}/season/${n}\`)`;
  - and the imports/exports: `import type { ShowPage } from '../../src/api/shows.ts'`, `import type { SeasonDetails, ShowDetails, Episode } from '../../src/tmdb/client.ts'`, `export type { ShowPage, SeasonDetails, ShowDetails, Episode }`.
- **`web/src/pages/Genres.tsx`:** keep `{ movie, tv }` in state and render two sections.

```tsx
  const [genres, setGenres] = useState<{ movie: GenreTile[]; tv: GenreTile[] } | null>(null)
  // fetch: api.genres().then(setGenres)
  const tile = (g: GenreTile, i: number, kind: 'genre' | 'tvgenre') => (
    <Link key={`${kind}-${g.id}`} to={`/browse/${kind}/${g.id}`} className="category-tile" data-autofocus={(kind === 'genre' && i === 0) || undefined}>
      {g.backdropPath && <img src={tmdbImage(g.backdropPath, 'w780') ?? ''} alt="" loading="lazy" />}
      <span className="category-tile__text"><strong>{g.name}</strong></span>
    </Link>
  )
  // render:
  // <h1>Genres</h1><div className="category-grid">{genres.movie.map((g, i) => tile(g, i, 'genre'))}</div>
  // {genres.tv.length > 0 && <><h2 className="genres__heading">Series</h2><div className="category-grid">{genres.tv.map((g, i) => tile(g, i, 'tvgenre'))}</div></>}
```

- **`web/src/styles.css`:**

```css
.card__kind { position: absolute; top: 8px; right: 8px; font-size: 10px; font-weight: 800; letter-spacing: .6px; text-transform: uppercase;
  padding: 3px 6px; border-radius: 3px; background: var(--accent); color: #fff; }
.genres__heading { margin: 36px 0 0; font-size: 22px; }
```

- [ ] **Step 4: Verify** — Run: `npm run typecheck && npx vitest run tests/web && npm run build`. Expected: PASS, build OK.

- [ ] **Step 5: Commit**

```bash
git add web/src tests/web/media.test.ts
git commit -m "feat(web): series cards route to show pages, Series tag, kind-safe keys, genres with a Series section"
```

---

### Task 6: Show page

**Files:**
- Create: `web/src/pages/Show.tsx`
- Modify: `web/src/App.tsx`, `web/src/styles.css`

**Interfaces:**
- Consumes: `api.show`, `api.season` (Task 5); `Ambient`, `ImdbBadge`, `TrailerModal`, `useAutoFocus`, `tmdbImage`, `formatRuntime`
- Produces: route `/show/:id`

- [ ] **Step 1: Implement** `web/src/pages/Show.tsx`:

```tsx
import { useEffect, useRef, useState } from 'react'
import { useParams } from 'react-router'
import { api } from '../api.ts'
import type { SeasonDetails, ShowPage } from '../api.ts'
import { Ambient } from '../components/Ambient.tsx'
import { ImdbBadge } from '../components/ImdbBadge.tsx'
import { TrailerModal } from '../components/TrailerModal.tsx'
import { formatRuntime, tmdbImage } from '../format.ts'
import { useAutoFocus } from '../nav/useAutoFocus.ts'

/** Show page: hero, season pills, episode list. Episode playback arrives in Stage 2. */
export function Show() {
  const id = Number(useParams().id)
  const [page, setPage] = useState<ShowPage | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [seasonNo, setSeasonNo] = useState<number | null>(null)
  const [season, setSeason] = useState<SeasonDetails | null>(null)
  const [trailerOpen, setTrailerOpen] = useState(false)
  const trailerBtn = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    api.show(id).then((p) => {
      setPage(p)
      setSeasonNo(p.show.seasons[0]?.number ?? null)
    }).catch((e: Error) => setError(e.message))
  }, [id])

  useEffect(() => {
    if (seasonNo === null) return
    let cancelled = false
    setSeason(null)
    api.season(id, seasonNo).then((s) => { if (!cancelled) setSeason(s) }).catch(() => { if (!cancelled) setSeason({ showId: id, number: seasonNo, name: '', overview: '', episodes: [] }) })
    return () => { cancelled = true }
  }, [id, seasonNo])

  useAutoFocus([page])

  if (error) return <main className="page"><p className="error">{error}</p></main>
  if (!page) return <main className="page"><div className="skeleton-row" /></main>
  const s = page.show
  const years = s.year ? (s.inProduction ? `${s.year}–` : s.lastYear && s.lastYear !== s.year ? `${s.year}–${s.lastYear}` : String(s.year)) : ''
  const regular = s.seasons.filter((x) => x.number > 0).length

  return (
    <main className="movie show">
      <Ambient movie={s} />
      <section className="movie__hero">
        <div className="hero__shade" />
        <div className="movie__head">
          <h1>{s.title}</h1>
          {s.originalTitle !== s.title && <p className="muted">{s.originalTitle}</p>}
          <p className="movie__facts">
            <ImdbBadge imdb={page.imdb} tmdbRating={s.rating} size="large" />
            {years && <span>{years}</span>}
            <span>{regular} {regular === 1 ? 'season' : 'seasons'}</span>
          </p>
          <div className="hero__actions">
            {s.trailerKey && <button ref={trailerBtn} className="btn" data-autofocus onClick={() => setTrailerOpen(true)}>Trailer</button>}
          </div>
        </div>
      </section>

      <div className="show__body">
        <p className="movie__overview">{s.overview}</p>
        {s.cast.length > 0 && <p className="muted">Cast: {s.cast.slice(0, 8).map((c) => c.name).join(', ')}</p>}

        <div className="seasons" role="tablist" aria-label="Seasons">
          {s.seasons.map((x) => (
            <button key={x.number} role="tab" aria-selected={x.number === seasonNo} className={`season-pill${x.number === seasonNo ? ' is-on' : ''}`}
              data-autofocus={!s.trailerKey && x.number === seasonNo ? true : undefined} onClick={() => setSeasonNo(x.number)}>
              {x.number === 0 ? (x.name || 'Specials') : `Season ${x.number}`}
              <span className="season-pill__count">{x.episodeCount}</span>
            </button>
          ))}
        </div>

        {!season && <div className="skeleton-row" />}
        {season && season.episodes.length === 0 && <p className="muted">No episodes listed for this season.</p>}
        {season && (
          <ol className="episodes">
            {season.episodes.map((e) => (
              <li key={e.number} className="episode" tabIndex={0} data-focusable>
                {e.stillPath ? <img className="episode__still" src={tmdbImage(e.stillPath, 'w300') ?? ''} alt="" loading="lazy" /> : <span className="episode__still episode__still--empty" />}
                <div className="episode__text">
                  <strong>{e.number}. {e.name}</strong>
                  <span className="muted">{[e.airDate, e.runtime ? formatRuntime(e.runtime) : null].filter(Boolean).join(' · ')}</span>
                  {e.overview && <p className="episode__overview">{e.overview}</p>}
                </div>
              </li>
            ))}
          </ol>
        )}
        <p className="muted show__note">Episode playback is coming in the next update.</p>
      </div>
      {trailerOpen && s.trailerKey && <TrailerModal youtubeKey={s.trailerKey} title={s.title} onClose={() => { setTrailerOpen(false); trailerBtn.current?.focus() }} />}
    </main>
  )
}
```

Episode stills come in `w300` (TMDB's still sizes are w92/w185/w300/original). Add `'w300'` to `tmdbImage`'s `size` union in `web/src/format.ts`, which currently has no `w300`, and include `web/src/format.ts` in this task's commit.

- [ ] **Step 2: Route** — in `web/src/App.tsx`:
- `import { Show } from './pages/Show.tsx'`;
- `function ShowRoute() { const { id } = useParams(); return <Show key={id} /> }`;
- `<Route path="/show/:id" element={<ShowRoute />} />` next to `/movie/:id`.

- [ ] **Step 3: Styles** — append to `web/src/styles.css`:

```css
/* ---- show page ----------------------------------------------------------- */
.show__body { position: relative; z-index: 2; padding: 8px var(--gutter) 64px; background: var(--bg); display: grid; gap: 16px; }
.seasons { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
.season-pill { display: inline-flex; align-items: center; gap: 8px; border: 1px solid #555; background: transparent; color: var(--text);
  border-radius: 999px; padding: 8px 16px; font-size: 15px; cursor: pointer; }
.season-pill.is-on { background: var(--text); color: #000; border-color: var(--text); }
.season-pill:focus-visible { box-shadow: 0 0 0 3px var(--accent); }
.season-pill__count { font-size: 12px; opacity: .7; }
.episodes { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
.episode { display: grid; grid-template-columns: 220px 1fr; gap: 16px; align-items: start; padding: 12px; border-radius: var(--radius); }
.episode:hover, .episode:focus-visible { background: var(--bg-elev); outline: none; box-shadow: inset 0 0 0 2px var(--accent); }
.episode__still { width: 220px; aspect-ratio: 16 / 9; object-fit: cover; border-radius: 4px; background: var(--bg-elev); display: block; }
.episode__text { display: grid; gap: 4px; }
.episode__overview { margin: 4px 0 0; font-size: 14px; line-height: 1.45; color: #ccc; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.show__note { font-size: 13px; }
@media (max-width: 640px) { .episode { grid-template-columns: 1fr; } .episode__still { width: 100%; } }
```

- [ ] **Step 4: Verify**
- Run: `npm run typecheck && npx vitest run && npm run build`. Expected: PASS.
- With the server running locally (`PORT=8083 node src/main.ts`), the home page shows series rows ("Felkapott sorozatok"…) with a "Series" tag.
- Opening a series card shows its page with season pills and episodes; switching season loads its episodes. Search "trónok" lists the show; Genres shows a Series section.

- [ ] **Step 5: Commit**

```bash
git add web/src
git commit -m "feat(web): show page with seasons and episodes"
```

---

## After Stage 1

Stage 2 (playback) gets its own plan once Stage 1 is in place: nCore series releases, `.torrent` file lists → episode map, the per-file engine changes, sessions with `episode` + `fileIndex`, per-episode progress, version picker. Stage 3: next-episode end card, "Continue watching" with the next episode, per-episode downloads.
