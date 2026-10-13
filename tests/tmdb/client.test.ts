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

  it('collections: discover queries for decades, hidden gems and short films, cached per page', async () => {
    const one = { results: [{ id: 9, title: 'X', original_title: 'X', release_date: '1985-01-01', overview: '', poster_path: null, backdrop_path: null, vote_average: 8, genre_ids: [] }] }
    const { client, urls } = setup('abc', { '/3/discover/movie': one })
    expect((await client.collection('decade-1980', 2))[0].id).toBe(9)
    await client.collection('decade-1980', 2)
    await client.collection('gems')
    await client.collection('short')
    expect(urls).toHaveLength(3)
    const [d, g, sh] = urls.map((u) => Object.fromEntries(u.searchParams))
    expect(d).toMatchObject({ 'primary_release_date.gte': '1980-01-01', 'primary_release_date.lte': '1989-12-31', sort_by: 'vote_count.desc', page: '2' })
    expect(g).toMatchObject({ 'vote_average.gte': '7.5', 'vote_count.gte': '200', 'vote_count.lte': '3000', sort_by: 'vote_average.desc' })
    expect(sh).toMatchObject({ 'with_runtime.lte': '90', 'with_runtime.gte': '60', sort_by: 'popularity.desc' })
  })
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
})
