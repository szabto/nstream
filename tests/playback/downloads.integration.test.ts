import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import WebTorrent from 'webtorrent'
import type { WTTorrent } from 'webtorrent'
import { openDb } from '../../src/db/index.ts'
import { ProgressStore } from '../../src/library/progress.ts'
import { CacheIndex } from '../../src/playback/cacheIndex.ts'
import { DownloadStore } from '../../src/playback/downloads.ts'
import { PlaybackManager } from '../../src/playback/manager.ts'
import type { HlsLike } from '../../src/playback/manager.ts'
import { TorrentEngine } from '../../src/torrent/engine.ts'
import type { OpenOptions } from '../../src/torrent/engine.ts'
import type { Release } from '../../src/ncore/types.ts'
import { info } from '../helpers/manager.ts'

const NO_DISCOVERY = { dht: false, lsd: false, natUpnp: false, natPmp: false, webSeeds: false } as const
const PIECE = 256 * 1024

async function addrOf(c: WebTorrent): Promise<string> {
  for (let i = 0; i < 50; i++) {
    const a = c.address()
    if (a?.port) return `127.0.0.1:${a.port}`
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error('client not listening')
}

async function collect(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const c of stream) chunks.push(Buffer.from(c as Buffer))
  return Buffer.concat(chunks)
}

describe('background downloads with a local seeder (real WebTorrent)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-dl-int-'))
  const movies = ['One', 'Two', 'Three'].map((n) => ({ name: `${n}.2020.1080p`, data: crypto.randomBytes(24 * PIECE - 333) }))
  let seeder: WebTorrent
  const seeded = new Map<string, WTTorrent>()
  let engine: TorrentEngine
  let client: WebTorrent
  let mgr: PlaybackManager
  let cache: CacheIndex
  let open: ReturnType<typeof vi.fn>

  beforeAll(async () => {
    seeder = new WebTorrent(NO_DISCOVERY)
    for (const [i, m] of movies.entries()) {
      const dir = path.join(root, 'src', m.name)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'movie.mkv'), m.data)
      const t = await new Promise<WTTorrent>((resolve) =>
        seeder.seed(dir, { private: true, announce: [], pieceLength: PIECE } as Parameters<WebTorrent['seed']>[1], resolve),
      )
      seeded.set(String(i + 1), t)
    }
    client = new WebTorrent(NO_DISCOVERY)
    engine = new TorrentEngine({ dir: path.join(root, 'data'), spillDir: path.join(root, 'spill'), client, headTailBytes: PIECE })
    const seederAddr = await addrOf(seeder)
    // Private torrents with no tracker: introduce the local seeder to every torrent opened.
    open = vi.fn(async (buf: Buffer, key: string, opts?: OpenOptions) => {
      const t = await engine.open(buf, key, opts)
      t.addPeer(seederAddr)
      return t
    })
    const db = openDb(':memory:')
    cache = new CacheIndex(db, Date.now, path.join(root, 'data'))
    mgr = new PlaybackManager({
      releases: {
        downloadUrl: (id) => `https://ncore.pro/torrents.php?action=download&id=${id}&key=0`,
        find: (id) => ({ tmdbId: Number(id), release: { torrentId: id, name: movies[Number(id) - 1].name, sizeBytes: movies[Number(id) - 1].data.length } as Release }),
      },
      ncore: { downloadTorrent: async (url: string) => seeded.get(new URL(url).searchParams.get('id')!)!.torrentFile },
      engine: { open: open as unknown as TorrentEngine['open'], close: (key) => engine.close(key) },
      progress: new ProgressStore(db),
      cache,
      downloadStore: new DownloadStore(db),
      hlsDir: path.join(root, 'hls'),
      internalBaseUrl: 'http://127.0.0.1:1',
      getSettings: () => ({ lang: 'hu', cacheLimitGb: 1, maxActiveDownloads: 3 }),
      probe: async () => info,
      readKeyframes: async () => null,
      createSession: () =>
        ({
          playlist: () => '#EXTM3U',
          segmentAt: (t: number) => Math.floor(t / 6),
          prewarm: () => {},
          getSegment: async () => '/x.ts',
          subtitleVtt: () => 'WEBVTT',
          status: () => ({ encoding: false, paused: false, startSegment: 0, highestDone: -1, segmentsDone: 0, lastError: null }),
          stop: async () => {},
        }) as unknown as HlsLike,
    })
  })

  afterAll(async () => {
    await mgr.shutdown()
    await engine.destroy()
    await new Promise<void>((r) => seeder.destroy(() => r()))
  })

  const waitFor = async (cond: () => Promise<boolean> | boolean, what: string) => {
    for (let i = 0; i < 300; i++) {
      if (await cond()) return
      await new Promise((r) => setTimeout(r, 50))
    }
    throw new Error(`timed out waiting for ${what}`)
  }

  const stateOf = (id: string) => mgr.downloads.list().find((d) => d.torrentId === id)?.state
  const completes = (id: string) =>
    waitFor(async () => {
      await mgr.downloads.tick()
      return stateOf(id) === 'complete'
    }, `download ${id} to complete`)

  it('a download completes with no viewer, then seeds it to another peer', async () => {
    mgr.downloads.add({ tmdbId: 1, torrentId: '1' })
    expect(stateOf('1')).toBe('active')
    await completes('1')
    expect(mgr.sessions()).toEqual([])
    expect(fs.readFileSync(path.join(root, 'data', '1', movies[0].name, 'movie.mkv')).equals(movies[0].data)).toBe(true)
    expect(cache.all().find((e) => e.torrentId === '1')).toMatchObject({ seeding: true })
    expect(mgr.seedingTorrents().map((s) => s.torrentId)).toEqual(['1'])

    // A fresh leecher that only knows our engine gets the whole file from it.
    const leecher = new WebTorrent(NO_DISCOVERY)
    try {
      const lt = await new Promise<WTTorrent>((resolve) => leecher.add(seeded.get('1')!.torrentFile, { path: path.join(root, 'leech') }, resolve))
      lt.addPeer(await addrOf(client))
      expect((await collect(lt.files[0].createReadStream())).equals(movies[0].data)).toBe(true)
    } finally {
      await new Promise<void>((r) => leecher.destroy(() => r()))
    }
  }, 30_000)

  it('a viewer starting the downloading release shares its one (full) torrent', async () => {
    mgr.downloads.add({ tmdbId: 2, torrentId: '2' })
    const s = await mgr.start({ tmdbId: 2, torrentId: '2', clientId: 'tv', storageMode: 'rolling' })
    expect(open.mock.calls.filter((c) => c[1] === '2')).toHaveLength(1)
    expect(mgr.liveTorrents()).toMatchObject([{ torrentId: '2', viewers: 1, storage: { mode: 'full' } }])
    const mid = 10 * PIECE + 7
    const got = await collect(mgr.file(s.sessionId).createReadStream({ start: mid, end: mid + PIECE }))
    expect(got.equals(movies[1].data.subarray(mid, mid + PIECE + 1))).toBe(true)
    await mgr.end(s.sessionId)
    await completes('2')
    expect(fs.readFileSync(path.join(root, 'data', '2', movies[1].name, 'movie.mkv')).equals(movies[1].data)).toBe(true)
  }, 30_000)

  it('a download of a release a viewer streams from memory finishes on disk once the viewer leaves', async () => {
    const s = await mgr.start({ tmdbId: 3, torrentId: '3', clientId: 'tv', storageMode: 'rolling' })
    expect(mgr.liveTorrents()).toMatchObject([{ torrentId: '3', storage: { mode: 'rolling' } }])
    mgr.downloads.add({ tmdbId: 3, torrentId: '3' })
    await mgr.downloads.whenIdle()
    expect(stateOf('3')).toBe('active')
    await mgr.end(s.sessionId)
    await completes('3')
    expect(fs.readFileSync(path.join(root, 'data', '3', movies[2].name, 'movie.mkv')).equals(movies[2].data)).toBe(true)
    expect(mgr.seedingTorrents().map((x) => x.torrentId).sort()).toEqual(['1', '2', '3'])
  }, 30_000)
})
