import { vi } from 'vitest'
import { Readable } from 'node:stream'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDb } from '../../src/db/index.ts'
import type { Db } from '../../src/db/index.ts'
import { ProgressStore } from '../../src/library/progress.ts'
import { EpisodeProgressStore } from '../../src/series/progress.ts'
import { CacheIndex } from '../../src/playback/cacheIndex.ts'
import { DownloadStore } from '../../src/playback/downloads.ts'
import { PlaybackManager } from '../../src/playback/manager.ts'
import type { HlsLike } from '../../src/playback/manager.ts'
import type { OpenOptions, OpenedTorrent, StreamableFile } from '../../src/torrent/engine.ts'
import type { MediaInfo } from '../../src/transcode/probe.ts'
import type { HlsSessionOptions } from '../../src/transcode/hlsSession.ts'
import type { Release } from '../../src/ncore/types.ts'
import { segmentAt as planSegmentAt } from '../../src/transcode/remuxArgs.ts'

/** A PlaybackManager over a fake engine / ffmpeg / nCore (shared by the manager and download tests). */

export const fakeRelease = (name: string, sizeBytes?: number): Release => ({ name, ...(sizeBytes !== undefined ? { sizeBytes } : {}) } as unknown as Release)

export const info: MediaInfo = {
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

export type FakeTorrent = OpenedTorrent & {
  counters: { received: number; uploaded: number; progress: number }
  setWindow: ReturnType<typeof vi.fn>
  ensureFile: ReturnType<typeof vi.fn>
  clearWindow: ReturnType<typeof vi.fn>
  setMemoryLimit: ReturnType<typeof vi.fn>
}

export function fakeTorrent(key: string, dir: string, mode: 'rolling' | 'full' = 'full'): FakeTorrent {
  const counters = { received: 6, uploaded: 4, progress: 0.1 }
  const files = [{ name: 'movie.mkv', path: 'M/movie.mkv', length: 100 }, { name: 'movie.hun.srt', path: 'M/movie.hun.srt', length: 10 }]
  return {
    key, infoHash: `hash-${key}`, dir, mode, readAheadSec: 60, torrentFile: Buffer.from(`torrent-${key}`), counters,
    setWindow: vi.fn(),
    clearWindow: vi.fn(),
    windowInfo: () => null,
    setMemoryLimit: vi.fn(),
    files,
    videoIndex: 0,
    video: { name: 'movie.mkv', length: 100, createReadStream: () => Readable.from([Buffer.alloc(1)]) },
    file: (i: number) => {
      const f = files[i]
      if (!f) throw new Error('No such file in torrent')
      return { name: f.name, length: f.length, createReadStream: () => Readable.from([Buffer.alloc(1)]) }
    },
    ensureFile: vi.fn(),
    fileStats: (i: number) => ({ length: files[i]?.length ?? 0, progress: counters.progress, pieceMap: new Array(100).fill(0.5) }),
    subtitles: [{ index: 1, name: 'movie.hun.srt' }],
    readFile: async () => Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nSzia\n'),
    stats: () => ({
      peers: 3, downloadSpeed: 1000, uploadSpeed: 0, progress: counters.progress, downloaded: 10, uploaded: counters.uploaded, received: counters.received, pieceMap: new Array(100).fill(0.5),
      storage: { mode, memoryBytes: 0, memoryLimitBytes: 0, spilledBytes: 0, window: null },
    }),
    addPeer: () => {},
  }
}

export interface SetupOptions {
  settings?: Record<string, unknown>
  /** Release size (bytes) every fake release reports; undefined like an old snapshot. */
  releaseSize?: number
  /** Reuse a database (restart tests). */
  db?: Db
  root?: string
  /** Wire the series episode → file lookup and the episode progress store. */
  series?: boolean
}

export function setup(over: SetupOptions = {}) {
  const root = over.root ?? fs.mkdtempSync(path.join(os.tmpdir(), 'ns-mgr-'))
  const db = over.db ?? openDb(':memory:')
  let now = 0
  const progress = new ProgressStore(db)
  const episodes = new EpisodeProgressStore(db)
  // A two-episode pack: S01E01 = file 0, S01E02 = file 2.
  const series = { fileFor: vi.fn((_torrentId: string, season: number, number: number) => (season === 1 && number === 1 ? 0 : season === 1 && number === 2 ? 2 : null)) }
  const downloadStore = new DownloadStore(db, () => now)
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
  const readKeyframes = vi.fn(async (_file: StreamableFile, _info: MediaInfo): Promise<number[] | null> => null)
  const mgr = new PlaybackManager({
    releases: {
      downloadUrl: (id: string) => (id === 'missing' ? null : `https://ncore.pro/torrents.php?action=download&id=${id}&key=0`),
      find: (id: string) => (id === 'missing' ? null : { tmdbId: 603, release: fakeRelease(`Release.${id}`, over.releaseSize) }),
    },
    ncore,
    engine,
    progress,
    ...(over.series ? { series, episodes } : {}),
    cache,
    downloadStore,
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
  return { mgr, db, engine, opened, ncore, errors, probe, readKeyframes, sessions, progress, episodes, series, cache, downloadStore, root, advance: (ms: number) => { now += ms } }
}
