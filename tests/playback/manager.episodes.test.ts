import { describe, it, expect, vi } from 'vitest'
import { setup } from '../helpers/manager.ts'
import { NotFoundError } from '../../src/errors.ts'

/** The helper's fake torrent as a two-episode pack: file 0 = S01E01 (movie.mkv), file 2 = S01E02. */
function pack(h: ReturnType<typeof setup>) {
  const open = h.engine.open.getMockImplementation()!
  h.engine.open.mockImplementation(async (buf, key, opts) => {
    const t = await open(buf, key, opts)
    if (t.files.length === 2) t.files.push({ name: 'Show.S01E02.mkv', path: 'S/Show.S01E02.mkv', length: 200 })
    return t
  })
}

describe('episode sessions', () => {
  it('the server resolves the episode\'s file; progress goes to the episode store, never the movie table', async () => {
    const h = setup({ series: true })
    pack(h)
    const s = await h.mgr.start({ tmdbId: 1399, torrentId: '42', episode: { season: 1, number: 2 } })
    expect(h.series.fileFor).toHaveBeenCalledWith('42', 1, 2)
    expect(s.fileIndex).toBe(2)
    expect(s.episode).toEqual({ season: 1, number: 2 })
    expect(h.mgr.file(s.sessionId).name).toBe('Show.S01E02.mkv')
    h.mgr.reportProgress(s.sessionId, 300, 6000)
    expect(h.episodes.get({ showId: 1399, season: 1, number: 2 })).toMatchObject({ position: 300, torrentId: '42', fileIndex: 2 })
    expect(h.progress.get(1399)).toBeNull()
  })

  it('resumes from the episode\'s own position', async () => {
    const h = setup({ series: true })
    pack(h)
    h.episodes.save({ showId: 1399, season: 1, number: 2, position: 1200, duration: 6000 })
    h.progress.save({ tmdbId: 1399, position: 4000, duration: 6000 }) // a movie with the same TMDB id
    const s = await h.mgr.start({ tmdbId: 1399, torrentId: '42', episode: { season: 1, number: 2 } })
    expect(s.startAt).toBe(1200)
  })

  it('an episode the release does not contain fails with 404', async () => {
    const h = setup({ series: true })
    await expect(h.mgr.start({ tmdbId: 1399, torrentId: '42', episode: { season: 3, number: 1 } })).rejects.toBeInstanceOf(NotFoundError)
    expect(h.engine.close).toHaveBeenCalledWith('42')
  })

  it('without the series service an episode start is a 404 (never the default file)', async () => {
    const h = setup()
    await expect(h.mgr.start({ tmdbId: 1399, torrentId: '42', episode: { season: 1, number: 1 } })).rejects.toBeInstanceOf(NotFoundError)
  })

  it('movie sessions are unchanged: no episode, movie progress', async () => {
    const h = setup({ series: true })
    const s = await h.mgr.start({ tmdbId: 603, torrentId: '42' })
    expect(s.episode).toBeNull()
    h.mgr.reportProgress(s.sessionId, 100, 6000)
    expect(h.progress.get(603)?.position).toBe(100)
  })
})

describe('episode sessions and storage', () => {
  it('an episode streams in rolling mode even when "full" is the default storage mode, and never seeds', async () => {
    const h = setup({ series: true, settings: { storageMode: 'full' } })
    pack(h)
    await h.mgr.start({ tmdbId: 1399, torrentId: '42', episode: { season: 1, number: 2 } })
    expect(h.engine.open).toHaveBeenCalledWith(expect.anything(), '42', expect.objectContaining({ mode: 'rolling' }))
    expect(h.cache.all().find((e) => e.torrentId === '42')?.seeding ?? false).toBe(false)
  })

  it('a live episode torrent carries no movie id (a TV id is not a movie id)', async () => {
    const h = setup({ series: true })
    pack(h)
    await h.mgr.start({ tmdbId: 1399, torrentId: '42', episode: { season: 1, number: 2 } })
    expect(h.mgr.liveTorrents()[0].tmdbId).toBeNull()
  })
})
