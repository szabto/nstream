import type { FastifyInstance } from 'fastify'
import type { Db } from '../db/index.ts'
import { getAvailability } from '../library/availability.ts'
import type { ProgressStore } from '../library/progress.ts'
import type { SearchHistory } from '../library/searchHistory.ts'
import type { Lang } from '../ncore/types.ts'
import { downloadBadges } from '../playback/downloads.ts'
import type { DownloadBadge } from '../playback/downloads.ts'
import { COLLECTION_IDS } from '../tmdb/client.ts'
import type { CollectionId, ListKind, MovieSummary, TmdbClient } from '../tmdb/client.ts'
import { NotFoundError } from '../errors.ts'
import { dailyShuffle } from '../library/dailyShuffle.ts'
import type { ImdbScores } from '../library/imdbScores.ts'

export interface CardMovie extends MovieSummary {
  progress: { position: number; duration: number; watched: boolean } | null
  availability: { available: boolean; checkedAt: number } | null
  /** The movie's background download ("⬇ 45%" / "Downloaded"); null when none. */
  download: DownloadBadge | null
  /** IMDb rating + votes, once the movie's IMDb id is known (see ImdbScores). */
  imdb: { rating: number; votes: number } | null
}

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
  tmdb: Pick<TmdbClient, 'list' | 'discoverGenre' | 'collection' | 'genres' | 'search' | 'details'>
  progress: ProgressStore
  history: SearchHistory
  db: Db
  getLang: () => Lang
  /** Rows per home page (infinite scroll). */
  homePageSize?: number
  imdb?: Pick<ImdbScores, 'forTmdb'>
}

const LISTS: readonly ListKind[] = ['trending', 'popular', 'top_rated', 'now_playing']
/** TMDB pages a grid may scroll through. */
const MAX_GRID_PAGE = 50

const TITLES: Record<Lang, Record<string, string>> = {
  hu: {
    continue: 'Folytatás', trending: 'Felkapott', popular: 'Népszerű', top_rated: 'Legjobbra értékelt', now_playing: 'Most a mozikban', watched: 'Megnézted',
    'decade-1980': 'A 80-as évek klasszikusai', 'decade-1990': 'A 90-es évek klasszikusai', 'decade-2000': 'A 2000-es évek klasszikusai', gems: 'Rejtett gyöngyszemek', short: 'Rövid filmek (90 perc alatt)',
  },
  en: {
    continue: 'Continue watching', trending: 'Trending now', popular: 'Popular', top_rated: 'Top rated', now_playing: 'In cinemas', watched: 'Watched',
    'decade-1980': 'Classics of the 80s', 'decade-1990': 'Classics of the 90s', 'decade-2000': 'Classics of the 2000s', gems: 'Hidden gems', short: 'Short films (under 90 minutes)',
  },
}

export function annotate(db: Db, progress: ProgressStore, items: MovieSummary[], imdb?: Pick<ImdbScores, 'forTmdb'>): CardMovie[] {
  const ids = items.map((i) => i.id)
  const scores = imdb?.forTmdb(ids)
  const prog = progress.many(ids)
  const avail = getAvailability(db, ids)
  const downloads = downloadBadges(db, ids)
  return items.map((item) => {
    const p = prog.get(item.id)
    const a = avail.get(item.id)
    return {
      ...item,
      progress: p ? { position: p.position, duration: p.duration, watched: p.watched } : null,
      availability: a ? { available: a.available, checkedAt: a.checkedAt } : null,
      download: downloads.get(item.id) ?? null,
      imdb: (() => { const s = scores?.get(item.id); return s ? { rating: s.rating, votes: s.votes } : null })(),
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
    load: () => Promise<MovieSummary[]>
  }

  app.get<{ Querystring: { offset?: string } }>('/api/browse/home', async (req): Promise<HomePage> => {
    const t = TITLES[deps.getLang()]
    const offset = Math.max(0, Math.floor(Number(req.query.offset)) || 0)
    const pageSize = deps.homePageSize ?? 8
    const genres = await tmdb.genres().catch(() => [])
    const specs: RowSpec[] = [
      { id: 'continue', title: t.continue, seeAll: null, local: true, load: () => summariesFor(progress.continueWatching().map((p) => p.tmdbId)) },
      ...LISTS.map((kind) => ({ id: kind, title: t[kind], seeAll: `/browse/list/${kind}`, load: () => tmdb.list(kind) })),
      // Every genre and the curated collections, in a different order every day.
      ...dailyShuffle<RowSpec>(
        [
          ...genres.map((g) => ({ id: `genre-${g.id}`, title: g.name, seeAll: `/browse/genre/${g.id}`, load: () => tmdb.discoverGenre(g.id) })),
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
          rows.push({ id: chunk[k].id, title: chunk[k].title, seeAll: chunk[k].seeAll, items: annotate(db, progress, r.value, deps.imdb) })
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
    } else {
      throw new NotFoundError('Unknown list')
    }
    return { title, items: annotate(db, progress, items, deps.imdb), nextPage: items.length > 0 && page < MAX_GRID_PAGE ? page + 1 : null }
  })

  /** Just the YouTube trailer key (TV/home background preview); details are cached, so this is cheap. */
  app.get<{ Params: { id: string } }>('/api/browse/trailer/:id', async (req): Promise<{ key: string | null }> => {
    const key = await tmdb.details(Number(req.params.id)).then((d) => d.trailerKey, () => null)
    return { key }
  })

  app.get('/api/browse/genres', async (): Promise<GenreTile[]> => {
    const genres = await tmdb.genres()
    const tops = await Promise.allSettled(genres.map((g) => tmdb.discoverGenre(g.id)))
    return genres.map((g, i) => {
      const r = tops[i]
      return { id: g.id, name: g.name, backdropPath: r.status === 'fulfilled' ? (r.value.find((m) => m.backdropPath)?.backdropPath ?? null) : null }
    })
  })

  app.get<{ Params: { id: string }; Querystring: { page?: string } }>('/api/browse/genre/:id', async (req) => {
    const items = await tmdb.discoverGenre(Number(req.params.id), Number(req.query.page ?? 1))
    return annotate(db, progress, items, deps.imdb)
  })

  app.get<{ Querystring: { q?: string; page?: string } }>('/api/search', async (req) => {
    const q = (req.query.q ?? '').trim()
    const results = q ? annotate(db, progress, await tmdb.search(q, Number(req.query.page ?? 1)), deps.imdb) : []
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
