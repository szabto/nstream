import { describe, it, expect, vi } from 'vitest'
import zlib from 'node:zlib'
import { openDb } from '../../src/db/index.ts'
import { ImdbRatings } from '../../src/library/imdbRatings.ts'

const TSV = 'tconst\taverageRating\tnumVotes\ntt0133093\t8.7\t2134567\ntt0000001\t5.7\t2234\ntt9999999\t7.0\t3\nbroken line\n'
const gz = (s: string) => new Response(zlib.gzipSync(Buffer.from(s)), { status: 200 })

function setup(now = 1_000_000_000) {
  let t = now
  const db = openDb(':memory:')
  const fetch = vi.fn(async () => gz(TSV))
  const ratings = new ImdbRatings({ db, fetch, now: () => t })
  return { db, fetch, ratings, advance: (ms: number) => { t += ms } }
}

describe('ImdbRatings', () => {
  it('imports the official dataset (skipping the header, broken lines and titles with too few votes)', async () => {
    const { ratings, fetch } = setup()
    expect(await ratings.refreshIfStale()).toBe(true)
    expect(fetch).toHaveBeenCalledWith('https://datasets.imdbws.com/title.ratings.tsv.gz', expect.anything())
    const m = ratings.many(['tt0133093', 'tt0000001', 'tt9999999', 'tt404'])
    expect(m.get('tt0133093')).toEqual({ rating: 8.7, votes: 2134567 })
    expect(m.get('tt0000001')).toEqual({ rating: 5.7, votes: 2234 })
    expect(m.has('tt9999999')).toBe(false)
    expect(m.has('tt404')).toBe(false)
  })

  it('re-downloads only once a day; a re-import replaces the old numbers', async () => {
    const { ratings, fetch, advance } = setup()
    await ratings.refreshIfStale()
    expect(await ratings.refreshIfStale()).toBe(false)
    advance(25 * 3600_000)
    fetch.mockResolvedValueOnce(gz('tconst\taverageRating\tnumVotes\ntt0133093\t8.8\t2200000\n'))
    expect(await ratings.refreshIfStale()).toBe(true)
    expect(ratings.many(['tt0133093', 'tt0000001'])).toEqual(new Map([['tt0133093', { rating: 8.8, votes: 2200000 }]]))
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('a failed download keeps the old data and is retried next time', async () => {
    const { ratings, fetch, advance } = setup()
    await ratings.refreshIfStale()
    advance(25 * 3600_000)
    fetch.mockResolvedValueOnce(new Response('nope', { status: 503 }))
    await expect(ratings.refreshIfStale()).rejects.toThrow(/503/)
    expect(ratings.many(['tt0133093']).get('tt0133093')?.rating).toBe(8.7)
    expect(await ratings.refreshIfStale()).toBe(true)
  })
})
