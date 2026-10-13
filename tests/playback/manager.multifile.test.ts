import { describe, it, expect } from 'vitest'
import { setup } from '../helpers/manager.ts'
import { NotFoundError } from '../../src/errors.ts'

/** The helper's fake torrent, given a second video file (a two-episode pack). */
function twoEpisodes(h: ReturnType<typeof setup>) {
  const open = h.engine.open.getMockImplementation()!
  h.engine.open.mockImplementation(async (buf, key, opts) => {
    const t = await open(buf, key, opts)
    if (t.files.length === 2) t.files.push({ name: 'Show.S01E02.mkv', path: 'S/Show.S01E02.mkv', length: 200 })
    return t
  })
}

describe('sessions on a chosen file', () => {
  it('without fileIndex a session plays the default video file (movies unchanged)', async () => {
    const h = setup()
    const s = await h.mgr.start({ tmdbId: 603, torrentId: '42' })
    expect(s.fileIndex).toBe(0)
    expect(h.mgr.file(s.sessionId).name).toBe('movie.mkv')
  })

  it('two sessions on two files of one torrent probe and index separately and window their own file', async () => {
    const h = setup()
    twoEpisodes(h)
    const a = await h.mgr.start({ tmdbId: 1, torrentId: '42', clientId: 'tv' })
    const b = await h.mgr.start({ tmdbId: 1, torrentId: '42', clientId: 'web', fileIndex: 2 })
    expect(h.mgr.file(b.sessionId).name).toBe('Show.S01E02.mkv')
    expect(h.mgr.file(a.sessionId).name).toBe('movie.mkv')
    expect(h.probe).toHaveBeenCalledTimes(2) // one probe per file, not one per torrent
    expect(h.readKeyframes.mock.calls.map((c) => (c[0] as { name: string }).name).sort()).toEqual(['Show.S01E02.mkv', 'movie.mkv'])
    const t = h.opened.get('42')!
    expect(t.setWindow).toHaveBeenCalledWith(expect.any(Number), expect.any(Number), b.sessionId, 2)
    expect(t.ensureFile).toHaveBeenCalledWith(2)
    // A third session on file 2 reuses its probe.
    await h.mgr.start({ tmdbId: 1, torrentId: '42', clientId: 'phone', fileIndex: 2 })
    expect(h.probe).toHaveBeenCalledTimes(2)
  })

  it('a fileIndex that is not a video file fails the start and releases the torrent', async () => {
    const h = setup()
    await expect(h.mgr.start({ tmdbId: 1, torrentId: '42', fileIndex: 1 })).rejects.toBeInstanceOf(NotFoundError) // the .srt
    await expect(h.mgr.start({ tmdbId: 1, torrentId: '42', fileIndex: 9 })).rejects.toBeInstanceOf(NotFoundError)
    expect(h.engine.close).toHaveBeenCalledWith('42')
  })
  it('a sample file is not playable', async () => {
    const h = setup()
    const open = h.engine.open.getMockImplementation()!
    h.engine.open.mockImplementation(async (buf, key, opts) => {
      const t = await open(buf, key, opts)
      if (t.files.length === 2) t.files.push({ name: 'sample.mkv', path: 'M/Sample/sample.mkv', length: 50 })
      return t
    })
    await expect(h.mgr.start({ tmdbId: 1, torrentId: '42', fileIndex: 2 })).rejects.toBeInstanceOf(NotFoundError)
  })
})
