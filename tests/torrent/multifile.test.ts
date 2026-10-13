import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Readable } from 'node:stream'
import WebTorrent from 'webtorrent'
import type { WTTorrent } from 'webtorrent'
import { TorrentEngine, isVideoFile } from '../../src/torrent/engine.ts'

const PIECE = 256 * 1024
const collect = async (s: Readable) => Buffer.concat(await s.toArray())
const opts = { dht: false, lsd: false, natUpnp: false, natPmp: false, webSeeds: false }

describe('one torrent, several files (season pack)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-multi-'))
  const src = path.join(root, 'src', 'Show.S01')
  // Odd sizes so files share boundary pieces; ep3 is the largest (the default video file).
  const eps = [crypto.randomBytes(6 * PIECE + 123), crypto.randomBytes(5 * PIECE + 7), crypto.randomBytes(8 * PIECE + 99)]
  let seeder: WebTorrent
  let seeded: WTTorrent
  let engine: TorrentEngine

  beforeAll(async () => {
    fs.mkdirSync(src, { recursive: true })
    eps.forEach((b, i) => fs.writeFileSync(path.join(src, `Show.S01E0${i + 1}.mkv`), b))
    seeder = new WebTorrent(opts)
    seeded = await new Promise<WTTorrent>((resolve) => seeder.seed(src, { private: true, announce: [], pieceLength: PIECE } as Parameters<WebTorrent['seed']>[1], resolve))
    engine = new TorrentEngine({ dir: path.join(root, 'data'), spillDir: path.join(root, 'spill'), client: new WebTorrent(opts), headTailBytes: PIECE })
  })
  afterAll(async () => {
    await engine.destroy()
    await new Promise<void>((r) => seeder.destroy(() => r()))
  })
  const seederAddr = async () => {
    for (let i = 0; i < 50; i++) {
      const a = seeder.address()
      if (a?.port) return `127.0.0.1:${a.port}`
      await new Promise((r) => setTimeout(r, 50))
    }
    throw new Error('seeder not listening')
  }
  const indexOf = (t: { files: { name: string }[] }, name: string) => t.files.findIndex((f) => f.name === name)

  it('isVideoFile', () => {
    expect(isVideoFile('a.mkv')).toBe(true)
    expect(isVideoFile('a.srt')).toBe(false)
  })

  it('rolling: two viewers read two different files of one torrent at the same time', async () => {
    const t = await engine.open(seeded.torrentFile, 'roll', { mode: 'rolling', readAheadSec: 4, keepBehindSec: 2 })
    t.addPeer(await seederAddr())
    const e1 = indexOf(t, 'Show.S01E01.mkv')
    const e2 = indexOf(t, 'Show.S01E02.mkv')
    expect(t.videoIndex).toBe(indexOf(t, 'Show.S01E03.mkv'))
    t.setWindow(0, 60, 'a', e1)
    t.setWindow(0, 50, 'b', e2)
    const [a, b] = await Promise.all([
      collect(t.file(e1).createReadStream({ start: 0, end: eps[0].length - 1 })),
      collect(t.file(e2).createReadStream({ start: 0, end: eps[1].length - 1 })),
    ])
    expect(a.equals(eps[0])).toBe(true)
    expect(b.equals(eps[1])).toBe(true)
    expect(t.file(e2).length).toBe(eps[1].length)
    expect(() => t.file(99)).toThrow(/No such file/)
    await engine.close('roll')
  }, 30_000)

  it('full mode: ensureFile adds just that file; files neither opened nor ensured stay untouched', async () => {
    const e1 = 0
    const t = await engine.open(seeded.torrentFile, 'full', { mode: 'full', fileIndex: e1 })
    t.addPeer(await seederAddr())
    const i1 = indexOf(t, 'Show.S01E01.mkv')
    const i2 = indexOf(t, 'Show.S01E02.mkv')
    const i3 = indexOf(t, 'Show.S01E03.mkv')
    t.ensureFile(i2)
    for (let k = 0; k < 400 && (t.fileStats(i1).progress < 1 || t.fileStats(i2).progress < 1); k++) await new Promise((r) => setTimeout(r, 50))
    expect(t.fileStats(i1).progress).toBe(1)
    expect(t.fileStats(i2).progress).toBe(1)
    // E03 only shares boundary pieces with its neighbours: far from complete.
    expect(t.fileStats(i3).progress).toBeLessThan(0.5)
    expect(t.fileStats(i2).pieceMap.length).toBeGreaterThan(0)
    await engine.close('full')
  }, 30_000)
})
