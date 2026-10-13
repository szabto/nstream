import { describe, it, expect } from 'vitest'
import { openDb } from '../../src/db/index.ts'
import { EpisodeProgressStore } from '../../src/series/progress.ts'
import type { EpisodeProgress } from '../../src/series/progress.ts'
import { nextEpisodeOf, nextUp, nextUpAired } from '../../src/series/nextUp.ts'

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

it('recentShows: one row per show, newest activity first, corrections (time 0) ignored', () => {
  let now = 10
  const store = new EpisodeProgressStore(openDb(':memory:'), () => now++)
  store.save({ showId: 1, season: 1, number: 1, position: 100, duration: 3000 })
  store.save({ showId: 2, season: 1, number: 1, position: 100, duration: 3000 })
  store.save({ showId: 1, season: 1, number: 2, position: 100, duration: 3000 })
  store.setWatched({ showId: 3, season: 1, number: 1 }, false)
  expect(store.recentShows()).toEqual([{ showId: 1, updatedAt: 12 }, { showId: 2, updatedAt: 11 }])
})

describe('nextUpAired', () => {
  const seasons = [{ number: 1, episodeCount: 10 }]
  const eps = async () => [{ number: 5, airDate: '2011-05-15' }, { number: 6, airDate: '2099-01-01' }, { number: 7, airDate: null }]
  it('a next episode that has not aired yet is not next-up (TMDB counts scheduled episodes)', async () => {
    expect(await nextUpAired([p(1, 4, 3000, true, 9)], seasons, eps, '2026-10-13')).toEqual({ season: 1, number: 5, position: 0 })
    expect(await nextUpAired([p(1, 5, 3000, true, 9)], seasons, eps, '2026-10-13')).toBeNull()
    expect(await nextUpAired([p(1, 6, 3000, true, 9)], seasons, eps, '2026-10-13')).toBeNull() // no air date: not aired
  })
  it('resuming a started episode needs no air-date check', async () => {
    const never = async () => { throw new Error('not called') }
    expect(await nextUpAired([p(1, 6, 700, false, 9)], seasons, never, '2026-10-13')).toEqual({ season: 1, number: 6, position: 700 })
  })
})
