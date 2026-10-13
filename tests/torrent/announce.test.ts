import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import WebTorrent from 'webtorrent'
import type { WTTorrent } from 'webtorrent'
import { TorrentEngine } from '../../src/torrent/engine.ts'

// A private tracker credits a session from what the client *announces*: nCore showed no activity
// because the final `stopped` announce went out with uploaded=0/downloaded=0 (WebTorrent drops its
// stats once a torrent is destroyed) and `downloaded` meant "pieces held", which rolling mode evicts.

interface Announce { event: string; uploaded: number; downloaded: number; left: number }

describe('tracker announces carry the real transfer totals', () => {
  const PIECE = 256 * 1024
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-announce-'))
  const srcDir = path.join(root, 'src', 'Announce.2020.1080p')
  const movie = crypto.randomBytes(32 * PIECE - 1000)
  const announces: Announce[] = []
  let tracker: http.Server
  let announceUrl = ''
  let seeder: WebTorrent
  let seeded: WTTorrent
  let engine: TorrentEngine

  beforeAll(async () => {
    tracker = http.createServer((req, res) => {
      const q = new URL(req.url ?? '/', 'http://x').searchParams
      announces.push({ event: q.get('event') ?? 'update', uploaded: Number(q.get('uploaded')), downloaded: Number(q.get('downloaded')), left: Number(q.get('left')) })
      res.end('d8:completei1e10:incompletei0e8:intervali1800e5:peers0:e')
    })
    await new Promise<void>((r) => tracker.listen(0, '127.0.0.1', () => r()))
    announceUrl = `http://127.0.0.1:${(tracker.address() as { port: number }).port}/announce`
    fs.mkdirSync(srcDir, { recursive: true })
    fs.writeFileSync(path.join(srcDir, 'movie.mkv'), movie)
    seeder = new WebTorrent({ dht: false, lsd: false, natUpnp: false, natPmp: false, webSeeds: false })
    seeded = await new Promise<WTTorrent>((resolve) =>
      seeder.seed(srcDir, { private: true, announce: [announceUrl], pieceLength: PIECE } as Parameters<WebTorrent['seed']>[1], resolve),
    )
    const client = new WebTorrent({ dht: false, lsd: false, natUpnp: false, natPmp: false, webSeeds: false })
    engine = new TorrentEngine({ dir: path.join(root, 'data'), spillDir: path.join(root, 'spill'), client, headTailBytes: PIECE })
  })

  afterAll(async () => {
    await engine.destroy()
    await new Promise<void>((r) => seeder.destroy(() => r()))
    await new Promise<void>((r) => tracker.close(() => r()))
  })

  const seederAddr = async (): Promise<string> => {
    for (let i = 0; i < 50; i++) {
      const a = seeder.address()
      if (a?.port) return `127.0.0.1:${a.port}`
      await new Promise((r) => setTimeout(r, 50))
    }
    throw new Error('seeder not listening')
  }

  it('closing a torrent sends exactly one `stopped` with the bytes actually transferred', async () => {
    const t = await engine.open(seeded.torrentFile, 'k', { mode: 'full' })
    t.addPeer(await seederAddr())
    for (let i = 0; i < 400 && t.stats().progress < 1; i++) await new Promise((r) => setTimeout(r, 50))
    expect(t.stats().progress).toBe(1)
    const received = t.stats().received
    const stoppedBefore = announces.filter((a) => a.event === 'stopped').length
    await engine.close('k')
    for (let i = 0; i < 40 && announces.filter((a) => a.event === 'stopped').length === stoppedBefore; i++) await new Promise((r) => setTimeout(r, 50))
    await new Promise((r) => setTimeout(r, 300)) // a second (zeroed) `stopped` would arrive by now
    const stopped = announces.filter((a) => a.event === 'stopped').slice(stoppedBefore)
    expect(stopped).toHaveLength(1)
    expect(stopped[0].downloaded).toBe(received)
    expect(stopped[0].downloaded).toBeGreaterThanOrEqual(movie.length)
    expect(stopped[0].left).toBe(0)
  }, 30_000)
})
