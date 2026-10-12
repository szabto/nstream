import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { CacheFullError } from '../../src/errors.ts'
import { downloadBadges } from '../../src/playback/downloads.ts'
import { setup } from '../helpers/manager.ts'

const GB = 1024 ** 3
const states = (mgr: ReturnType<typeof setup>['mgr']) => mgr.downloads.list().map((d) => [d.torrentId, d.state])

describe('DownloadQueue (background downloads)', () => {
  it('add(): opens the release in full mode with no viewer under its own pool user; list() has live stats', async () => {
    const { mgr, engine, cache } = setup({ releaseSize: GB })
    const d = mgr.downloads.add({ tmdbId: 603, torrentId: '42' })
    expect(d).toMatchObject({ torrentId: '42', tmdbId: 603, state: 'active', name: 'Release.42', sizeBytes: GB })
    await mgr.downloads.whenIdle()
    expect(engine.open).toHaveBeenCalledWith(expect.any(Buffer), '42', expect.objectContaining({ mode: 'full' }))
    expect(cache.all()).toMatchObject([{ torrentId: '42', tmdbId: 603, name: 'Release.42', seeding: false }])
    const [row] = mgr.downloads.list()
    expect(row).toMatchObject({ state: 'active', progress: 0.1, peers: 3, downloadSpeed: 1000, error: null })
    expect(row.etaSec).toBeCloseTo((0.9 * GB) / 1000)
    expect(mgr.sessions()).toEqual([]) // not a viewer
  })

  it('add(): 409-style "exists" for a release already in the list; unknown release → NotFound', async () => {
    const { mgr } = setup({ releaseSize: GB })
    mgr.downloads.add({ tmdbId: 603, torrentId: '42' })
    expect(mgr.downloads.add({ tmdbId: 603, torrentId: '42' })).toBe('exists')
    expect(() => mgr.downloads.add({ tmdbId: 1, torrentId: 'missing' })).toThrow(/Unknown release/)
    await mgr.downloads.whenIdle()
  })

  it('at most maxActiveDownloads run; the rest queue and are promoted FIFO when a slot frees', async () => {
    const { mgr, engine } = setup({ releaseSize: GB, settings: { maxActiveDownloads: 2 } })
    for (const id of ['1', '2', '3', '4']) mgr.downloads.add({ tmdbId: 7, torrentId: id })
    await mgr.downloads.whenIdle()
    expect(states(mgr)).toEqual([['1', 'active'], ['2', 'active'], ['3', 'queued'], ['4', 'queued']])
    expect(engine.open).toHaveBeenCalledTimes(2)
    expect(await mgr.downloads.pause('1')).toBe('ok')
    await mgr.downloads.whenIdle()
    expect(states(mgr)).toEqual([['1', 'paused'], ['2', 'active'], ['3', 'active'], ['4', 'queued']])
    expect(engine.open).toHaveBeenLastCalledWith(expect.any(Buffer), '3', expect.objectContaining({ mode: 'full' }))
  })

  it('defaults to 3 active downloads', async () => {
    const { mgr } = setup({ releaseSize: GB })
    for (const id of ['1', '2', '3', '4']) mgr.downloads.add({ tmdbId: 7, torrentId: id })
    await mgr.downloads.whenIdle()
    expect(mgr.downloads.list().map((d) => d.state)).toEqual(['active', 'active', 'active', 'queued'])
  })

  it('pause closes the torrent (files stay); resume re-queues it at the back and reopens it', async () => {
    const { mgr, engine, cache } = setup({ releaseSize: GB, settings: { maxActiveDownloads: 1 } })
    mgr.downloads.add({ tmdbId: 7, torrentId: '1' })
    mgr.downloads.add({ tmdbId: 7, torrentId: '2' })
    await mgr.downloads.whenIdle()
    expect(await mgr.downloads.pause('1')).toBe('ok')
    await mgr.downloads.whenIdle()
    expect(engine.close).toHaveBeenCalledWith('1')
    expect(cache.all().map((e) => e.torrentId)).toContain('1')
    expect(states(mgr)).toEqual([['1', 'paused'], ['2', 'active']])
    expect(await mgr.downloads.pause('1')).toBe('invalid_state')
    expect(await mgr.downloads.resume('1')).toBe('ok')
    expect(states(mgr)).toEqual([['1', 'queued'], ['2', 'active']]) // behind the running one
    await mgr.downloads.pause('2')
    await mgr.downloads.whenIdle()
    expect(states(mgr)).toEqual([['1', 'active'], ['2', 'paused']])
    expect(await mgr.downloads.resume('1')).toBe('invalid_state')
    expect(await mgr.downloads.pause('nope')).toBe('not_found')
    // A queued one can be paused too (never opened).
    await mgr.downloads.resume('2')
    expect(await mgr.downloads.pause('2')).toBe('ok')
  })

  it('completion: state complete, seeding flag set, the pool user switches to seeding, the next one starts', async () => {
    const { mgr, opened, engine, cache } = setup({ releaseSize: GB, settings: { maxActiveDownloads: 1 } })
    mgr.downloads.add({ tmdbId: 7, torrentId: '1' })
    mgr.downloads.add({ tmdbId: 8, torrentId: '2' })
    await mgr.downloads.whenIdle()
    await mgr.downloads.tick()
    expect(states(mgr)).toEqual([['1', 'active'], ['2', 'queued']])
    opened.get('1')!.counters.progress = 1
    await mgr.downloads.tick()
    await mgr.downloads.whenIdle()
    expect(states(mgr)).toEqual([['1', 'complete'], ['2', 'active']])
    expect(mgr.downloads.list()[0]).toMatchObject({ progress: 1, completedAt: expect.any(Number), etaSec: null })
    expect(cache.all().find((e) => e.torrentId === '1')?.seeding).toBe(true)
    expect(engine.close).not.toHaveBeenCalledWith('1')
    expect(mgr.seedingTorrents().map((s) => s.torrentId)).toEqual(['1'])
    // Seeding is paused like any other: the download stays "complete".
    expect(await mgr.setSeeding('1', false)).toBe('ok')
    expect(engine.close).toHaveBeenCalledWith('1')
    expect(states(mgr)[0]).toEqual(['1', 'complete'])
  })

  it('progress is persisted on tick (badges read it from the database)', async () => {
    const { mgr, db, opened } = setup({ releaseSize: GB })
    mgr.downloads.add({ tmdbId: 7, torrentId: '1' })
    await mgr.downloads.whenIdle()
    opened.get('1')!.counters.progress = 0.45
    await mgr.downloads.tick()
    expect(downloadBadges(db, [7, 8])).toEqual(new Map([[7, { torrentId: '1', state: 'active', progress: 0.45 }]]))
  })

  it('remove without files: forgets the download and closes the torrent, files stay as ordinary cache', async () => {
    const { mgr, engine, cache } = setup({ releaseSize: GB })
    mgr.downloads.add({ tmdbId: 7, torrentId: '1' })
    await mgr.downloads.whenIdle()
    expect(await mgr.downloads.remove('1', false)).toBe('removed')
    expect(mgr.downloads.list()).toEqual([])
    expect(engine.close).toHaveBeenCalledWith('1')
    expect(cache.all().map((e) => e.torrentId)).toEqual(['1'])
    expect(await mgr.downloads.remove('1', false)).toBe('not_found')
  })

  it('remove with files: deletes the cache dir and row too; the next queued one starts', async () => {
    const { mgr, cache, root } = setup({ releaseSize: GB, settings: { maxActiveDownloads: 1 } })
    mgr.downloads.add({ tmdbId: 7, torrentId: '1' })
    mgr.downloads.add({ tmdbId: 7, torrentId: '2' })
    await mgr.downloads.whenIdle()
    expect(fs.existsSync(path.join(root, 't', '1'))).toBe(true)
    expect(await mgr.downloads.remove('1', true)).toBe('removed')
    await mgr.downloads.whenIdle()
    expect(fs.existsSync(path.join(root, 't', '1'))).toBe(false)
    expect(cache.all().map((e) => e.torrentId)).toEqual(['2'])
    expect(states(mgr)).toEqual([['2', 'active']])
  })

  it('removing a download someone is watching: with files is refused, without files only releases the download', async () => {
    const { mgr, engine } = setup({ releaseSize: GB })
    mgr.downloads.add({ tmdbId: 7, torrentId: '1' })
    await mgr.downloads.whenIdle()
    const s = await mgr.start({ tmdbId: 7, torrentId: '1', clientId: 'tv' })
    expect(await mgr.downloads.remove('1', true)).toBe('active')
    expect(states(mgr)).toEqual([['1', 'active']])
    expect(await mgr.downloads.remove('1', false)).toBe('removed')
    expect(engine.close).not.toHaveBeenCalled()
    expect(() => mgr.status(s.sessionId)).not.toThrow()
    await mgr.end(s.sessionId)
    expect(engine.close).toHaveBeenCalledWith('1')
  })

  it('DELETE /api/torrents (removeCached) of a downloading torrent nobody watches deletes it and forgets the download', async () => {
    const { mgr, cache } = setup({ releaseSize: GB })
    mgr.downloads.add({ tmdbId: 7, torrentId: '1' })
    await mgr.downloads.whenIdle()
    expect(await mgr.removeCached('1')).toBe('removed')
    expect(mgr.downloads.list()).toEqual([])
    expect(cache.all()).toEqual([])
  })

  it('cache_full: refused when the release exceeds the limit minus downloads, seeding and in-use torrents', async () => {
    const { mgr, cache } = setup({ releaseSize: 2 * GB, settings: { cacheLimitGb: 5 } })
    mgr.downloads.add({ tmdbId: 7, torrentId: '1' }) // 2 GB reserved
    cache.touch('9', '/x/9', 1.5 * GB)
    cache.setSeeding('9', true) // 1.5 GB protected
    cache.touch('8', '/x/8', 3 * GB) // plain LRU cache: evictable, does not count
    expect(() => mgr.downloads.add({ tmdbId: 7, torrentId: '2' })).toThrow(CacheFullError)
    expect(() => mgr.downloads.add({ tmdbId: 7, torrentId: '2' })).toThrow(/2\.0 GB.*1\.5 GB free/)
    expect(states(mgr)).toEqual([['1', 'active']])
    await mgr.downloads.whenIdle()
  })

  it('a viewer starting a downloading release shares the open (full) torrent; it stays open after the viewer leaves', async () => {
    const { mgr, engine, ncore } = setup({ releaseSize: GB })
    mgr.downloads.add({ tmdbId: 7, torrentId: '1' })
    await mgr.downloads.whenIdle()
    const s = await mgr.start({ tmdbId: 7, torrentId: '1', clientId: 'tv', storageMode: 'rolling' })
    expect(engine.open).toHaveBeenCalledTimes(1)
    expect(ncore.downloadTorrent).toHaveBeenCalledTimes(1)
    expect(mgr.liveTorrents()).toMatchObject([{ torrentId: '1', viewers: 1, storage: { mode: 'full' } }])
    await mgr.end(s.sessionId)
    expect(engine.close).not.toHaveBeenCalled()
    expect(states(mgr)).toEqual([['1', 'active']])
  })

  it('a download of a release a viewer streams from memory waits for the last viewer, then reopens it in full mode', async () => {
    const { mgr, engine, opened } = setup({ releaseSize: GB })
    const s = await mgr.start({ tmdbId: 7, torrentId: '1', clientId: 'tv' })
    expect(opened.get('1')!.mode).toBe('rolling')
    mgr.downloads.add({ tmdbId: 7, torrentId: '1' })
    await mgr.downloads.whenIdle()
    expect(engine.close).not.toHaveBeenCalled() // not reopened under the viewer's reads
    expect(states(mgr)).toEqual([['1', 'active']])
    opened.get('1')!.counters.progress = 1 // a memory window "complete" doesn't count
    await mgr.downloads.tick()
    expect(states(mgr)).toEqual([['1', 'active']])
    opened.get('1')!.counters.progress = 0.1
    await mgr.end(s.sessionId)
    expect(engine.close).toHaveBeenCalledWith('1')
    expect(opened.get('1')!.mode).toBe('full')
    expect(engine.open).toHaveBeenLastCalledWith(Buffer.from('torrent-1'), '1', expect.objectContaining({ mode: 'full' }))
  })

  it('a failed reopen on disk after the last viewer leaves is retried by the download (fresh .torrent), not left half-open', async () => {
    const { mgr, engine, opened, ncore, errors } = setup({ releaseSize: GB })
    const s = await mgr.start({ tmdbId: 7, torrentId: '1', clientId: 'tv' })
    mgr.downloads.add({ tmdbId: 7, torrentId: '1' })
    await mgr.downloads.whenIdle()
    engine.open.mockRejectedValueOnce(new Error('disk full'))
    await mgr.end(s.sessionId)
    await mgr.downloads.whenIdle()
    expect(errors).toContain('reopening 1 on disk failed')
    expect(ncore.downloadTorrent).toHaveBeenCalledTimes(2)
    expect(opened.get('1')!.mode).toBe('full')
    expect(states(mgr)).toEqual([['1', 'active']])
  })

  it('eviction and Clear cache never remove downloads (queued, paused or complete)', async () => {
    const settings: Record<string, unknown> = { cacheLimitGb: 100, maxActiveDownloads: 1 }
    const { mgr, cache, root, opened } = setup({ releaseSize: GB, settings })
    for (const id of ['1', '2', '3']) mgr.downloads.add({ tmdbId: 7, torrentId: id })
    await mgr.downloads.whenIdle()
    await mgr.downloads.pause('3')
    opened.get('1')!.counters.progress = 1
    await mgr.downloads.tick()
    await mgr.setSeeding('1', false) // complete, no longer seeding
    await mgr.downloads.whenIdle()
    expect(states(mgr)).toEqual([['1', 'complete'], ['2', 'active'], ['3', 'paused']])
    for (const id of ['1', '2', '3']) {
      fs.mkdirSync(path.join(root, 't', id), { recursive: true })
      fs.writeFileSync(path.join(root, 't', id, 'movie.mkv'), 'data')
      cache.touch(id, path.join(root, 't', id), 5000)
    }
    settings.cacheLimitGb = 0
    const s = await mgr.start({ tmdbId: 9, torrentId: '9', clientId: 'tv' })
    await mgr.end(s.sessionId) // evicts down to the limit
    expect(await mgr.clearCache()).toEqual([])
    for (const id of ['1', '2', '3']) expect(fs.existsSync(path.join(root, 't', id, 'movie.mkv'))).toBe(true)
  })

  it('persistence + restore: active ones reopen, queued/paused keep their state, a failed reopen becomes an error', async () => {
    const first = setup({ releaseSize: GB, settings: { maxActiveDownloads: 2 } })
    for (const id of ['1', '2', '3', 'gone']) first.mgr.downloads.add({ tmdbId: 7, torrentId: id })
    await first.mgr.downloads.whenIdle()
    await first.mgr.downloads.pause('2')
    await first.mgr.downloads.whenIdle()
    await first.mgr.shutdown()
    expect(states(first.mgr)).toEqual([['1', 'active'], ['2', 'paused'], ['3', 'active'], ['gone', 'queued']])

    const second = setup({ db: first.db, root: first.root, releaseSize: GB, settings: { maxActiveDownloads: 2 } })
    let n = 0
    second.ncore.downloadTorrent.mockImplementation(async () => {
      // The second reopen (download 3) fails.
      if (++n === 2) throw new Error('nCore down for https://ncore.pro/x?key=secret')
      return Buffer.from('d4:infoe')
    })
    await second.mgr.restoreDownloads()
    await second.mgr.downloads.whenIdle()
    expect(states(second.mgr)).toEqual([['1', 'active'], ['2', 'paused'], ['3', 'error'], ['gone', 'active']])
    const err = second.mgr.downloads.list().find((d) => d.state === 'error')!
    expect(err.error).toMatch(/nCore down/)
    expect(err.error).not.toContain('secret')
    // An errored download can be resumed.
    await second.mgr.downloads.pause('gone')
    expect(await second.mgr.downloads.resume('3')).toBe('ok')
    await second.mgr.downloads.whenIdle()
    expect(states(second.mgr)).toEqual([['1', 'active'], ['2', 'paused'], ['3', 'active'], ['gone', 'paused']])
  })
})
