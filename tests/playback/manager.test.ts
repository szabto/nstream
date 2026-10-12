import { describe, it, expect, vi } from 'vitest'
import { Readable } from 'node:stream'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDb } from '../../src/db/index.ts'
import { ProgressStore } from '../../src/library/progress.ts'
import { CacheIndex } from '../../src/playback/cacheIndex.ts'
import { PlaybackManager } from '../../src/playback/manager.ts'
import type { HlsLike } from '../../src/playback/manager.ts'
import type { OpenedTorrent } from '../../src/torrent/engine.ts'
import type { MediaInfo } from '../../src/transcode/probe.ts'
import type { HlsSessionOptions } from '../../src/transcode/hlsSession.ts'
import type { Release } from '../../src/ncore/types.ts'
import { NotFoundError } from '../../src/errors.ts'

const fakeRelease = (name: string): Release => ({ name } as unknown as Release)

const info: MediaInfo = {
  duration: 6000,
  video: { codec: 'h264', width: 1920, height: 1080, hdr: false },
  audio: [
    { index: 0, lang: 'eng', codec: 'ac3', channels: 6, title: null, isDefault: true },
    { index: 1, lang: 'hun', codec: 'ac3', channels: 6, title: null, isDefault: false },
  ],
  subtitles: [
    { id: 'emb-0', index: 0, lang: 'hun', codec: 'subrip', title: null, forced: false, kind: 'text', external: false },
    { id: 'emb-1', index: 1, lang: 'eng', codec: 'hdmv_pgs_subtitle', title: null, forced: false, kind: 'image', external: false },
  ],
}

function fakeTorrent(key: string, dir: string): OpenedTorrent {
  return {
    key, infoHash: `hash-${key}`, dir,
    files: [{ name: 'movie.mkv', path: 'M/movie.mkv', length: 100 }, { name: 'movie.hun.srt', path: 'M/movie.hun.srt', length: 10 }],
    videoIndex: 0,
    video: { name: 'movie.mkv', length: 100, createReadStream: () => Readable.from([Buffer.alloc(1)]) },
    subtitles: [{ index: 1, name: 'movie.hun.srt' }],
    readFile: async () => Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nSzia\n'),
    stats: () => ({ peers: 3, downloadSpeed: 1000, uploadSpeed: 0, progress: 0.1, downloaded: 10, uploaded: 4, received: 6, pieceMap: new Array(100).fill(0.5) }),
    addPeer: () => {},
  }
}

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-mgr-'))
  const db = openDb(':memory:')
  const progress = new ProgressStore(db)
  const cache = new CacheIndex(db)
  const sessions: { opts: HlsSessionOptions; hls: HlsLike & { stop: ReturnType<typeof vi.fn>; prewarm: ReturnType<typeof vi.fn> } }[] = []
  const engine = {
    open: vi.fn(async (_buf: Buffer, key: string) => {
      fs.mkdirSync(path.join(root, 't', key), { recursive: true })
      return fakeTorrent(key, path.join(root, 't', key))
    }),
    close: vi.fn(async () => {}),
  }
  const probe = vi.fn(async () => info)
  let now = 0
  const mgr = new PlaybackManager({
    releases: {
      downloadUrl: (id: string) => (id === 'missing' ? null : `https://ncore.pro/torrents.php?action=download&id=${id}&key=0`),
      find: (id: string) => ({ tmdbId: 603, release: fakeRelease(`Release.${id}`) }),
    },
    ncore: { downloadTorrent: vi.fn(async () => Buffer.from('d4:infoe')) },
    engine,
    progress,
    cache,
    hlsDir: path.join(root, 'hls'),
    internalBaseUrl: 'http://127.0.0.1:8080',
    getSettings: () => ({ lang: 'hu', cacheLimitGb: 100 }),
    probe,
    createSession: (opts) => {
      const hls = {
        playlist: () => '#EXTM3U',
        prewarm: vi.fn(),
        getSegment: vi.fn(async (n: number) => `/seg${n}.ts`),
        subtitleVtt: (i: number) => `WEBVTT\n\nemb ${i}`,
        status: () => ({ encoding: true, paused: false, startSegment: 0, highestDone: 3, segmentsDone: 4, lastError: null }),
        stop: vi.fn(async () => {}),
      }
      sessions.push({ opts, hls })
      return hls
    },
    idleMs: 1000,
    now: () => now,
  })
  return { mgr, engine, probe, sessions, progress, cache, root, advance: (ms: number) => { now += ms } }
}

describe('PlaybackManager', () => {
  it('start: downloads torrent, probes the internal URL, picks language audio, lists external subs', async () => {
    const { mgr, engine, probe, sessions } = setup()
    const s = await mgr.start({ tmdbId: 603, torrentId: '42' })
    expect(engine.open).toHaveBeenCalledWith(expect.any(Buffer), '42')
    expect(probe).toHaveBeenCalledWith(`http://127.0.0.1:8080/internal/file/${s.sessionId}`)
    expect(s.audioIndex).toBe(1)
    expect(s.subtitles.map((x) => x.id)).toEqual(['emb-0', 'emb-1', 'ext-1'])
    expect(s.subtitles[2]).toMatchObject({ lang: 'hun', kind: 'text', external: true })
    expect(s.playlistUrl).toBe(`/stream/${s.sessionId}/index.m3u8`)
    expect(sessions[0].opts).toMatchObject({ audioIndex: 1, burnSubtitleIndex: null, maxHeight: 2160 })
    expect(sessions[0].opts.info.subtitles.every((x) => !x.external)).toBe(true)
    expect(sessions[0].hls.prewarm).toHaveBeenCalledWith(0)
  })

  it('resumes from saved progress', async () => {
    const { mgr, progress, sessions } = setup()
    progress.save({ tmdbId: 603, position: 1300, duration: 6000 })
    const s = await mgr.start({ tmdbId: 603, torrentId: '42' })
    expect(s.startAt).toBe(1300)
    expect(sessions[0].hls.prewarm).toHaveBeenCalledWith(216)
  })

  it('switching audio on the same torrent reuses torrent and probe, replaces HLS session', async () => {
    const { mgr, engine, probe, sessions } = setup()
    const a = await mgr.start({ tmdbId: 603, torrentId: '42' })
    const b = await mgr.start({ tmdbId: 603, torrentId: '42', audioIndex: 0, startAt: 600 })
    expect(b.sessionId).not.toBe(a.sessionId)
    expect(engine.open).toHaveBeenCalledTimes(1)
    expect(probe).toHaveBeenCalledTimes(1)
    expect(engine.close).not.toHaveBeenCalled()
    expect(sessions[0].hls.stop).toHaveBeenCalled()
    expect(sessions[1].opts.audioIndex).toBe(0)
    expect(sessions[1].hls.prewarm).toHaveBeenCalledWith(100)
    expect(() => mgr.status(a.sessionId)).toThrow(NotFoundError)
  })

  it('switching release closes the previous torrent', async () => {
    const { mgr, engine } = setup()
    await mgr.start({ tmdbId: 603, torrentId: '42' })
    await mgr.start({ tmdbId: 603, torrentId: '43' })
    expect(engine.close).toHaveBeenCalledWith('42')
    expect([...mgr.activeTorrentIds()]).toEqual(['43'])
  })

  it('serializes overlapping start() calls so neither orphans its torrent/HLS session', async () => {
    const { mgr, engine, sessions } = setup()
    const [a, b] = await Promise.all([
      mgr.start({ tmdbId: 1, torrentId: '42' }),
      mgr.start({ tmdbId: 1, torrentId: '43' }),
    ])
    expect(a.torrentId).toBe('42')
    expect(b.torrentId).toBe('43')
    expect(engine.close).toHaveBeenCalledWith('42')
    expect([...mgr.activeTorrentIds()]).toEqual(['43'])
    expect(sessions).toHaveLength(2)
    expect(sessions[0].hls.stop).toHaveBeenCalled()
    expect(sessions[1].hls.stop).not.toHaveBeenCalled()
  })

  it('burns image subtitles only', async () => {
    const { mgr, sessions } = setup()
    const img = await mgr.start({ tmdbId: 1, torrentId: '42', subtitleId: 'emb-1' })
    expect(sessions[0].opts.burnSubtitleIndex).toBe(1)
    expect(img.burnedSubtitleId).toBe('emb-1')
    const txt = await mgr.start({ tmdbId: 1, torrentId: '42', subtitleId: 'emb-0' })
    expect(sessions[1].opts.burnSubtitleIndex).toBeNull()
    expect(txt.burnedSubtitleId).toBeNull()
  })

  it('serves embedded and external subtitles as WebVTT', async () => {
    const { mgr } = setup()
    const s = await mgr.start({ tmdbId: 1, torrentId: '42' })
    expect(await mgr.subtitle(s.sessionId, 'emb-0')).toBe('WEBVTT\n\nemb 0')
    expect(await mgr.subtitle(s.sessionId, 'ext-1')).toContain('00:00:01.000 --> 00:00:02.000\nSzia')
    await expect(mgr.subtitle(s.sessionId, 'ext-9')).rejects.toBeInstanceOf(NotFoundError)
  })

  it('reportProgress persists with torrent id; status merges torrent and encoder stats', async () => {
    const { mgr, progress } = setup()
    const s = await mgr.start({ tmdbId: 7, torrentId: '42' })
    mgr.reportProgress(s.sessionId, 120, 6000)
    expect(progress.get(7)).toMatchObject({ position: 120, duration: 6000, torrentId: '42' })
    expect(mgr.status(s.sessionId)).toMatchObject({ peers: 3, progress: 0.1, encoding: true, segmentsDone: 4 })
  })

  it('end() stops encoder, closes torrent and records cache usage; idle sweep ends stale sessions', async () => {
    const { mgr, engine, sessions, cache, advance } = setup()
    const s = await mgr.start({ tmdbId: 1, torrentId: '42' })
    advance(500)
    mgr.status(s.sessionId)
    await mgr.sweepIdle()
    expect(engine.close).not.toHaveBeenCalled()
    advance(1500)
    await mgr.sweepIdle()
    expect(sessions[0].hls.stop).toHaveBeenCalled()
    expect(engine.close).toHaveBeenCalledWith('42')
    expect(cache.all().map((e) => e.torrentId)).toEqual(['42'])
    expect(() => mgr.file(s.sessionId)).toThrow(NotFoundError)
  })

  it('unknown release → NotFoundError', async () => {
    const { mgr } = setup()
    await expect(mgr.start({ tmdbId: 1, torrentId: 'missing' })).rejects.toBeInstanceOf(NotFoundError)
  })

  it('cleans up the torrent and session slot when probe fails', async () => {
    const { mgr, engine, probe } = setup()
    probe.mockRejectedValueOnce(new Error('ffprobe exploded'))
    await expect(mgr.start({ tmdbId: 1, torrentId: '42' })).rejects.toThrow('ffprobe exploded')
    expect([...mgr.activeTorrentIds()]).toEqual([])
    expect(engine.close).toHaveBeenCalledWith('42')
  })

  it('start(): records cache meta (release name, tmdbId, size) via touch', async () => {
    const { mgr, cache } = setup()
    await mgr.start({ tmdbId: 603, torrentId: '42' })
    expect(cache.all()[0]).toMatchObject({ torrentId: '42', name: 'Release.42', tmdbId: 603, sizeBytes: 100 })
  })

  it('activeTorrent(): null when nothing is active', () => {
    const { mgr } = setup()
    expect(mgr.activeTorrent()).toBeNull()
  })

  it('activeTorrent(): live + lifetime stats, without touching lastSeen', async () => {
    const { mgr, cache, advance } = setup()
    const s = await mgr.start({ tmdbId: 603, torrentId: '42' })
    cache.addTransfer('42', 50, 5) // bytes carried over from an earlier session
    advance(500)
    const at = mgr.activeTorrent()
    expect(at).toMatchObject({
      sessionId: s.sessionId,
      torrentId: '42',
      tmdbId: 603,
      name: 'Release.42',
      sizeBytes: 100,
      peers: 3,
      downloadSpeed: 1000,
      uploadSpeed: 0,
      progress: 0.1,
      downloaded: 10,
      uploaded: 4,
      lifetimeDownloaded: 56,
      lifetimeUploaded: 9,
      encoding: true,
      paused: false,
      segmentsDone: 4,
    })
    expect(at!.pieceMap).toHaveLength(100)
    expect(at!.ratio).toBeCloseTo(9 / 56)

    // Querying activeTorrent() must not refresh the idle timer.
    advance(1500)
    await mgr.sweepIdle()
    expect(mgr.activeTorrent()).toBeNull()
  })

  it('activeDiskUsage(): live on-disk bytes for the active torrent; null when nothing is active; does not touch lastSeen', async () => {
    const { mgr, root, advance } = setup()
    expect(await mgr.activeDiskUsage()).toBeNull()
    const s = await mgr.start({ tmdbId: 1, torrentId: '42' })
    fs.writeFileSync(path.join(root, 't', '42', 'data.bin'), Buffer.alloc(8192, 1))

    advance(900) // just under idleMs (1000) since start
    const usage = await mgr.activeDiskUsage()
    expect(usage).toMatchObject({ torrentId: '42' })
    expect(usage!.bytes).toBeGreaterThanOrEqual(8192)

    // 1100ms have now passed since start (> idleMs): if activeDiskUsage() had refreshed
    // lastSeen at the 900ms mark, the session would still look fresh (only 200ms old) here.
    advance(200)
    await mgr.sweepIdle()
    expect(() => mgr.file(s.sessionId)).toThrow(NotFoundError)
  })

  it('removeCached(): "active" for the live torrent, "removed"/"not_found" otherwise', async () => {
    const { mgr, cache } = setup()
    const s = await mgr.start({ tmdbId: 603, torrentId: '42' })
    expect(await mgr.removeCached('42')).toBe('active')
    await mgr.end(s.sessionId)
    expect(cache.all().map((e) => e.torrentId)).toContain('42')
    expect(await mgr.removeCached('42')).toBe('removed')
    expect(cache.all().map((e) => e.torrentId)).not.toContain('42')
    expect(await mgr.removeCached('nope')).toBe('not_found')
  })

  it('removeCached() is serialized with start(): a start-in-flight for the same torrent beats a concurrent removeCached', async () => {
    const { mgr, cache } = setup()
    const startPromise = mgr.start({ tmdbId: 603, torrentId: '42' })
    // Called before startPromise is awaited — must not race engine.open/this.active assignment.
    const result = await mgr.removeCached('42')
    expect(result).toBe('active')
    await startPromise
    const row = cache.all().find((e) => e.torrentId === '42')
    expect(row).toBeDefined()
    expect(fs.existsSync(row!.path)).toBe(true)
  })

  it('end(): accumulates session wire bytes (received), not the disk-verified downloaded total, onto the cache entry', async () => {
    const { mgr, cache } = setup()
    const s = await mgr.start({ tmdbId: 1, torrentId: '42' })
    await mgr.end(s.sessionId)
    expect(cache.all()[0]).toMatchObject({ downloadedBytes: 6, uploadedBytes: 4 })
  })

  it('end(): reopening the same torrent must not compound the lifetime total via `downloaded` (fake stats keep `downloaded` fixed at 10 but `received` accumulates correctly across two sessions)', async () => {
    const { mgr, cache } = setup()
    const s1 = await mgr.start({ tmdbId: 1, torrentId: '42' })
    await mgr.end(s1.sessionId)
    expect(cache.all()[0]).toMatchObject({ downloadedBytes: 6, uploadedBytes: 4 })

    // Reopening the same torrent: a naive implementation using `stats.downloaded` (disk-verified,
    // always 10 for this fake, as it would be for a fully-cached real torrent) would double it to 20.
    const s2 = await mgr.start({ tmdbId: 1, torrentId: '42' })
    await mgr.end(s2.sessionId)
    expect(cache.all()[0]).toMatchObject({ downloadedBytes: 12, uploadedBytes: 8 })
  })
})
