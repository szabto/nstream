import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import WebTorrent from 'webtorrent'
import type { WTTorrent } from 'webtorrent'
import { TorrentEngine, computePieceMap, pickVideoFile, subtitleFileIndexes } from '../../src/torrent/engine.ts'

describe('pickVideoFile / subtitleFileIndexes', () => {
  const files = [
    { name: 'movie.nfo', path: 'M/movie.nfo', length: 10 },
    { name: 'sample.mkv', path: 'M/Sample/sample.mkv', length: 50_000_000 },
    { name: 'movie.mkv', path: 'M/movie.mkv', length: 9_000_000_000 },
    { name: 'movie.hun.srt', path: 'M/movie.hun.srt', length: 80_000 },
    { name: 'extra.mp4', path: 'M/extra.mp4', length: 300_000_000 },
  ]
  it('picks the largest non-sample video', () => expect(pickVideoFile(files)).toBe(2))
  it('returns -1 without video', () => expect(pickVideoFile([files[0]])).toBe(-1))
  it('lists subtitle files', () => expect(subtitleFileIndexes(files)).toEqual([3]))
})

describe('computePieceMap', () => {
  it('buckets a piece range into exactly 100 fractions in [0,1]', () => {
    const have = new Set([0, 1, 2, 3, 4, 45, 46, 47, 48, 49, 95, 96, 97, 98, 99])
    const map = computePieceMap((i) => have.has(i), 0, 99)
    expect(map).toHaveLength(100)
    for (const v of map) {
      expect(v).toBeGreaterThanOrEqual(0)
      expect(v).toBeLessThanOrEqual(1)
    }
    expect(map[0]).toBe(1)
    expect(map[45]).toBe(1)
    expect(map[50]).toBe(0)
    expect(map[99]).toBe(1)
  })

  it('handles piece ranges smaller than the bucket count without NaN', () => {
    const map = computePieceMap((i) => i === 1, 0, 2)
    expect(map).toHaveLength(100)
    expect(map.every((v) => Number.isFinite(v))).toBe(true)
    expect(map.some((v) => v > 0)).toBe(true)
  })
})

async function collect(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const c of stream) chunks.push(Buffer.from(c as Buffer))
  return Buffer.concat(chunks)
}

describe('TorrentEngine with a local seeder', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-torrent-'))
  const srcDir = path.join(root, 'src', 'Movie.2020.1080p')
  const movie = crypto.randomBytes(3 * 1024 * 1024 + 123)
  let seeder: WebTorrent
  let seeded: WTTorrent
  let engine: TorrentEngine

  beforeAll(async () => {
    fs.mkdirSync(srcDir, { recursive: true })
    fs.writeFileSync(path.join(srcDir, 'movie.mkv'), movie)
    fs.writeFileSync(path.join(srcDir, 'movie.hun.srt'), '1\n00:00:01,000 --> 00:00:02,000\nSzia\n')
    seeder = new WebTorrent({ dht: false, lsd: false, natUpnp: false, natPmp: false, webSeeds: false })
    seeded = await new Promise<WTTorrent>((resolve) => seeder.seed(srcDir, { private: true, announce: [] }, resolve))
    engine = new TorrentEngine({ dir: path.join(root, 'data'), headTailBytes: 256 * 1024 })
  })

  afterAll(async () => {
    await engine.destroy()
    await new Promise<void>((r) => seeder.destroy(() => r()))
  })

  const seederAddr = async (): Promise<string> => {
    for (let i = 0; i < 50; i++) {
      const a = seeder.address()
      if (a?.port) return `127.0.0.1:${a.port}`
      await new Promise((r) => setTimeout(r, 50))
    }
    throw new Error('seeder not listening')
  }

  it('opens, picks the video, streams arbitrary ranges and reads subtitle files', async () => {
    const t = await engine.open(seeded.torrentFile, 'tid-1')
    expect(t.infoHash).toBe(seeded.infoHash)
    expect(t.files[t.videoIndex].name).toBe('movie.mkv')
    expect(t.video.length).toBe(movie.length)
    expect(t.dir).toBe(path.join(root, 'data', 'tid-1'))
    expect(t.subtitles.map((s) => s.name)).toEqual(['movie.hun.srt'])
    t.addPeer(await seederAddr())

    const mid = await collect(t.video.createReadStream({ start: 2_000_000, end: 2_100_000 }))
    expect(mid.equals(movie.subarray(2_000_000, 2_100_001))).toBe(true)

    const srt = await t.readFile(t.subtitles[0].index)
    expect(srt.toString()).toContain('Szia')
    const stats = t.stats()
    expect(stats.peers).toBeGreaterThanOrEqual(1)
    expect(stats.pieceMap).toHaveLength(100)
    for (const v of stats.pieceMap) {
      expect(v).toBeGreaterThanOrEqual(0)
      expect(v).toBeLessThanOrEqual(1)
    }
    expect(stats.pieceMap.some((v) => v > 0)).toBe(true)
    expect(typeof stats.uploaded).toBe('number')
  }, 30_000)

  it('open() is idempotent for the same key and close() keeps data on disk', async () => {
    const a = await engine.open(seeded.torrentFile, 'tid-1')
    const b = await engine.open(seeded.torrentFile, 'tid-1')
    expect(b).toBe(a)
    await engine.close('tid-1')
    expect(fs.existsSync(path.join(root, 'data', 'tid-1'))).toBe(true)
  }, 30_000)

  it('received (wire bytes) resets on reopen while downloaded (disk-verified) reflects what is already on disk', async () => {
    const t1 = await engine.open(seeded.torrentFile, 'tid-full')
    t1.addPeer(await seederAddr())
    const full = await collect(t1.video.createReadStream({ start: 0, end: movie.length - 1 }))
    expect(full.equals(movie)).toBe(true)
    expect(t1.stats().downloaded).toBeGreaterThanOrEqual(movie.length)
    await engine.close('tid-full')

    // Reopen the same key: the data is already on disk, so WebTorrent verifies it from the
    // store (no peer needed) and `downloaded` reflects it immediately — but `received` (actual
    // bytes that came over the wire *this session*) must stay at/near zero.
    const t2 = await engine.open(seeded.torrentFile, 'tid-full')
    const stats = t2.stats()
    expect(stats.downloaded).toBeGreaterThanOrEqual(movie.length * 0.9)
    expect(stats.received).toBeLessThan(movie.length * 0.1)
  }, 30_000)
})

describe('TorrentEngine rejects a torrent with no playable video', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-torrent-novideo-'))
  const srcDir = path.join(root, 'src', 'NoVideo.Release')
  let seeder: WebTorrent
  let seeded: WTTorrent
  let client: WebTorrent
  let engine: TorrentEngine

  beforeAll(async () => {
    fs.mkdirSync(srcDir, { recursive: true })
    fs.writeFileSync(path.join(srcDir, 'release.nfo'), 'no video here\n')
    seeder = new WebTorrent({ dht: false, lsd: false, natUpnp: false, natPmp: false, webSeeds: false })
    seeded = await new Promise<WTTorrent>((resolve) => seeder.seed(srcDir, { private: true, announce: [] }, resolve))
    client = new WebTorrent({ dht: false, lsd: false, natUpnp: false, natPmp: false, webSeeds: false })
    engine = new TorrentEngine({ dir: path.join(root, 'data'), client })
  })

  afterAll(async () => {
    await engine.destroy()
    await new Promise<void>((r) => seeder.destroy(() => r()))
  })

  it('rejects open(), releases the torrent from the client, and rejects again on retry', async () => {
    await expect(engine.open(seeded.torrentFile, 'novideo')).rejects.toThrow(/No playable video file/)
    expect(client.torrents.some((t) => t.infoHash === seeded.infoHash)).toBe(false)

    await expect(engine.open(seeded.torrentFile, 'novideo')).rejects.toThrow(/No playable video file/)
    expect(client.torrents.some((t) => t.infoHash === seeded.infoHash)).toBe(false)
  }, 30_000)
})

describe('TorrentEngine storage modes with a local seeder', () => {
  const PIECE = 256 * 1024
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-torrent-modes-'))
  const srcDir = path.join(root, 'src', 'Modes.2020.1080p')
  const movie = crypto.randomBytes(32 * PIECE - 1000) // 32 pieces, short last one
  const spillDir = path.join(root, 'spill')
  let seeder: WebTorrent
  let seeded: WTTorrent
  let client: WebTorrent
  let engine: TorrentEngine

  beforeAll(async () => {
    fs.mkdirSync(srcDir, { recursive: true })
    fs.writeFileSync(path.join(srcDir, 'movie.mkv'), movie)
    seeder = new WebTorrent({ dht: false, lsd: false, natUpnp: false, natPmp: false, webSeeds: false })
    seeded = await new Promise<WTTorrent>((resolve) =>
      seeder.seed(srcDir, { private: true, announce: [], pieceLength: PIECE } as Parameters<WebTorrent['seed']>[1], resolve),
    )
    client = new WebTorrent({ dht: false, lsd: false, natUpnp: false, natPmp: false, webSeeds: false })
    engine = new TorrentEngine({ dir: path.join(root, 'data'), spillDir, client, headTailBytes: PIECE })
  })

  afterAll(async () => {
    await engine.destroy()
    await new Promise<void>((r) => seeder.destroy(() => r()))
  })

  const addrOf = async (c: WebTorrent): Promise<string> => {
    for (let i = 0; i < 50; i++) {
      const a = c.address()
      if (a?.port) return `127.0.0.1:${a.port}`
      await new Promise((r) => setTimeout(r, 50))
    }
    throw new Error('client not listening')
  }

  it('rolling: memory stays under the limit (spilling beyond it), pieces outside the window are evicted and re-fetched on seek back', async () => {
    const limit = 3 * PIECE
    const t = await engine.open(seeded.torrentFile, 'roll', { mode: 'rolling', memoryLimitBytes: limit, readAheadSec: 4, keepBehindSec: 2 })
    expect(t.mode).toBe('rolling')
    t.addPeer(await addrOf(seeder))
    let maxMem = 0
    let maxSpill = 0
    const sampler = setInterval(() => {
      const s = t.stats().storage
      maxMem = Math.max(maxMem, s.memoryBytes)
      maxSpill = Math.max(maxSpill, s.spilledBytes)
    }, 2)
    try {
      const duration = 80 // ≈ 100 KB/s → read-ahead 4 s ≈ 2 pieces, keep-behind 2 s ≈ 1 piece
      t.setWindow(0, duration)
      const head = await collect(t.video.createReadStream({ start: 0, end: 12 * PIECE - 1 }))
      expect(head.equals(movie.subarray(0, 12 * PIECE))).toBe(true)

      // Jump to ~75 %: everything read before (bar the pinned head piece) falls out of the window.
      t.setWindow(60, duration)
      const far = await collect(t.video.createReadStream({ start: 24 * PIECE, end: 26 * PIECE - 1 }))
      expect(far.equals(movie.subarray(24 * PIECE, 26 * PIECE))).toBe(true)
      await new Promise((r) => setTimeout(r, 50))
      const map = t.stats().pieceMap
      // buckets 10..30 ≈ pieces 3..9 — read earlier, now evicted
      expect(map.slice(10, 31).every((v) => v === 0)).toBe(true)
      const storage = t.stats().storage
      expect(storage.memoryBytes + storage.spilledBytes).toBeLessThanOrEqual(10 * PIECE)
      expect(storage.window).toMatchObject({ playheadSec: 60, durationSec: 80 })

      // Seek back: the evicted pieces are fetched again over the wire.
      const before = t.stats().received
      t.setWindow(16, duration)
      const back = await collect(t.video.createReadStream({ start: 5 * PIECE + 17, end: 7 * PIECE }))
      expect(back.equals(movie.subarray(5 * PIECE + 17, 7 * PIECE + 1))).toBe(true)
      expect(t.stats().received - before).toBeGreaterThanOrEqual(2 * PIECE)
    } finally {
      clearInterval(sampler)
    }
    expect(maxMem).toBeLessThanOrEqual(limit)
    expect(maxSpill).toBeGreaterThan(0)

    await engine.close('roll')
    expect(fs.existsSync(path.join(spillDir, 'roll'))).toBe(false)
    expect(fs.existsSync(path.join(root, 'data', 'roll'))).toBe(false)
  }, 30_000)

  it('rolling: per-viewer windows (setWindow owner / clearWindow / windowInfo) and a live memory limit', async () => {
    const t = await engine.open(seeded.torrentFile, 'roll2', { mode: 'rolling', memoryLimitBytes: 4 * PIECE, readAheadSec: 4, keepBehindSec: 2 })
    try {
      t.setWindow(10, 80, 's1')
      t.setWindow(60, 80, 's2')
      expect(t.windowInfo('s1')).toMatchObject({ playheadSec: 10 })
      expect(t.windowInfo('s2')).toMatchObject({ playheadSec: 60 })
      expect(t.stats().storage.window).toMatchObject({ playheadSec: 60 })
      t.clearWindow('s2')
      expect(t.windowInfo('s2')).toBeNull()
      expect(t.stats().storage.memoryLimitBytes).toBe(4 * PIECE)
      t.setMemoryLimit(2 * PIECE)
      expect(t.stats().storage.memoryLimitBytes).toBe(2 * PIECE)
    } finally {
      await engine.close('roll2')
    }
  })

  it('full: the whole file downloads without any reads and is then seeded to another peer', async () => {
    const t = await engine.open(seeded.torrentFile, 'full', { mode: 'full' })
    expect(t.mode).toBe('full')
    t.addPeer(await addrOf(seeder))
    for (let i = 0; i < 400 && t.stats().progress < 1; i++) await new Promise((r) => setTimeout(r, 50))
    expect(t.stats().progress).toBe(1)
    expect(t.stats().storage).toMatchObject({ mode: 'full', memoryBytes: 0, window: null })
    expect(fs.readFileSync(path.join(root, 'data', 'full', 'Modes.2020.1080p', 'movie.mkv')).equals(movie)).toBe(true)

    // A fresh leecher that only knows our engine gets the whole file from it.
    const leecher = new WebTorrent({ dht: false, lsd: false, natUpnp: false, natPmp: false, webSeeds: false })
    try {
      const lt = await new Promise<WTTorrent>((resolve) => leecher.add(seeded.torrentFile, { path: path.join(root, 'leech') }, resolve))
      lt.addPeer(await addrOf(client))
      const got = await collect(lt.files[0].createReadStream())
      expect(got.equals(movie)).toBe(true)
      expect(t.stats().uploaded).toBeGreaterThanOrEqual(movie.length)
    } finally {
      await new Promise<void>((r) => leecher.destroy(() => r()))
    }
  }, 30_000)

  it('setUploadLimit applies a global upload throttle (0 = unlimited)', () => {
    const calls: number[] = []
    const fakeClient = { throttleUpload: (r: number) => void calls.push(r) } as unknown as WebTorrent
    const e = new TorrentEngine({ dir: root, client: fakeClient })
    e.setUploadLimit(125_000)
    e.setUploadLimit(0)
    expect(calls).toEqual([125_000, -1])
  })
})
