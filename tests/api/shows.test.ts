import { describe, it, expect, vi } from 'vitest'
import Fastify from 'fastify'
import { registerShowRoutes } from '../../src/api/shows.ts'
import { registerErrorHandler } from '../../src/app.ts'
import { openDb } from '../../src/db/index.ts'
import { NcoreAuthError } from '../../src/errors.ts'
import { toRelease } from '../../src/ncore/releaseParser.ts'
import { EpisodeProgressStore } from '../../src/series/progress.ts'
import { res as res2 } from '../helpers/series.ts'

const show = {
  id: 1399, title: 'Trónok harca', originalTitle: 'Game of Thrones', year: 2011, overview: 'o', posterPath: null, backdropPath: '/b.jpg', rating: 8.5, genreIds: [],
  kind: 'show' as const, imdbId: 'tt0944947', genres: [], cast: [], trailerKey: null, lastYear: 2019, inProduction: false,
  seasons: [{ number: 1, name: '1. évad', episodeCount: 3, airYear: 2011, posterPath: null }, { number: 2, name: '2. évad', episodeCount: 2, airYear: 2012, posterPath: null }],
}

function setup() {
  const tmdb = {
    showDetails: vi.fn(async (id: number) => { if (id === 404) throw new Error('TMDB request failed: HTTP 404'); return show }),
    season: vi.fn(async (id: number, n: number) => {
      if (n === 9) throw new Error('TMDB request failed: HTTP 404')
      const ep = (number: number, name: string) => ({ number, name, overview: '', stillPath: null, runtime: 62, airDate: '2011-04-17', rating: 8 })
      if (n === 2) return { showId: id, number: n, name: '2. évad', overview: '', episodes: [ep(1, 'S2E1'), ep(2, 'S2E2')] }
      return { showId: id, number: n, name: '1. évad', overview: '', episodes: [ep(1, 'Közeleg a tél'), ep(2, 'A királyi út'), ep(3, 'Havas Lord')] }
    }),
  }
  const imdb = { forImdb: vi.fn((id: string | null) => (id ? { imdbId: id, rating: 9.2, votes: 2400000 } : null)), remember: vi.fn() }
  const db = openDb(':memory:')
  const episodes = new EpisodeProgressStore(db)
  const rel = (id: string, seeders: number, res = '1080p') => ({ ...toRelease(res2(id, `Game.of.Thrones.S01.${res}`, seeders)) })
  const versionsS1 = new Map([
    [1, [{ release: rel('p', 20), kind: 'season' as const, fileIndex: 3, sizeBytes: 2e9 }, { release: rel('e', 50, '720p'), kind: 'episode' as const, fileIndex: 0, sizeBytes: 1e9 }]],
    [2, [{ release: rel('dead', 0), kind: 'season' as const, fileIndex: 4, sizeBytes: 2e9 }]],
  ])
  const series = {
    refreshIfStale: vi.fn(async () => {}),
    prepareSeason: vi.fn(async () => {}),
    seasonVersions: vi.fn((_id: number, n: number) => (n === 1 ? versionsS1 : new Map())),
    versions: vi.fn((_id: number, s: number, e: number) => (s === 1 ? versionsS1.get(e) ?? [] : s === 2 && e === 1 ? [{ release: rel('s2', 30), kind: 'season' as const, fileIndex: 0, sizeBytes: 2e9 }] : [])),
    fileFor: vi.fn((torrentId: string, s: number, e: number) => (torrentId === 'pack' && s === 1 && e <= 2 ? e : null)),
    candidates: vi.fn(() => [{ release: rel('p', 20), kind: 'season' as const, seasons: [1] }]),
    readFiles: vi.fn(async () => true),
  }
  const app = Fastify()
  registerErrorHandler(app)
  registerShowRoutes(app, { tmdb, imdb, series, episodes, getPrefs: () => ({ lang: 'en' as const, maxResolution: '2160p' as const, showAll: false }) })
  return { app, tmdb, imdb, series, episodes }
}

describe('shows API', () => {
  it('show page: details + IMDb score, remembers the TV IMDb id', async () => {
    const { app, imdb } = setup()
    const body = (await app.inject('/api/shows/1399')).json()
    expect(body.show).toMatchObject({ id: 1399, kind: 'show', seasons: [{ number: 1 }, { number: 2 }] })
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
    expect((await app.inject('/api/shows/404')).statusCode).toBe(404)
    expect((await app.inject('/api/shows/1399/season/x')).statusCode).toBe(404)
  })

  it('show page: next-up and watched counts per season', async () => {
    const { app, episodes } = setup()
    episodes.save({ showId: 1399, season: 1, number: 1, position: 3000, duration: 3000 })
    const body = (await app.inject('/api/shows/1399')).json()
    expect(body.nextUp).toEqual({ season: 1, number: 2, position: 0 })
    expect(body.watchedCounts).toEqual({ 1: 1 })
  })

  it('season page: refreshes releases, reads the season\'s file lists; per-episode availability, default version, size, progress', async () => {
    const { app, series, episodes } = setup()
    episodes.save({ showId: 1399, season: 1, number: 1, position: 500, duration: 3000 })
    const body = (await app.inject('/api/shows/1399/season/1')).json()
    expect(series.refreshIfStale).toHaveBeenCalledWith(expect.objectContaining({ id: 1399, imdbId: 'tt0944947' }))
    expect(series.prepareSeason).toHaveBeenCalledWith(1399, 1, expect.anything())
    expect(body.episodes.map((e: { number: number; available: boolean; defaultTorrentId: string | null; sizeBytes: number | null }) => [e.number, e.available, e.defaultTorrentId, e.sizeBytes]))
      .toEqual([[1, true, 'p', 2e9], [2, false, null, null], [3, false, null, null]])
    expect(body.episodes[0].progress).toMatchObject({ position: 500 })
    expect(body.error).toBeUndefined()
  })

  it('season page: the release last watched from is the default when it has the episode', async () => {
    const { app, episodes } = setup()
    episodes.save({ showId: 1399, season: 1, number: 9, torrentId: 'e', position: 10, duration: 3000 })
    const body = (await app.inject('/api/shows/1399/season/1')).json()
    expect(body.episodes[0].defaultTorrentId).toBe('e')
  })

  it('season page: an nCore failure still returns the episodes, flagged', async () => {
    const { app, series } = setup()
    series.refreshIfStale.mockRejectedValueOnce(new Error('nCore request failed: HTTP 502'))
    const res = await app.inject('/api/shows/1399/season/1')
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ error: 'refresh_failed' })
    expect(res.json().episodes).toHaveLength(3)
  })

  it('season page: nCore auth errors are not swallowed', async () => {
    const { app, series } = setup()
    series.refreshIfStale.mockRejectedValueOnce(new NcoreAuthError())
    expect((await app.inject('/api/shows/1399/season/1')).statusCode).toBe(401)
  })

  it('episode releases: reads every candidate\'s file list, groups by resolution, episode-file sizes, default', async () => {
    const { app, series } = setup()
    const body = (await app.inject('/api/shows/1399/episode/1/1/releases')).json()
    expect(series.readFiles).toHaveBeenCalledWith('p')
    expect(body.defaultTorrentId).toBe('p')
    expect(body.episodeName).toBe('Közeleg a tél')
    expect(body.groups.map((g: { resolution: string; releases: { torrentId: string; sizeBytes: number; fileIndex: number; packKind: string }[] }) => [g.resolution, g.releases.map((r) => [r.torrentId, r.sizeBytes, r.fileIndex, r.packKind])]))
      .toEqual([['1080p', [['p', 2e9, 3, 'season']]], ['720p', [['e', 1e9, 0, 'episode']]]])
  })

  it('watched toggle per episode', async () => {
    const { app, episodes } = setup()
    const res = await app.inject({ method: 'POST', url: '/api/shows/1399/episode/1/2/watched', payload: { watched: true } })
    expect(res.json()).toMatchObject({ season: 1, number: 2, watched: true })
    expect(episodes.get({ showId: 1399, season: 1, number: 2 })?.watched).toBe(true)
  })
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
})
