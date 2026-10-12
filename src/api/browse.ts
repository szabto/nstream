import type { FastifyInstance } from 'fastify'
import type { Db } from '../db/index.ts'
import { getAvailability } from '../library/availability.ts'
import type { ProgressStore } from '../library/progress.ts'
import type { SearchHistory } from '../library/searchHistory.ts'
import type { Lang } from '../ncore/types.ts'
import { downloadBadges } from '../playback/downloads.ts'
import type { DownloadBadge } from '../playback/downloads.ts'
import type { MovieSummary, TmdbClient } from '../tmdb/client.ts'

export interface CardMovie extends MovieSummary {
  progress: { position: number; duration: number; watched: boolean } | null
  availability: { available: boolean; checkedAt: number } | null
  /** The movie's background download ("⬇ 45%" / "Downloaded"); null when none. */
  download: DownloadBadge | null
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
  const downloads = downloadBadges(db, ids)
  return items.map((item) => {
    const p = prog.get(item.id)
    const a = avail.get(item.id)
    return {
      ...item,
      progress: p ? { position: p.position, duration: p.duration, watched: p.watched } : null,
      availability: a ? { available: a.available, checkedAt: a.checkedAt } : null,
      download: downloads.get(item.id) ?? null,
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
