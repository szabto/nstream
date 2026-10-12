import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import WebTorrent from 'webtorrent'
import type { WTTorrent } from 'webtorrent'
import { TorrentEngine, pickVideoFile, subtitleFileIndexes } from '../../src/torrent/engine.ts'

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
    expect(t.stats().peers).toBeGreaterThanOrEqual(1)
  }, 30_000)

  it('open() is idempotent for the same key and close() keeps data on disk', async () => {
    const a = await engine.open(seeded.torrentFile, 'tid-1')
    const b = await engine.open(seeded.torrentFile, 'tid-1')
    expect(b).toBe(a)
    await engine.close('tid-1')
    expect(fs.existsSync(path.join(root, 'data', 'tid-1'))).toBe(true)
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
