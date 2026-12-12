import type { FastifyInstance } from 'fastify'
import type { Db } from '../db/index.ts'
import { getAvailability } from '../library/availability.ts'
import type { ProgressStore } from '../library/progress.ts'
import type { SearchHistory } from '../library/searchHistory.ts'
import type { Lang } from '../ncore/types.ts'
import { downloadBadges } from '../playback/downloads.ts'
import type { DownloadBadge } from '../playback/downloads.ts'
import { COLLECTION_IDS } from '../tmdb/client.ts'
import type { CollectionId, ListKind, MovieSummary, TmdbClient, TvListKind } from '../tmdb/client.ts'
import { NotFoundError } from '../errors.ts'
import { dailyShuffle } from '../library/dailyShuffle.ts'
import type { ImdbScores } from '../library/imdbScores.ts'
import { nextUpAired } from '../series/nextUp.ts'
import type { AvailabilityScanner, MediaKey } from '../library/availabilityScanner.ts'
import type { EpisodeProgressStore } from '../series/progress.ts'

export interface CardMovie extends MovieSummary {
  progress: { position: number; duration: number; watched: boolean } | null
  availability: { available: boolean; checkedAt: number } | null
  /** The movie's background download ("⬇ 45%" / "Downloaded"); null when none. */
  download: DownloadBadge | null
  /** IMDb rating + votes, once the movie's IMDb id is known (see ImdbScores). */
  imdb: { rating: number; votes: number } | null
  /** Continue watching, shows: the episode its Play resumes / starts (position 0 = from the start). */
  episode: { season: number; number: number; position: number; duration: number } | null
}

/** A row item before annotation; a show in Continue watching carries its episode. */
type Item = MovieSummary & { continueEpisode?: CardMovie['episode'] }

export interface Row {
  id: string
  title: string
  /** Web path of the full grid for this row, if there is one. */
  seeAll: string | null
  items: CardMovie[]
}

export interface HomePage {
  /** Only on the first page. */
  hero: CardMovie | null
  rows: Row[]
  /** Pass as `offset` for the next rows; null when there are no more. */
  nextOffset: number | null
}

export interface GridPage {
  title: string
  items: CardMovie[]
  nextPage: number | null
}

export interface GenreTile {
  id: number
  name: string
  backdropPath: string | null
}

export interface BrowseDeps {
  tmdb: Pick<TmdbClient, 'list' | 'discoverGenre' | 'collection' | 'genres' | 'search' | 'details' | 'tvList' | 'discoverTvGenre' | 'tvGenres' | 'searchMulti' | 'showDetails' | 'season'>
  progress: ProgressStore
  history: SearchHistory
  db: Db
  getLang: () => Lang
  /** Rows per home page (infinite scroll). */
  homePageSize?: number
  imdb?: Pick<ImdbScores, 'forTmdb'>
  /** IMDb scores for shows (TV ids: their own table). */
  imdbTv?: Pick<ImdbScores, 'forTmdb'>
  /** Per-episode progress: shows in Continue watching. */
  episodes?: Pick<EpisodeProgressStore, 'recentShows' | 'forShow'>
  /** Background nCore availability checks ("Only available"). */
  availability?: Pick<AvailabilityScanner, 'lookup'>
}

const LISTS: readonly ListKind[] = ['trending', 'popular', 'top_rated', 'now_playing']
/** TMDB TV genres with nothing to watch from nCore (News, Talk, Soap): no home row, no genre tile. */
const SKIP_TV_GENRES = new Set([10763, 10767, 10766])
const watchableTvGenres = (gs: { id: number; name: string }[]) => gs.filter((g) => !SKIP_TV_GENRES.has(g.id))

const TV_LISTS: readonly TvListKind[] = ['trending', 'popular', 'top_rated']
/** TMDB pages a grid may scroll through. */
const MAX_GRID_PAGE = 50

const TITLES: Record<Lang, Record<string, string>> = {
  hu: {
    continue: 'Folytatás', trending: 'Felkapott', popular: 'Népszerű', top_rated: 'Legjobbra értékelt', now_playing: 'Most a mozikban', watched: 'Megnézted',
    'decade-1980': 'A 80-as évek klasszikusai', 'decade-1990': 'A 90-es évek klasszikusai', 'decade-2000': 'A 2000-es évek klasszikusai', gems: 'Rejtett gyöngyszemek', short: 'Rövid filmek (90 perc alatt)',
    'tv-trending': 'Felkapott sorozatok', 'tv-popular': 'Népszerű sorozatok', 'tv-top_rated': 'Legjobbra értékelt sorozatok', tvGenre: '{name} (sorozatok)',
  },
  en: {
    continue: 'Continue watching', trending: 'Trending now', popular: 'Popular', top_rated: 'Top rated', now_playing: 'In cinemas', watched: 'Watched',
    'decade-1980': 'Classics of the 80s', 'decade-1990': 'Classics of the 90s', 'decade-2000': 'Classics of the 2000s', gems: 'Hidden gems', short: 'Short films (under 90 minutes)',
    'tv-trending': 'Trending series', 'tv-popular': 'Popular series', 'tv-top_rated': 'Top rated series', tvGenre: '{name} (series)',
  },
}

export function annotate(db: Db, progress: ProgressStore, items: Item[], imdb?: Pick<ImdbScores, 'forTmdb'>, imdbTv?: Pick<ImdbScores, 'forTmdb'>): CardMovie[] {
  // Movie ids only: TMDB TV ids overlap movie ids, and progress/availability/downloads are movie tables.
  const movieIds = items.filter((i) => i.kind !== 'show').map((i) => i.id)
  const showIds = items.filter((i) => i.kind === 'show').map((i) => i.id)
  const prog = progress.many(movieIds)
  const avail = getAvailability(db, movieIds)
  const downloads = downloadBadges(db, movieIds)
  const scores = imdb?.forTmdb(movieIds)
  const showScores = showIds.length ? imdbTv?.forTmdb(showIds) : undefined
  const score = (s: { rating: number; votes: number } | undefined) => (s ? { rating: s.rating, votes: s.votes } : null)
  return items.map(({ continueEpisode, ...item }) => {
    if (item.kind === 'show') {
      const e = continueEpisode ?? null
      return { ...item, progress: e ? { position: e.position, duration: e.duration, watched: false } : null, availability: null, download: null, imdb: score(showScores?.get(item.id)), episode: e }
    }
    const p = prog.get(item.id)
    const a = avail.get(item.id)
    return {
      ...item,
      progress: p ? { position: p.position, duration: p.duration, watched: p.watched } : null,
      availability: a ? { available: a.available, checkedAt: a.checkedAt } : null,
      download: downloads.get(item.id) ?? null,
      imdb: score(scores?.get(item.id)),
      episode: null,
    }
  })
}

export function registerBrowseRoutes(app: FastifyInstance, deps: BrowseDeps): void {
  const { tmdb, progress, history, db } = deps

  const summariesFor = async (tmdbIds: number[]): Promise<MovieSummary[]> => {
    const settled = await Promise.allSettled(tmdbIds.map((id) => tmdb.details(id)))
    return settled.flatMap((s) => (s.status === 'fulfilled' ? [s.value] : []))
  }

  interface RowSpec {
    id: string
    title: string
    seeAll: string | null
    /** From this server's own data (continue/watched): never a TMDB failure. */
    local?: boolean
    load: () => Promise<Item[]>
  }

  /** One card per show: the episode Play resumes or starts; null once the last aired one is watched. */
  const showCard = async (showId: number): Promise<Item | null> => {
    const d = await tmdb.showDetails(showId)
    const history = deps.episodes!.forShow(showId)
    const up = await nextUpAired(history, d.seasons, (n) => tmdb.season(showId, n).then((s) => s.episodes))
    if (!up) return null
    const row = history.find((p) => p.season === up.season && p.number === up.number)
    const { id, title, originalTitle, year, overview, posterPath, backdropPath, rating, genreIds } = d
    return { id, title, originalTitle, year, overview, posterPath, backdropPath, rating, genreIds, kind: 'show', continueEpisode: { season: up.season, number: up.number, position: up.position, duration: row?.duration ?? 0 } }
  }

  /** Movies in progress and shows with recent episodes, newest first. */
  const continueItems = async (): Promise<Item[]> => {
    const movies = progress.continueWatching().map((p) => ({ show: false, id: p.tmdbId, at: p.updatedAt }))
    const shows = (deps.episodes?.recentShows(60) ?? []).map((s) => ({ show: true, id: s.showId, at: s.updatedAt }))
    const order = [...movies, ...shows].sort((a, b) => b.at - a.at)
    // Resolve first, then cap: finished shows drop out here and must not use up the row's slots.
    const settled = await Promise.allSettled(order.map((o): Promise<Item | null> => (o.show ? showCard(o.id) : tmdb.details(o.id))))
    return settled.flatMap((s) => (s.status === 'fulfilled' && s.value ? [s.value] : [])).slice(0, 20)
  }

  app.get<{ Querystring: { offset?: string } }>('/api/browse/home', async (req): Promise<HomePage> => {
    const t = TITLES[deps.getLang()]
    const offset = Math.max(0, Math.floor(Number(req.query.offset)) || 0)
    const pageSize = deps.homePageSize ?? 8
    const genres = await tmdb.genres().catch(() => [])
    const tvGenres = watchableTvGenres(await tmdb.tvGenres().catch(() => []))
    const specs: RowSpec[] = [
      { id: 'continue', title: t.continue, seeAll: null, local: true, load: continueItems },
      ...LISTS.map((kind) => ({ id: kind, title: t[kind], seeAll: `/browse/list/${kind}`, load: () => tmdb.list(kind) })),
      ...TV_LISTS.map((kind) => ({ id: `tv-${kind}`, title: t[`tv-${kind}`], seeAll: `/browse/tvlist/${kind}`, load: () => tmdb.tvList(kind) })),
      // Every genre and the curated collections, in a different order every day.
      ...dailyShuffle<RowSpec>(
        [
          ...genres.map((g) => ({ id: `genre-${g.id}`, title: g.name, seeAll: `/browse/genre/${g.id}`, load: () => tmdb.discoverGenre(g.id) })),
          ...tvGenres.map((g) => ({ id: `tvgenre-${g.id}`, title: t.tvGenre.replace('{name}', g.name), seeAll: `/browse/tvgenre/${g.id}`, load: () => tmdb.discoverTvGenre(g.id) })),
          ...COLLECTION_IDS.map((c) => ({ id: `collection-${c}`, title: t[c], seeAll: `/browse/collection/${c}`, load: () => tmdb.collection(c) })),
        ],
        new Date().toISOString().slice(0, 10),
      ),
      { id: 'watched', title: t.watched, seeAll: null, local: true, load: () => summariesFor(progress.watched().map((p) => p.tmdbId)) },
    ]

    // Load the next specs a page-sized chunk at a time (in parallel) until the page is full.
    const rows: Row[] = []
    let i = offset
    let attempted = 0
    let firstError: unknown = null
    let failed = 0
    while (i < specs.length && rows.length < pageSize) {
      const chunk = specs.slice(i, i + (pageSize - rows.length))
      const settled = await Promise.allSettled(chunk.map((s) => s.load()))
      settled.forEach((r, k) => {
        if (!chunk[k].local) attempted++
        if (r.status === 'rejected') {
          failed++
          firstError ??= r.reason
        } else if (r.value.length) {
          rows.push({ id: chunk[k].id, title: chunk[k].title, seeAll: chunk[k].seeAll, items: annotate(db, progress, r.value, deps.imdb, deps.imdbTv) })
        }
      })
      i += chunk.length
    }
    // Every TMDB row failed (e.g. no API key): surface that instead of an empty page.
    if (attempted > 0 && failed === attempted && rows.every((r) => r.id === 'continue' || r.id === 'watched')) throw firstError

    const trending = offset === 0 ? rows.find((r) => r.id === 'trending') : undefined
    return {
      hero: trending?.items.find((m) => m.backdropPath) ?? null,
      rows,
      nextOffset: i < specs.length ? i : null,
    }
  })

  app.get<{ Params: { kind: string; id: string }; Querystring: { page?: string } }>('/api/browse/grid/:kind/:id', async (req): Promise<GridPage> => {
    const t = TITLES[deps.getLang()]
    const { kind, id } = req.params
    const page = Math.min(MAX_GRID_PAGE, Math.max(1, Math.floor(Number(req.query.page)) || 1))
    let title: string
    let items: MovieSummary[]
    if (kind === 'list' && (LISTS as string[]).includes(id)) {
      title = t[id]
      items = await tmdb.list(id as ListKind, page)
    } else if (kind === 'genre' && /^\d+$/.test(id)) {
      const genres = await tmdb.genres().catch(() => [])
      title = genres.find((g) => g.id === Number(id))?.name ?? ''
      items = await tmdb.discoverGenre(Number(id), page)
    } else if (kind === 'collection' && (COLLECTION_IDS as readonly string[]).includes(id)) {
      title = t[id]
      items = await tmdb.collection(id as CollectionId, page)
    } else if (kind === 'tvlist' && (TV_LISTS as string[]).includes(id)) {
      title = t[`tv-${id}`]
      items = await tmdb.tvList(id as TvListKind, page)
    } else if (kind === 'tvgenre' && /^\d+$/.test(id)) {
      const genres = await tmdb.tvGenres().catch(() => [])
      title = t.tvGenre.replace('{name}', genres.find((g) => g.id === Number(id))?.name ?? '')
      items = await tmdb.discoverTvGenre(Number(id), page)
    } else {
      throw new NotFoundError('Unknown list')
    }
    return { title, items: annotate(db, progress, items, deps.imdb, deps.imdbTv), nextPage: items.length > 0 && page < MAX_GRID_PAGE ? page + 1 : null }
  })

  /** Just the YouTube trailer key (TV/home background preview); details are cached, so this is cheap. */
  app.get<{ Params: { id: string }; Querystring: { kind?: string } }>('/api/browse/trailer/:id', async (req): Promise<{ key: string | null }> => {
    const id = Number(req.params.id)
    const load = req.query.kind === 'show' ? tmdb.showDetails(id) : tmdb.details(id)
    return { key: await load.then((d) => d.trailerKey, () => null) }
  })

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
      tiles(tmdb.tvGenres().then(watchableTvGenres, () => []), (id) => tmdb.discoverTvGenre(id)),
    ])
    return { movie, tv }
  })

  app.get<{ Params: { id: string }; Querystring: { page?: string } }>('/api/browse/genre/:id', async (req) => {
    const items = await tmdb.discoverGenre(Number(req.params.id), Number(req.query.page ?? 1))
    return annotate(db, progress, items, deps.imdb, deps.imdbTv)
  })

  app.get<{ Querystring: { q?: string; page?: string } }>('/api/search', async (req) => {
    const q = (req.query.q ?? '').trim()
    const results = q ? annotate(db, progress, await tmdb.searchMulti(q, Number(req.query.page ?? 1)), deps.imdb, deps.imdbTv) : []
    return { results, recent: history.recent() }
  })

  /** Known nCore availability for listed titles; unknown/stale ones are queued for a background check. */
  app.post<{ Body: { items: MediaKey[] } }>(
    '/api/availability',
    {
      schema: {
        body: {
          type: 'object',
          required: ['items'],
          properties: {
            items: {
              type: 'array',
              maxItems: 500,
              items: { type: 'object', required: ['kind', 'id'], properties: { kind: { enum: ['movie', 'show'] }, id: { type: 'integer' } } },
            },
          },
        },
      },
    },
    async (req) => deps.availability?.lookup(req.body.items) ?? { known: {}, pending: 0 },
  )

  app.post<{ Body: { q: string } }>(
    '/api/search/history',
    { schema: { body: { type: 'object', required: ['q'], properties: { q: { type: 'string' } } } } },
    async (req) => {
      history.record(req.body.q)
      return { ok: true }
    },
  )
}
