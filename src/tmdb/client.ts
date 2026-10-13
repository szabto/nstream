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
  /** 'show' for a TV series; absent (or 'movie') for a movie. */
  kind?: 'movie' | 'show'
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

export const COLLECTION_IDS = ['decade-1980', 'decade-1990', 'decade-2000', 'gems', 'short'] as const
export type CollectionId = (typeof COLLECTION_IDS)[number]

const decade = (from: number): Record<string, string> => ({
  'primary_release_date.gte': `${from}-01-01`,
  'primary_release_date.lte': `${from + 9}-12-31`,
  sort_by: 'vote_count.desc',
})

/** /discover parameters per curated collection. */
const COLLECTIONS: Record<CollectionId, Record<string, string>> = {
  'decade-1980': decade(1980),
  'decade-1990': decade(1990),
  'decade-2000': decade(2000),
  // Highly rated but not widely voted on.
  gems: { 'vote_average.gte': '7.5', 'vote_count.gte': '200', 'vote_count.lte': '3000', sort_by: 'vote_average.desc' },
  short: { 'with_runtime.lte': '90', 'with_runtime.gte': '60', 'vote_count.gte': '300', sort_by: 'popularity.desc' },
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

  /** Curated home rows / grids built on /discover (see COLLECTIONS). */
  collection(id: CollectionId, page = 1): Promise<MovieSummary[]> {
    return this.cachedList(`collection:${id}:${page}`, '/3/discover/movie', { ...COLLECTIONS[id], page: String(page) }, LIST_TTL)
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

  private cachedList(key: string, path: string, params: Record<string, string>, ttl: number, map: (r: Raw) => MovieSummary | null = toSummary): Promise<MovieSummary[]> {
    const lang = this.opts.getLang()
    return cachedJson(this.opts.db, `${key}:${lang}`, ttl, this.now(), async () => {
      const raw = await this.get(path, params)
      return (raw.results ?? []).map(map).filter((m: MovieSummary | null): m is MovieSummary => m !== null)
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
