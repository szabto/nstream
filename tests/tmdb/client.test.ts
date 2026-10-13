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
})

