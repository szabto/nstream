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
import type { OpenOptions, OpenedTorrent } from '../../src/torrent/engine.ts'
import type { MediaInfo } from '../../src/transcode/probe.ts'
import type { HlsSessionOptions } from '../../src/transcode/hlsSession.ts'
import type { Release } from '../../src/ncore/types.ts'
import { NotFoundError, TranscodeLimitError } from '../../src/errors.ts'
import { KeyframeTimeoutError } from '../../src/playback/keyframes.ts'
import { segmentAt as planSegmentAt } from '../../src/transcode/remuxArgs.ts'
import type { ClientCaps } from '../../src/transcode/modes.ts'

const every2s = (until: number) => Array.from({ length: until / 2 }, (_, i) => i * 2)
const TIZEN: ClientCaps = { client: 'tizen', video: ['h264', 'hevc', 'hevc10'], hdr: true, audio: ['aac', 'ac3', 'eac3'], containers: ['mkv', 'mp4'] }

const fakeRelease = (name: string): Release => ({ name } as unknown as Release)

const info: MediaInfo = {
  duration: 6000,
  container: 'matroska',
  bitRate: null,
  startTime: 0,
  video: { codec: 'h264', width: 1920, height: 1080, hdr: false, bitDepth: 8, dvProfile: null, dvCompatId: null, pixFmt: 'yuv420p' },
  audio: [
    { index: 0, lang: 'eng', codec: 'ac3', profile: null, channels: 6, title: null, isDefault: true },
    { index: 1, lang: 'hun', codec: 'ac3', profile: null, channels: 6, title: null, isDefault: false },
  ],
  subtitles: [
    { id: 'emb-0', index: 0, lang: 'hun', codec: 'subrip', title: null, forced: false, kind: 'text', external: false },
    { id: 'emb-1', index: 1, lang: 'eng', codec: 'hdmv_pgs_subtitle', title: null, forced: false, kind: 'image', external: false },
  ],
}

type FakeTorrent = OpenedTorrent & {
  counters: { received: number; uploaded: number }
  setWindow: ReturnType<typeof vi.fn>
  clearWindow: ReturnType<typeof vi.fn>
  setMemoryLimit: ReturnType<typeof vi.fn>
}

function fakeTorrent(key: string, dir: string, mode: 'rolling' | 'full' = 'full'): FakeTorrent {
  const counters = { received: 6, uploaded: 4 }
  return {
    key, infoHash: `hash-${key}`, dir, mode, readAheadSec: 60, torrentFile: Buffer.from(`torrent-${key}`), counters,
    setWindow: vi.fn(),
    clearWindow: vi.fn(),
    windowInfo: () => null,
    setMemoryLimit: vi.fn(),
    files: [{ name: 'movie.mkv', path: 'M/movie.mkv', length: 100 }, { name: 'movie.hun.srt', path: 'M/movie.hun.srt', length: 10 }],
    videoIndex: 0,
    video: { name: 'movie.mkv', length: 100, createReadStream: () => Readable.from([Buffer.alloc(1)]) },
    subtitles: [{ index: 1, name: 'movie.hun.srt' }],
    readFile: async () => Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nSzia\n'),
    stats: () => ({
      peers: 3, downloadSpeed: 1000, uploadSpeed: 0, progress: 0.1, downloaded: 10, uploaded: counters.uploaded, received: counters.received, pieceMap: new Array(100).fill(0.5),
      storage: { mode, memoryBytes: 0, memoryLimitBytes: 0, spilledBytes: 0, window: null },
    }),
    addPeer: () => {},
  }
}

function setup(over: { settings?: Record<string, unknown> } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-mgr-'))
  const db = openDb(':memory:')
  const progress = new ProgressStore(db)
  const cache = new CacheIndex(db, Date.now, path.join(root, 't'))
  const sessions: { opts: HlsSessionOptions; hls: HlsLike & { stop: ReturnType<typeof vi.fn>; prewarm: ReturnType<typeof vi.fn> } }[] = []
  // Like the real engine: open() is idempotent per key (whatever mode is asked for) until close().
  const opened = new Map<string, FakeTorrent>()
  const engine = {
    open: vi.fn(async (_buf: Buffer, key: string, opts?: OpenOptions) => {
      fs.mkdirSync(path.join(root, 't', key), { recursive: true })
      const t = opened.get(key) ?? fakeTorrent(key, path.join(root, 't', key), opts?.mode ?? 'full')
      opened.set(key, t)
      return t
    }),
    close: vi.fn(async (key: string) => void opened.delete(key)),
  }
  const ncore = { downloadTorrent: vi.fn(async () => Buffer.from('d4:infoe')) }
  const errors: string[] = []
  const probe = vi.fn(async (): Promise<MediaInfo> => info)
  // Default: no keyframe index → the transcode path (what every pre-Task-21 test assumes).
  const readKeyframes = vi.fn(async (): Promise<number[] | null> => null)
  let now = 0
  const mgr = new PlaybackManager({
    releases: {
      downloadUrl: (id: string) => (id === 'missing' ? null : `https://ncore.pro/torrents.php?action=download&id=${id}&key=0`),
      find: (id: string) => ({ tmdbId: 603, release: fakeRelease(`Release.${id}`) }),
    },
    ncore,
    engine,
    progress,
    cache,
    hlsDir: path.join(root, 'hls'),
    internalBaseUrl: 'http://127.0.0.1:8080',
    getSettings: () => ({ lang: 'hu' as const, cacheLimitGb: 100, ...over.settings }),
    onError: (msg) => void errors.push(msg),
    probe,
    readKeyframes,
    createSession: (opts) => {
      const hls = {
        playlist: () => '#EXTM3U',
        segmentAt: (t: number) => (opts.remux ? planSegmentAt(opts.remux.plan.starts, t) : Math.floor(t / 6)),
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
  return { mgr, engine, opened, ncore, errors, probe, readKeyframes, sessions, progress, cache, root, advance: (ms: number) => { now += ms } }
}

describe('PlaybackManager', () => {
  it('start: downloads torrent, probes the internal URL, picks language audio, lists external subs', async () => {
    const { mgr, engine, probe, sessions } = setup()
    const s = await mgr.start({ tmdbId: 603, torrentId: '42' })
    expect(engine.open).toHaveBeenCalledWith(expect.any(Buffer), '42', {
      mode: 'rolling',
      memoryLimitBytes: 2048 * 1024 * 1024,
      readAheadSec: 60,
      keepBehindSec: 60,
    })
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

  it('start returns a media + release summary for the stats panel', async () => {
    const { mgr } = setup()
    const s = await mgr.start({ tmdbId: 7, torrentId: '42', clientName: 'Samsung TV' })
    expect(s.clientName).toBe('Samsung TV')
    expect(s.release).toEqual({ name: 'Release.42', seeders: undefined, leechers: undefined, sizeBytes: undefined })
    expect(s.media).toMatchObject({
      container: 'matroska', videoCodec: 'h264', width: 1920, height: 1080, bitDepth: 8, hdr: false,
      avgBitrate: Math.round((100 * 8) / 6000), sizeBytes: 100,
      audio: { codec: 'ac3', channels: 6, lang: 'hun' },
      output: { encoder: expect.any(String), height: 1080, videoBitrate: 8_000_000, audio: 'aac', audioChannels: 2 },
    })
  })

  it('status adds upload speed, encoded-ahead seconds, storage and the session window', async () => {
    const { mgr, opened } = setup()
    const s = await mgr.start({ tmdbId: 7, torrentId: '42', startAt: 10 })
    const t = opened.get('42')!
    ;(t as { windowInfo: OpenedTorrent['windowInfo'] }).windowInfo = (owner) => (owner === s.sessionId ? { fromSec: 0, playheadSec: 10, toSec: 70, durationSec: 6000 } : null)
    expect(mgr.status(s.sessionId)).toMatchObject({
      uploadSpeed: 0,
      encodedAheadSec: 14, // highestDone 3 → segment ends at 24 s, playhead 10 s
      storage: { mode: 'rolling', memoryBytes: 0, memoryLimitBytes: 0, spilledBytes: 0 },
      window: { fromSec: 0, toSec: 70 },
    })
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

  it('sessions() / liveTorrents(): empty when nothing is playing', () => {
    const { mgr } = setup()
    expect(mgr.sessions()).toEqual([])
    expect(mgr.liveTorrents()).toEqual([])
  })

  it('liveTorrents() / sessions(): live + lifetime stats, without touching lastSeen', async () => {
    const { mgr, cache, advance } = setup()
    const s = await mgr.start({ tmdbId: 603, torrentId: '42' })
    cache.addTransfer('42', 50, 5) // bytes carried over from an earlier session
    advance(500)
    const at = mgr.liveTorrents()[0]
    expect(mgr.sessions()[0]).toMatchObject({ sessionId: s.sessionId, encoding: true, paused: false, segmentsDone: 4 })
    expect(at).toMatchObject({
      viewers: 1,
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
    })
    expect(at!.pieceMap).toHaveLength(100)
    expect(at!.ratio).toBeCloseTo(9 / 56)

    // Querying liveTorrents()/sessions() must not refresh the idle timer.
    advance(1500)
    await mgr.sweepIdle()
    expect(mgr.sessions()).toEqual([])
    expect(mgr.liveTorrents()).toEqual([])
  })

  it('liveDiskUsage(): live on-disk bytes for the active torrent; empty when nothing is open; does not touch lastSeen', async () => {
    const { mgr, root, advance } = setup()
    expect(await mgr.liveDiskUsage()).toEqual([])
    const s = await mgr.start({ tmdbId: 1, torrentId: '42' })
    fs.writeFileSync(path.join(root, 't', '42', 'data.bin'), Buffer.alloc(8192, 1))

    advance(900) // just under idleMs (1000) since start
    const [usage] = await mgr.liveDiskUsage()
    expect(usage).toMatchObject({ torrentId: '42' })
    expect(usage.bytes).toBeGreaterThanOrEqual(8192)

    // 1100ms have now passed since start (> idleMs): if liveDiskUsage() had refreshed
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

  it('end() is serialized with start(): ending the old session while a same-torrent start is in flight does not close the torrent under the new session', async () => {
    const { mgr, engine } = setup()
    const a = await mgr.start({ tmdbId: 603, torrentId: '42' })
    const next = mgr.start({ tmdbId: 603, torrentId: '42', audioIndex: 0 })
    const ended = mgr.end(a.sessionId)
    const b = await next
    await ended
    expect(engine.close).not.toHaveBeenCalled()
    expect([...mgr.activeTorrentIds()]).toEqual(['42'])
    expect(() => mgr.status(b.sessionId)).not.toThrow()
  })

  it('idle sweep is serialized with start() too', async () => {
    const { mgr, engine, advance } = setup()
    await mgr.start({ tmdbId: 603, torrentId: '42' })
    advance(5000)
    const next = mgr.start({ tmdbId: 603, torrentId: '42', audioIndex: 0 })
    const swept = mgr.sweepIdle()
    const b = await next
    await swept
    expect(engine.close).not.toHaveBeenCalled()
    expect(() => mgr.status(b.sessionId)).not.toThrow()
  })

  it('starting a cached torrent never evicts it while ending the previous session', async () => {
    const { mgr, engine, cache, root } = setup({ settings: { cacheLimitGb: 0 } })
    const dir43 = path.join(root, 't', '43')
    fs.mkdirSync(dir43, { recursive: true })
    fs.writeFileSync(path.join(dir43, 'movie.mkv'), 'cached')
    cache.touch('43', dir43, 5000)
    await mgr.start({ tmdbId: 1, torrentId: '42' })
    await mgr.start({ tmdbId: 2, torrentId: '43' })
    expect(fs.existsSync(path.join(dir43, 'movie.mkv'))).toBe(true)
    expect(engine.open).toHaveBeenLastCalledWith(expect.any(Buffer), '43', expect.objectContaining({ mode: 'full' }))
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

  describe('playback modes', () => {
    it('no caps (current web player) + H.264/AC3 with a keyframe index → remux, audio to AAC', async () => {
      const { mgr, sessions, readKeyframes, progress } = setup()
      readKeyframes.mockResolvedValue(every2s(6000))
      progress.save({ tmdbId: 603, position: 1303, duration: 6000 })
      const s = await mgr.start({ tmdbId: 603, torrentId: '42' })
      expect(s).toMatchObject({ mode: 'remux', audioMode: 'aac', directUrl: null, playlistUrl: `/stream/${s.sessionId}/index.m3u8`, hlsTimeOffset: 2 })
      expect(s.modeReason).toMatch(/AAC/)
      expect(sessions[0].opts.kind).toBe('remux')
      expect(sessions[0].opts.remux!.audio).toBe('aac')
      expect(sessions[0].opts.remux!.plan.starts.slice(0, 4)).toEqual([0, 6, 12, 18])
      expect(sessions[0].opts.remux!.plan.firstKeyframe).toBe(0)
      expect(sessions[0].hls.prewarm).toHaveBeenCalledWith(217) // 1303 s lies in [1302, 1308)
    })

    it('no keyframe index → transcode', async () => {
      const { mgr, sessions } = setup()
      const s = await mgr.start({ tmdbId: 1, torrentId: '42' })
      expect(s).toMatchObject({ mode: 'transcode', audioMode: 'aac', directUrl: null, hlsTimeOffset: 0 })
      expect(s.modeReason).toMatch(/keyframe/i)
      expect(sessions[0].opts.kind).toBe('transcode')
    })

    it('a sparse index (segments over 20 s) is not usable for remuxing', async () => {
      const { mgr, readKeyframes } = setup()
      readKeyframes.mockResolvedValue(Array.from({ length: 200 }, (_, i) => i * 30))
      expect((await mgr.start({ tmdbId: 1, torrentId: '42' })).mode).toBe('transcode')
    })

    it('keyframes are shifted onto the -start_at_zero timeline', async () => {
      const { mgr, probe, readKeyframes, sessions } = setup()
      probe.mockResolvedValue({ ...info, startTime: 0.5 })
      readKeyframes.mockResolvedValue(every2s(6000).map((t) => t + 0.5))
      await mgr.start({ tmdbId: 1, torrentId: '42' })
      expect(sessions[0].opts.remux!.plan.starts.slice(0, 3)).toEqual([0, 6, 12])
    })

    it('tizen caps + supported container/codecs → direct; a remux fallback session is ready but not started', async () => {
      const { mgr, sessions, readKeyframes } = setup()
      readKeyframes.mockResolvedValue(every2s(6000))
      const s = await mgr.start({ tmdbId: 1, torrentId: '42', caps: TIZEN })
      // The fallback playlist is a remux, so its timestamps carry the remux offset; the file has none.
      expect(s).toMatchObject({ mode: 'direct', audioMode: 'copy', directUrl: `/stream/${s.sessionId}/file`, hlsTimeOffset: 2 })
      expect(sessions[0].opts.kind).toBe('remux')
      expect(sessions[0].hls.prewarm).not.toHaveBeenCalled()
      expect(mgr.directFile(s.sessionId).name).toBe('movie.mkv')
    })

    it('tizen + TrueHD → remux with EAC3', async () => {
      const { mgr, probe, readKeyframes, sessions } = setup()
      probe.mockResolvedValue({ ...info, audio: [{ ...info.audio[1], codec: 'truehd', channels: 8 }] })
      readKeyframes.mockResolvedValue(every2s(6000))
      const s = await mgr.start({ tmdbId: 1, torrentId: '42', caps: TIZEN })
      expect(s).toMatchObject({ mode: 'remux', audioMode: 'eac3' })
      expect(sessions[0].opts.remux!.audio).toBe('eac3')
    })

    it('forceTranscode and burned image subtitles transcode even with an index', async () => {
      const { mgr, readKeyframes, sessions } = setup()
      readKeyframes.mockResolvedValue(every2s(6000))
      expect((await mgr.start({ tmdbId: 1, torrentId: '42', caps: TIZEN, forceTranscode: true })).mode).toBe('transcode')
      expect(sessions[0].opts.kind).toBe('transcode')
      const burned = await mgr.start({ tmdbId: 1, torrentId: '42', subtitleId: 'emb-1' })
      expect(burned).toMatchObject({ mode: 'transcode', burnedSubtitleId: 'emb-1' })
    })

    it('reads the keyframe index once per torrent (cached with the probe)', async () => {
      const { mgr, readKeyframes } = setup()
      readKeyframes.mockResolvedValue(every2s(6000))
      await mgr.start({ tmdbId: 1, torrentId: '42' })
      await mgr.start({ tmdbId: 1, torrentId: '42', audioIndex: 0 })
      expect(readKeyframes).toHaveBeenCalledTimes(1)
      expect(readKeyframes).toHaveBeenCalledWith(expect.objectContaining({ key: '42' }), expect.objectContaining({ container: 'matroska' }))
    })

    it('forceTranscode skips the keyframe read entirely; a later normal start reads it', async () => {
      const { mgr, readKeyframes } = setup()
      readKeyframes.mockResolvedValue(every2s(6000))
      expect((await mgr.start({ tmdbId: 1, torrentId: '42', forceTranscode: true })).mode).toBe('transcode')
      expect(readKeyframes).not.toHaveBeenCalled()
      expect((await mgr.start({ tmdbId: 1, torrentId: '42' })).mode).toBe('remux')
      expect(readKeyframes).toHaveBeenCalledTimes(1)
    })

    it('a failed/timed-out keyframe read is not cached: transcode now, retried on the next start', async () => {
      const { mgr, readKeyframes } = setup()
      readKeyframes.mockRejectedValueOnce(new KeyframeTimeoutError()).mockResolvedValue(every2s(6000))
      expect((await mgr.start({ tmdbId: 1, torrentId: '42' })).mode).toBe('transcode')
      expect((await mgr.start({ tmdbId: 1, torrentId: '42' })).mode).toBe('remux')
      await mgr.start({ tmdbId: 1, torrentId: '42' })
      expect(readKeyframes).toHaveBeenCalledTimes(2)
    })

    it('a real "no index" result (null) is cached', async () => {
      const { mgr, readKeyframes } = setup()
      await mgr.start({ tmdbId: 1, torrentId: '42' })
      await mgr.start({ tmdbId: 1, torrentId: '42' })
      expect(readKeyframes).toHaveBeenCalledTimes(1)
    })

    it('directFile() refreshes the idle timer (the viewer is streaming it); file() does not', async () => {
      const { mgr, advance } = setup()
      const s = await mgr.start({ tmdbId: 1, torrentId: '42', caps: TIZEN })
      advance(900)
      mgr.directFile(s.sessionId)
      advance(900)
      await mgr.sweepIdle()
      expect(mgr.file(s.sessionId).name).toBe('movie.mkv')
      advance(1100)
      await mgr.sweepIdle()
      expect(() => mgr.directFile(s.sessionId)).toThrow(NotFoundError)
    })
  })
})

describe('PlaybackManager storage modes', () => {
  it('rolling (default): the window starts at startAt; progress reports move it; segment / direct-range seeks move it, buffering ahead does not', async () => {
    const { mgr, opened } = setup({ settings: { readAheadSec: 60 } })
    const s = await mgr.start({ tmdbId: 1, torrentId: '42', startAt: 600 })
    const t = opened.get('42')!
    expect(t.mode).toBe('rolling')
    expect(t.setWindow).toHaveBeenLastCalledWith(600, 6000, s.sessionId)

    mgr.reportProgress(s.sessionId, 630, 6000)
    expect(t.setWindow).toHaveBeenLastCalledWith(630, 6000, s.sessionId)
    t.setWindow.mockClear()

    await mgr.segment(s.sessionId, 110) // 660 s: within read-ahead of 630 → plain buffering
    expect(t.setWindow).not.toHaveBeenCalled()
    await mgr.segment(s.sessionId, 500) // 3000 s: a seek
    expect(t.setWindow).toHaveBeenLastCalledWith(3000, 6000, s.sessionId)
    await mgr.segment(s.sessionId, 10) // 60 s: a seek back
    expect(t.setWindow).toHaveBeenLastCalledWith(60, 6000, s.sessionId)
  })

  it('direct play: a range start maps to time by average bitrate; header/index reads are ignored', async () => {
    const { mgr, opened } = setup()
    const s = await mgr.start({ tmdbId: 1, torrentId: '42', startAt: 0 })
    const t = opened.get('42')!
    // The fake file is 100 bytes — far smaller than the pinned head/tail — so stub a big one.
    const len = 6000 * 1_000_000
    ;(t.video as { length: number }).length = len
    t.setWindow.mockClear()
    mgr.directFile(s.sessionId, 0)
    mgr.directFile(s.sessionId, len - 1000)
    mgr.directFile(s.sessionId)
    expect(t.setWindow).not.toHaveBeenCalled()
    mgr.directFile(s.sessionId, 3000 * 1_000_000)
    expect(t.setWindow).toHaveBeenLastCalledWith(3000, 6000, s.sessionId)
  })

  it('full ("Download & seed this one"): opens on disk, keeps seeding after the session ends, never LRU-evicted', async () => {
    const { mgr, engine, cache, opened } = setup({ settings: { cacheLimitGb: 0 } })
    const s = await mgr.start({ tmdbId: 1, torrentId: '42', storageMode: 'full' })
    expect(engine.open).toHaveBeenCalledWith(expect.any(Buffer), '42', expect.objectContaining({ mode: 'full' }))
    expect(cache.all().find((e) => e.torrentId === '42')?.seeding).toBe(true)
    expect(mgr.liveTorrents()[0]).toMatchObject({ seeding: true })
    await mgr.end(s.sessionId)
    expect(engine.close).not.toHaveBeenCalled()
    expect(opened.has('42')).toBe(true)
    expect(cache.all().map((e) => e.torrentId)).toEqual(['42']) // cache limit 0, still there
    expect(mgr.seedingTorrents()).toMatchObject([{ torrentId: '42', name: 'Release.42', tmdbId: 1, active: false }])

    // Another movie: the seeding torrent stays open.
    await mgr.start({ tmdbId: 2, torrentId: '43' })
    expect(engine.close).not.toHaveBeenCalledWith('42')
    expect(mgr.seedingTorrents().map((x) => x.torrentId)).toEqual(['42'])
    expect(await mgr.clearCache()).toEqual([])
  })

  it('default storage mode "full" from settings; an explicit rolling override wins', async () => {
    const { mgr, engine } = setup({ settings: { storageMode: 'full' } })
    await mgr.start({ tmdbId: 1, torrentId: '42' })
    expect(engine.open).toHaveBeenLastCalledWith(expect.any(Buffer), '42', expect.objectContaining({ mode: 'full' }))
    await mgr.start({ tmdbId: 1, torrentId: '43', storageMode: 'rolling' })
    expect(engine.open).toHaveBeenLastCalledWith(expect.any(Buffer), '43', expect.objectContaining({ mode: 'rolling' }))
  })

  it('a torrent with data already in the disk cache is reopened from disk (full) without seeding', async () => {
    const { mgr, engine, cache } = setup()
    cache.touch('42', '/x/42', 5000)
    const s = await mgr.start({ tmdbId: 1, torrentId: '42' })
    expect(engine.open).toHaveBeenCalledWith(expect.any(Buffer), '42', expect.objectContaining({ mode: 'full' }))
    await mgr.end(s.sessionId)
    expect(engine.close).toHaveBeenCalledWith('42')
    expect(cache.all()[0].seeding).toBe(false)
  })

  it('switching the playing rolling torrent to full reopens it on disk from its own .torrent', async () => {
    const { mgr, engine, opened, ncore } = setup()
    await mgr.start({ tmdbId: 1, torrentId: '42' })
    expect(opened.get('42')!.mode).toBe('rolling')
    await mgr.start({ tmdbId: 1, torrentId: '42', storageMode: 'full' })
    expect(engine.close).toHaveBeenCalledWith('42')
    expect(engine.open).toHaveBeenLastCalledWith(Buffer.from('torrent-42'), '42', expect.objectContaining({ mode: 'full' }))
    expect(ncore.downloadTorrent).toHaveBeenCalledTimes(1)
    expect(opened.get('42')!.mode).toBe('full')
  })

  it('setSeeding(): pause closes and makes it evictable; resume reopens in full mode; unknown → not_found', async () => {
    const { mgr, engine, cache, ncore } = setup()
    const s = await mgr.start({ tmdbId: 1, torrentId: '42', storageMode: 'full' })
    await mgr.end(s.sessionId)
    expect(await mgr.setSeeding('42', false)).toBe('ok')
    expect(engine.close).toHaveBeenCalledWith('42')
    expect(cache.all()[0].seeding).toBe(false)
    expect(mgr.seedingTorrents()).toEqual([])

    expect(await mgr.setSeeding('42', true)).toBe('ok')
    expect(ncore.downloadTorrent).toHaveBeenCalledTimes(2)
    expect(engine.open).toHaveBeenLastCalledWith(expect.any(Buffer), '42', expect.objectContaining({ mode: 'full' }))
    expect(mgr.seedingTorrents().map((x) => x.torrentId)).toEqual(['42'])
    expect(await mgr.setSeeding('nope', true)).toBe('not_found')
  })

  it('setSeeding(true) while playing from the memory window takes effect when the session ends', async () => {
    const { mgr, engine, opened } = setup()
    const s = await mgr.start({ tmdbId: 1, torrentId: '42' })
    expect(await mgr.setSeeding('42', true)).toBe('ok')
    expect(mgr.seedingTorrents()).toEqual([])
    await mgr.end(s.sessionId)
    expect(engine.close).toHaveBeenCalledWith('42')
    await vi.waitFor(() => expect(mgr.seedingTorrents().map((x) => x.torrentId)).toEqual(['42']))
    expect(opened.get('42')!.mode).toBe('full')
    expect(engine.open).toHaveBeenLastCalledWith(Buffer.from('torrent-42'), '42', expect.objectContaining({ mode: 'full' }))
  })

  it('restoreSeeding() reopens persisted seeding torrents and reports failures', async () => {
    const { mgr, cache, engine, errors } = setup()
    cache.touch('42', '/x/42', 100)
    cache.touch('missing', '/x/m', 100)
    cache.setSeeding('42', true)
    cache.setSeeding('missing', true)
    await mgr.restoreSeeding()
    expect(engine.open).toHaveBeenCalledWith(expect.any(Buffer), '42', expect.objectContaining({ mode: 'full' }))
    expect(mgr.seedingTorrents().map((x) => x.torrentId)).toEqual(['42'])
    expect(errors).toEqual(['could not resume seeding missing'])
  })

  it('transfer accounting adds only deltas for a torrent that stays open across sessions', async () => {
    const { mgr, cache, opened } = setup()
    const s = await mgr.start({ tmdbId: 1, torrentId: '42', storageMode: 'full' })
    await mgr.end(s.sessionId) // +6 / +4
    expect(cache.all()[0]).toMatchObject({ downloadedBytes: 6, uploadedBytes: 4 })
    const t = opened.get('42')!
    t.counters.uploaded = 104 // seeded 100 bytes since
    expect(mgr.seedingTorrents()[0]).toMatchObject({ lifetimeDownloaded: 6, lifetimeUploaded: 104 })
    await mgr.sweepIdle()
    expect(cache.all()[0]).toMatchObject({ downloadedBytes: 6, uploadedBytes: 104 })
    await mgr.sweepIdle()
    expect(cache.all()[0]).toMatchObject({ downloadedBytes: 6, uploadedBytes: 104 })
    // Play it again: still the same open torrent, nothing double counted.
    const s2 = await mgr.start({ tmdbId: 1, torrentId: '42' })
    expect(mgr.liveTorrents()[0]).toMatchObject({ lifetimeDownloaded: 6, lifetimeUploaded: 104 })
    await mgr.end(s2.sessionId)
    expect(cache.all()[0]).toMatchObject({ downloadedBytes: 6, uploadedBytes: 104 })
  })

  it('end() after a failed first start (probe) still records that session\'s transfer', async () => {
    const { mgr, probe, cache } = setup()
    probe.mockRejectedValueOnce(new Error('ffprobe exploded'))
    await expect(mgr.start({ tmdbId: 1, torrentId: '42' })).rejects.toThrow('ffprobe exploded')
    expect(cache.all().find((e) => e.torrentId === '42')).toMatchObject({ downloadedBytes: 6, uploadedBytes: 4 })
  })

  it('setSeeding(true) persists the flag only once the torrent opened; a failure leaves it unflagged and rejects', async () => {
    const { mgr, cache, ncore } = setup()
    cache.touch('42', '/x/42', 100)
    ncore.downloadTorrent.mockRejectedValueOnce(new Error('ncore down'))
    await expect(mgr.setSeeding('42', true)).rejects.toThrow('ncore down')
    expect(cache.all()[0].seeding).toBe(false)
    expect(mgr.seedingTorrents()).toEqual([])
    expect(await mgr.setSeeding('42', true)).toBe('ok')
    expect(cache.all()[0].seeding).toBe(true)
  })

  it('seek detection uses the read-ahead the torrent was opened with, not a later settings change', async () => {
    const settings: Record<string, unknown> = { readAheadSec: 60 }
    const { mgr, opened } = setup({ settings })
    const s = await mgr.start({ tmdbId: 1, torrentId: '42', startAt: 600 })
    const t = opened.get('42')!
    settings.readAheadSec = 1800 // changed after open
    t.setWindow.mockClear()
    await mgr.segment(s.sessionId, 150) // 900 s: beyond the torrent's 60 s read-ahead → a seek
    expect(t.setWindow).toHaveBeenLastCalledWith(900, 6000, s.sessionId)
  })

  it('removeCached() of a seeding torrent stops seeding and deletes it', async () => {
    const { mgr, engine, cache } = setup()
    const s = await mgr.start({ tmdbId: 1, torrentId: '42', storageMode: 'full' })
    await mgr.end(s.sessionId)
    expect(await mgr.removeCached('42')).toBe('removed')
    expect(engine.close).toHaveBeenCalledWith('42')
    expect(mgr.seedingTorrents()).toEqual([])
    expect(cache.all()).toEqual([])
  })
})

describe('PlaybackManager with several viewers (clients)', () => {
  const A = { clientId: 'tv', clientName: 'Samsung TV' }
  const B = { clientId: 'mac', clientName: 'Chrome on Mac' }

  it('two clients on different torrents both play: both HLS sessions stay alive', async () => {
    const { mgr, engine, sessions } = setup()
    const a = await mgr.start({ tmdbId: 1, torrentId: '42', ...A })
    const b = await mgr.start({ tmdbId: 2, torrentId: '43', ...B })
    expect(engine.close).not.toHaveBeenCalled()
    expect(sessions[0].hls.stop).not.toHaveBeenCalled()
    expect(sessions[1].hls.stop).not.toHaveBeenCalled()
    expect(mgr.status(a.sessionId).sessionId).toBe(a.sessionId)
    expect(mgr.status(b.sessionId).sessionId).toBe(b.sessionId)
    expect([...mgr.activeTorrentIds()].sort()).toEqual(['42', '43'])
  })

  it('a client restarting replaces only its own session', async () => {
    const { mgr, engine, sessions } = setup()
    const a1 = await mgr.start({ tmdbId: 1, torrentId: '42', ...A })
    const b = await mgr.start({ tmdbId: 2, torrentId: '43', ...B })
    const a2 = await mgr.start({ tmdbId: 3, torrentId: '44', ...A })
    expect(sessions[0].hls.stop).toHaveBeenCalled()
    expect(sessions[1].hls.stop).not.toHaveBeenCalled()
    expect(engine.close).toHaveBeenCalledWith('42')
    expect(engine.close).not.toHaveBeenCalledWith('43')
    expect(() => mgr.status(a1.sessionId)).toThrow(NotFoundError)
    expect(() => mgr.status(b.sessionId)).not.toThrow()
    expect(() => mgr.status(a2.sessionId)).not.toThrow()
  })

  it('a missing clientId falls back to one shared "default" client (old clients replace each other)', async () => {
    const { mgr } = setup()
    const a = await mgr.start({ tmdbId: 1, torrentId: '42' })
    await mgr.start({ tmdbId: 2, torrentId: '43' })
    expect(() => mgr.status(a.sessionId)).toThrow(NotFoundError)
  })

  it('two clients on the same torrent share one engine.open / .torrent download / probe, with independent HLS sessions', async () => {
    const { mgr, engine, ncore, probe, sessions } = setup()
    const [a, b] = await Promise.all([
      mgr.start({ tmdbId: 1, torrentId: '42', ...A }),
      mgr.start({ tmdbId: 1, torrentId: '42', ...B, audioIndex: 0 }),
    ])
    expect(engine.open).toHaveBeenCalledTimes(1)
    expect(ncore.downloadTorrent).toHaveBeenCalledTimes(1)
    expect(probe).toHaveBeenCalledTimes(1)
    expect(a.sessionId).not.toBe(b.sessionId)
    expect(sessions).toHaveLength(2)
    expect(sessions[0].opts.dir).not.toBe(sessions[1].opts.dir)
    expect(sessions[1].opts.audioIndex).toBe(0)
    expect(mgr.liveTorrents()).toMatchObject([{ torrentId: '42', viewers: 2 }])
  })

  it('one viewer leaving keeps the shared torrent open for the other; the last one closes it', async () => {
    const { mgr, engine, opened, sessions } = setup()
    const a = await mgr.start({ tmdbId: 1, torrentId: '42', ...A })
    const b = await mgr.start({ tmdbId: 1, torrentId: '42', ...B })
    const t = opened.get('42')!
    await mgr.end(a.sessionId)
    expect(engine.close).not.toHaveBeenCalled()
    expect(t.clearWindow).toHaveBeenCalledWith(a.sessionId)
    expect(sessions[1].hls.stop).not.toHaveBeenCalled()
    expect(() => mgr.status(b.sessionId)).not.toThrow()
    expect(await mgr.removeCached('42')).toBe('active')
    await mgr.end(b.sessionId)
    expect(engine.close).toHaveBeenCalledWith('42')
  })

  it('each session moves its own window of the shared torrent', async () => {
    const { mgr, opened } = setup()
    const a = await mgr.start({ tmdbId: 1, torrentId: '42', ...A, startAt: 100 })
    const b = await mgr.start({ tmdbId: 1, torrentId: '42', ...B, startAt: 3000 })
    const t = opened.get('42')!
    expect(t.setWindow).toHaveBeenCalledWith(100, 6000, a.sessionId)
    expect(t.setWindow).toHaveBeenCalledWith(3000, 6000, b.sessionId)
    mgr.reportProgress(a.sessionId, 130, 6000)
    expect(t.setWindow).toHaveBeenLastCalledWith(130, 6000, a.sessionId)
    t.setWindow.mockClear()
    await mgr.segment(b.sessionId, 510) // 3060 s: within b's read-ahead
    expect(t.setWindow).not.toHaveBeenCalled()
    await mgr.segment(b.sessionId, 100) // 600 s: a seek for b only
    expect(t.setWindow).toHaveBeenLastCalledWith(600, 6000, b.sessionId)
  })

  it('the idle sweep ends only the stale session', async () => {
    const { mgr, engine, advance } = setup()
    const a = await mgr.start({ tmdbId: 1, torrentId: '42', ...A })
    const b = await mgr.start({ tmdbId: 1, torrentId: '42', ...B })
    advance(800)
    mgr.status(b.sessionId)
    advance(800)
    await mgr.sweepIdle()
    expect(() => mgr.status(a.sessionId)).toThrow(NotFoundError)
    expect(() => mgr.status(b.sessionId)).not.toThrow()
    expect(engine.close).not.toHaveBeenCalled()
  })

  it('a start stuck on one client does not hold up another client', async () => {
    const { mgr, ncore } = setup()
    let release: () => void = () => {}
    ncore.downloadTorrent.mockImplementationOnce(() => new Promise((r) => (release = () => r(Buffer.from('d4:infoe')))))
    const stuck = mgr.start({ tmdbId: 1, torrentId: '42', ...A })
    const b = await mgr.start({ tmdbId: 2, torrentId: '43', ...B })
    expect(() => mgr.status(b.sessionId)).not.toThrow()
    release()
    await stuck
  })

  describe('transcode limit', () => {
    it('a transcode beyond maxTranscodes fails with TranscodeLimitError and leaves nothing behind; direct/remux do not count', async () => {
      const { mgr, engine, readKeyframes, sessions } = setup({ settings: { maxTranscodes: 1 } })
      await mgr.start({ tmdbId: 1, torrentId: '42', ...A }) // no index → transcode
      const err = await mgr.start({ tmdbId: 2, torrentId: '43', ...B }).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(TranscodeLimitError)
      expect((err as Error).message).toBe('1 transcoded stream is already playing (limit 1). Stop one and try again.')
      expect(engine.close).toHaveBeenCalledWith('43')
      expect(sessions).toHaveLength(1)
      expect([...mgr.activeTorrentIds()]).toEqual(['42'])
      // A remux start on another client is fine.
      readKeyframes.mockResolvedValue(every2s(6000))
      expect((await mgr.start({ tmdbId: 3, torrentId: '44', clientId: 'ipad' })).mode).toBe('remux')
    })

    it('the message suggests the original quality when transcoding was forced', async () => {
      const { mgr, readKeyframes } = setup({ settings: { maxTranscodes: 1 } })
      readKeyframes.mockResolvedValue(every2s(6000))
      await mgr.start({ tmdbId: 1, torrentId: '42', ...A, forceTranscode: true })
      await expect(mgr.start({ tmdbId: 2, torrentId: '43', ...B, forceTranscode: true })).rejects.toThrow(/or play the original quality\.$/)
    })

    it('the same client replacing its own transcode session is not counted', async () => {
      const { mgr } = setup({ settings: { maxTranscodes: 1 } })
      await mgr.start({ tmdbId: 1, torrentId: '42', ...A })
      const again = await mgr.start({ tmdbId: 1, torrentId: '42', ...A, audioIndex: 0 })
      expect(again.mode).toBe('transcode')
    })

    it('defaults to 3', async () => {
      const { mgr } = setup()
      for (const c of ['a', 'b', 'c']) await mgr.start({ tmdbId: 1, torrentId: c, clientId: c })
      await expect(mgr.start({ tmdbId: 1, torrentId: 'd', clientId: 'd' })).rejects.toBeInstanceOf(TranscodeLimitError)
    })
  })

  it('the memory limit is a total, split evenly over open rolling torrents (recomputed on open and close)', async () => {
    const { mgr, engine, opened } = setup({ settings: { memoryLimitMb: 1000 } })
    const a = await mgr.start({ tmdbId: 1, torrentId: '42', ...A })
    expect(engine.open).toHaveBeenLastCalledWith(expect.any(Buffer), '42', expect.objectContaining({ memoryLimitBytes: 1000 * 1024 * 1024 }))
    const t42 = opened.get('42')!
    const b = await mgr.start({ tmdbId: 2, torrentId: '43', ...B })
    expect(engine.open).toHaveBeenLastCalledWith(expect.any(Buffer), '43', expect.objectContaining({ memoryLimitBytes: 500 * 1024 * 1024 }))
    expect(t42.setMemoryLimit).toHaveBeenLastCalledWith(500 * 1024 * 1024)
    // A full-mode torrent takes no share.
    await mgr.start({ tmdbId: 3, torrentId: '44', clientId: 'ipad', storageMode: 'full' })
    expect(t42.setMemoryLimit).toHaveBeenLastCalledWith(500 * 1024 * 1024)
    await mgr.end(b.sessionId)
    expect(t42.setMemoryLimit).toHaveBeenLastCalledWith(1000 * 1024 * 1024)
    await mgr.end(a.sessionId)
  })

  it('cache eviction never removes a torrent another client is playing', async () => {
    const { mgr, cache, root } = setup({ settings: { cacheLimitGb: 0 } })
    const dir42 = path.join(root, 't', '42')
    fs.mkdirSync(dir42, { recursive: true })
    fs.writeFileSync(path.join(dir42, 'movie.mkv'), 'cached')
    cache.touch('42', dir42, 5000)
    await mgr.start({ tmdbId: 1, torrentId: '42', ...A }) // from disk (full), not seeding
    const b = await mgr.start({ tmdbId: 2, torrentId: '43', ...B })
    await mgr.end(b.sessionId) // evicts down to the limit
    expect(fs.existsSync(path.join(dir42, 'movie.mkv'))).toBe(true)
    expect(cache.all().map((e) => e.torrentId)).toContain('42')
    expect(await mgr.clearCache()).not.toContain('42')
  })

  it('"Download & seed" on a torrent another client streams from memory waits for the last viewer, then seeds', async () => {
    const { mgr, engine, opened, cache } = setup()
    const a = await mgr.start({ tmdbId: 1, torrentId: '42', ...A })
    const b = await mgr.start({ tmdbId: 1, torrentId: '42', ...B, storageMode: 'full' })
    expect(engine.close).not.toHaveBeenCalled() // not reopened under a's reads
    expect(opened.get('42')!.mode).toBe('rolling')
    expect(cache.all()[0].seeding).toBe(true)
    await mgr.end(a.sessionId)
    await mgr.end(b.sessionId)
    expect(engine.close).toHaveBeenCalledWith('42')
    await vi.waitFor(() => expect(mgr.seedingTorrents().map((x) => x.torrentId)).toEqual(['42']))
    expect(opened.get('42')!.mode).toBe('full')
  })

  it('a failing encoder stop still releases the session\'s torrent; a failed replacement does not pin the new torrent', async () => {
    const { mgr, engine, sessions } = setup()
    const a = await mgr.start({ tmdbId: 1, torrentId: '42', ...A })
    sessions[0].hls.stop.mockRejectedValueOnce(new Error('kill failed'))
    await expect(mgr.end(a.sessionId)).rejects.toThrow('kill failed')
    expect(engine.close).toHaveBeenCalledWith('42')

    const b = await mgr.start({ tmdbId: 1, torrentId: '43', ...B })
    sessions[1].hls.stop.mockRejectedValueOnce(new Error('kill failed'))
    await expect(mgr.start({ tmdbId: 1, torrentId: '44', ...B })).rejects.toThrow('kill failed')
    expect(() => mgr.status(b.sessionId)).toThrow(NotFoundError)
    expect(await mgr.removeCached('44')).toBe('not_found') // not 'active': no leftover claim
  })

  it('sessions() lists every live session with its client name, mode and position; liveTorrents() counts viewers', async () => {
    const { mgr } = setup()
    const a = await mgr.start({ tmdbId: 1, torrentId: '42', ...A, startAt: 100 })
    const b = await mgr.start({ tmdbId: 2, torrentId: '43', ...B, startAt: 0 })
    mgr.reportProgress(b.sessionId, 50, 6000)
    expect(mgr.sessions()).toEqual([
      expect.objectContaining({ sessionId: a.sessionId, clientName: 'Samsung TV', tmdbId: 1, torrentId: '42', mode: 'transcode', position: 100, duration: 6000, encoding: true }),
      expect.objectContaining({ sessionId: b.sessionId, clientName: 'Chrome on Mac', tmdbId: 2, torrentId: '43', position: 50 }),
    ])
    expect(mgr.liveTorrents().map((t) => [t.torrentId, t.viewers])).toEqual([['42', 1], ['43', 1]])
  })
})
