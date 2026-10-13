import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import WebTorrent from 'webtorrent'
import type { WTTorrent } from 'webtorrent'
import { HybridStore } from './hybridStore.ts'
import { RollingController } from './rolling.ts'
import type { RollingTorrent, WindowInfo } from './rolling.ts'

export type StorageMode = 'rolling' | 'full'

export interface StorageStats {
  mode: StorageMode
  /** Rolling only (0 in full mode): chunk bytes held in RAM / spilled to the temp disk store. */
  memoryBytes: number
  memoryLimitBytes: number
  spilledBytes: number
  /** Rolling only: the most recently moved viewer's kept window, once a position is known. */
  window: WindowInfo | null
}

export interface TorrentFileEntry {
  name: string
  path: string
  length: number
}

export interface TorrentStats {
  peers: number
  downloadSpeed: number
  uploadSpeed: number
  progress: number
  downloaded: number
  uploaded: number
  /** Wire bytes received this session only — use for lifetime/transfer accounting, not `downloaded` (see below). */
  received: number
  /** Exactly 100 buckets; each is the fraction (0..1) of the video file's pieces present in that bucket. */
  pieceMap: number[]
  storage: StorageStats
}

export interface StreamableFile {
  name: string
  length: number
  createReadStream(range: { start: number; end: number }): Readable
}

export interface OpenedTorrent {
  key: string
  infoHash: string
  dir: string
  files: TorrentFileEntry[]
  videoIndex: number
  video: StreamableFile
  /** Any file of the torrent (season packs); `video` is file(videoIndex). Throws for a bad index. */
  file(index: number): StreamableFile
  /** Full mode: download this file too (plus its head/tail first). Rolling mode: no-op — windows drive it. */
  ensureFile(index: number): void
  /** Size, download progress and piece map of one file. */
  fileStats(index: number): { length: number; progress: number; pieceMap: number[] }
  subtitles: { index: number; name: string }[]
  mode: StorageMode
  /** Read-ahead (s) the rolling window was opened with (later settings changes don't apply to it). */
  readAheadSec: number
  /** The .torrent this was opened from (lets a caller reopen it in another mode). */
  torrentFile: Buffer
  readFile(index: number): Promise<Buffer>
  stats(): TorrentStats
  addPeer(addr: string): void
  /**
   * Moves `owner`'s playback window (rolling mode: fetch [pos, pos + read-ahead], keep from
   * pos − keep-behind, evict what no window or reader needs). Every viewer of a shared torrent
   * has its own window (owner = session id); the torrent keeps their union. A no-op in full
   * mode, where the whole file downloads. `fileIndex` (default: the video file) is the file the
   * owner plays.
   */
  setWindow(positionSec: number, durationSec: number, owner?: string, fileIndex?: number): void
  /** Drops `owner`'s window (its session ended). */
  clearWindow(owner: string): void
  /** `owner`'s window (rolling mode, once a position is known), else null. */
  windowInfo(owner: string): WindowInfo | null
  /** Rolling mode: the RAM budget of this torrent's chunk store (later pieces spill beyond it). No-op in full mode. */
  setMemoryLimit(bytes: number): void
}

export interface OpenOptions {
  mode?: StorageMode
  /** Rolling mode: RAM for the chunk store before it spills to disk. */
  memoryLimitBytes?: number
  readAheadSec?: number
  keepBehindSec?: number
  fileIndex?: number
}

export interface EngineOptions {
  dir: string
  /** Rolling mode spill files go to `<spillDir>/<key>`; default `<dir>/.spill`. */
  spillDir?: string
  client?: WebTorrent
  headTailBytes?: number
}

const DEFAULT_MEMORY_LIMIT = 2048 * 1024 * 1024
/** Container header / trailing index bytes prefetched (and, in rolling mode, never evicted). */
export const HEAD_TAIL_BYTES = 10 * 1024 * 1024

const VIDEO_EXT = /\.(mkv|mp4|m4v|avi|m2ts|ts|mov|wmv|webm|mpg)$/i

export function isVideoFile(name: string): boolean {
  return VIDEO_EXT.test(name)
}
const SUB_EXT = /\.(srt|ass|ssa|vtt)$/i

export function pickVideoFile(files: TorrentFileEntry[]): number {
  let best = -1
  files.forEach((f, i) => {
    if (!VIDEO_EXT.test(f.name) || /sample/i.test(f.path)) return
    if (best === -1 || f.length > files[best].length) best = i
  })
  return best
}

export function subtitleFileIndexes(files: TorrentFileEntry[]): number[] {
  return files.flatMap((f, i) => (SUB_EXT.test(f.name) ? [i] : []))
}

const PIECE_MAP_BUCKETS = 100

/** Buckets the inclusive piece range [first, last] into exactly `buckets` fractions (0..1) of pieces present. */
export function computePieceMap(has: (pieceIndex: number) => boolean, first: number, last: number, buckets: number = PIECE_MAP_BUCKETS): number[] {
  const total = last - first + 1
  const out = new Array<number>(buckets).fill(0)
  for (let b = 0; b < buckets; b++) {
    const bStart = first + Math.floor((b * total) / buckets)
    const bEnd = first + Math.floor(((b + 1) * total) / buckets) - 1
    if (bEnd < bStart) continue
    let have = 0
    for (let i = bStart; i <= bEnd; i++) if (has(i)) have++
    out[b] = have / (bEnd - bStart + 1)
  }
  return out
}

interface Opened {
  t: WTTorrent
  mode: StorageMode
  rolling: RollingController | null
}

type ByteRange = { start: number; end: number }

export class TorrentEngine {
  private readonly client: WebTorrent
  private readonly dir: string
  private readonly spillDir: string
  private readonly headTailBytes: number
  private readonly open_ = new Map<string, Promise<OpenedTorrent>>()
  private readonly torrents = new Map<string, Opened>()

  constructor(opts: EngineOptions) {
    this.dir = opts.dir
    this.spillDir = opts.spillDir ?? path.join(opts.dir, '.spill')
    this.headTailBytes = opts.headTailBytes ?? HEAD_TAIL_BYTES
    this.client = opts.client ?? new WebTorrent({ dht: false, lsd: false, natUpnp: false, natPmp: false, webSeeds: false })
  }

  /**
   * Opens (or returns the already open) torrent for `key`. An already open torrent is returned
   * as is, whatever `opts.mode` asks for — callers check `mode` and reopen if they must.
   */
  open(torrentFile: Buffer, key: string, opts: OpenOptions = {}): Promise<OpenedTorrent> {
    const existing = this.open_.get(key)
    if (existing) return existing
    const p = this.add(torrentFile, key, opts)
    this.open_.set(key, p)
    p.catch(() => this.open_.delete(key))
    return p
  }

  isOpen(key: string): boolean {
    return this.open_.has(key)
  }

  /** Closes a torrent. Full mode keeps its files on disk; rolling mode drops its memory + spill store. */
  async close(key: string): Promise<void> {
    const o = this.torrents.get(key)
    this.open_.delete(key)
    this.torrents.delete(key)
    if (!o) return
    o.rolling?.destroy()
    announceStopped(o.t)
    await new Promise<void>((resolve) => this.client.remove(o.t, { destroyStore: o.mode === 'rolling' }, () => resolve()))
  }

  /** Global upload rate limit in bytes/s; 0 (or less) = unlimited. */
  setUploadLimit(bytesPerSec: number): void {
    this.client.throttleUpload(bytesPerSec > 0 ? Math.round(bytesPerSec) : -1)
  }

  async destroy(): Promise<void> {
    for (const t of this.client.torrents) announceStopped(t)
    await new Promise<void>((resolve) => this.client.destroy(() => resolve()))
  }

  private add(torrentFile: Buffer, key: string, opts: OpenOptions): Promise<OpenedTorrent> {
    const mode = opts.mode ?? 'full'
    const dir = path.join(this.dir, key)
    let store: HybridStore | null = null
    const spill = path.join(this.spillDir, key)
    if (mode === 'rolling') fs.rmSync(spill, { recursive: true, force: true }) // stale from a crash
    // Trackers credit a session from the announced totals: report the bytes actually received,
    // not WebTorrent's default "verified pieces currently held" (rolling mode evicts those).
    let added: WTTorrent | null = null
    const getAnnounceOpts = () => (added ? { downloaded: added.received } : {})
    const addOpts =
      mode === 'rolling'
        ? {
            getAnnounceOpts,
            path: dir,
            deselect: true,
            store: HybridStore,
            // No LRU cache wrapper: it would hold evicted pieces (and memory) outside the store.
            storeCacheSlots: 0,
            storeOpts: {
              memoryLimitBytes: opts.memoryLimitBytes ?? DEFAULT_MEMORY_LIMIT,
              spillDir: spill,
              onCreate: (s: HybridStore) => (store = s),
            },
          }
        : { getAnnounceOpts, path: dir, deselect: true }
    return new Promise((resolve, reject) => {
      const torrent = this.client.add(torrentFile, addOpts as Parameters<WebTorrent['add']>[1], (t) => {
        try {
          resolve(this.prepare(t, key, dir, mode, store, opts))
        } catch (err) {
          this.torrents.get(key)?.rolling?.destroy()
          this.torrents.delete(key)
          this.client.remove(t, { destroyStore: mode === 'rolling' }, () => reject(err))
        }
      })
      added = torrent
      torrent.once('error', reject)
    })
  }

  private prepare(t: WTTorrent, key: string, dir: string, mode: StorageMode, store: HybridStore | null, opts: OpenOptions): OpenedTorrent {
    const files = t.files.map((f) => ({ name: f.name, path: f.path, length: f.length }))
    const videoIndex = opts.fileIndex ?? pickVideoFile(files)
    if (videoIndex < 0 || videoIndex >= files.length) throw new Error('No playable video file in torrent')
    const video = t.files[videoIndex]
    const subs = subtitleFileIndexes(files)
    for (const i of subs) t.files[i].select(1)

    const pl = t.pieceLength
    const first = Math.floor(video.offset / pl)
    const last = Math.floor((video.offset + video.length - 1) / pl)
    const n = Math.max(1, Math.ceil(this.headTailBytes / pl))
    const spans = t.files.map((f) => ({ offset: f.offset, length: f.length }))
    const pieceSpan = (f: { offset: number; length: number }): [number, number] => [Math.floor(f.offset / pl), Math.floor((f.offset + Math.max(0, f.length - 1)) / pl)]
    const fileAt = (index: number) => {
      const f = Number.isInteger(index) ? t.files[index] : undefined
      if (!f) throw new Error('No such file in torrent')
      return f
    }

    let rolling: RollingController | null = null
    if (mode === 'rolling') {
      if (!store) throw new Error('rolling store was not created')
      rolling = new RollingController(t as unknown as RollingTorrent, store, {
        fileOffset: video.offset,
        fileLength: video.length,
        files: spans,
        defaultFile: videoIndex,
        keepFiles: subs,
        readAheadSec: opts.readAheadSec ?? 60,
        keepBehindSec: opts.keepBehindSec ?? 60,
        headTailPieces: n,
      })
      rejectEvictedRequests(t)
    } else {
      video.select(0)
      // Prefetch container headers and trailing index (MKV cues / MP4 moov) at high priority.
      t.select(first, Math.min(last, first + n - 1), 1)
      t.select(Math.max(first, last - n + 1), last, 1)
    }
    this.torrents.set(key, { t, mode, rolling })
    const hybrid = store as HybridStore | null

    return {
      key,
      infoHash: t.infoHash,
      dir,
      files,
      videoIndex,
      mode,
      readAheadSec: opts.readAheadSec ?? 60,
      torrentFile: Buffer.from(t.torrentFile),
      video: {
        name: video.name,
        length: video.length,
        createReadStream: (range) => (rolling ? rollingStream(t, video, rolling, range, videoIndex) : video.createReadStream(range)),
      },
      file: (index) => {
        const f = fileAt(index)
        return { name: f.name, length: f.length, createReadStream: (range) => (rolling ? rollingStream(t, f, rolling, range, index) : f.createReadStream(range)) }
      },
      ensureFile: (index) => {
        if (rolling) return
        const f = fileAt(index)
        f.select(0)
        const [a, b] = pieceSpan(f)
        t.select(a, Math.min(b, a + n - 1), 1)
        t.select(Math.max(a, b - n + 1), b, 1)
      },
      fileStats: (index) => {
        const f = fileAt(index)
        const [a, b] = pieceSpan(f)
        return { length: f.length, progress: f.progress, pieceMap: computePieceMap((i) => t.bitfield.get(i), a, b) }
      },
      subtitles: subs.map((index) => ({ index, name: files[index].name })),
      readFile: async (index) => Buffer.from(await t.files[index].arrayBuffer()),
      stats: () => {
        const s = hybrid?.stats()
        return {
          peers: t.numPeers,
          downloadSpeed: t.downloadSpeed,
          uploadSpeed: t.uploadSpeed,
          progress: video.progress,
          downloaded: t.downloaded,
          uploaded: t.uploaded,
          received: t.received,
          pieceMap: computePieceMap((i) => t.bitfield.get(i), first, last),
          storage: {
            mode,
            memoryBytes: s?.memoryBytes ?? 0,
            memoryLimitBytes: s?.memoryLimitBytes ?? 0,
            spilledBytes: s?.spilledBytes ?? 0,
            window: rolling?.windowInfo() ?? null,
          },
        }
      },
      addPeer: (addr) => {
        t.addPeer(addr)
      },
      setWindow: (positionSec, durationSec, owner, fileIndex) => rolling?.setWindow(positionSec, durationSec, owner, fileIndex),
      clearWindow: (owner) => rolling?.clearWindow(owner),
      windowInfo: (owner) => rolling?.windowInfo(owner) ?? null,
      setMemoryLimit: (bytes) => hybrid?.setMemoryLimit(bytes),
    }
  }
}

/**
 * BitTorrent cannot revoke a HAVE, so peers may still request a piece the rolling window evicted.
 * WebTorrent silently ignores a request for a piece it no longer has (`this.pieces[index]` set
 * again by _markUnverified) — the peer just waits until it times out. Answer it instead: the
 * respond callback with an error drops it from the wire's queue and sends a REJECT (fast extension).
 * Uploading pieces still inside the window continues normally (good for the private tracker ratio).
 */
function rejectEvictedRequests(t: WTTorrent): void {
  t.on('wire', (wire: WTWire) => {
    wire.on('request', (index: number, _offset: number, _length: number, respond: (err: Error | null) => void) => {
      if (t.pieces[index]) respond(new Error('piece not available'))
    })
  })
}

interface WTWire {
  on(event: 'request', fn: (index: number, offset: number, length: number, respond: (err: Error | null) => void) => void): unknown
}

type FileIter = AsyncIterator<Uint8Array> & { _startPiece?: number; _endPiece?: number }

/**
 * A byte-range read in rolling mode. WebTorrent's own file stream selects its whole range (to EOF
 * for an open-ended HTTP range) for download, which would defeat the memory window; instead the
 * stream's selection is dropped at once and the read is registered as a reader whose
 * [cursor, cursor + read-ahead] the rolling controller selects and protects as it advances.
 * A read that ends short (a piece vanished under it) errors instead of silently truncating.
 */
function rollingStream(t: WTTorrent, video: WTTorrent['files'][number], rolling: RollingController, range: ByteRange, fileIndex: number): Readable {
  const end = Math.min(range.end, video.length - 1)
  const expected = Math.max(0, end - range.start + 1)
  const reader = rolling.openReader(range.start, end, fileIndex)
  const iterator = (video as unknown as { [Symbol.asyncIterator](o: ByteRange): FileIter })[Symbol.asyncIterator]({ start: range.start, end })
  if (typeof iterator._startPiece === 'number' && typeof iterator._endPiece === 'number') {
    t._deselect(iterator._startPiece, iterator._endPiece, true)
  }
  let closed = false
  const cleanup = () => {
    if (closed) return
    closed = true
    reader.close()
    void iterator.return?.()
  }
  async function* gen(): AsyncGenerator<Buffer> {
    let got = 0
    try {
      while (got < expected) {
        const { value, done } = await iterator.next()
        if (done) throw new Error(`torrent read ended early (${got}/${expected} bytes)`)
        got += value.byteLength
        reader.advance(value.byteLength)
        yield Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      }
    } finally {
      cleanup()
    }
  }
  const stream = Readable.from(gen(), { highWaterMark: 1 })
  stream.once('close', cleanup)
  return stream
}

/**
 * Sends the tracker `stopped` announce while the torrent still reports its totals. WebTorrent's own
 * one goes out after the torrent is marked destroyed, when its announce options are gone, so it
 * says uploaded=0/downloaded=0 and the tracker credits nothing for the session. Detaching the
 * tracker from discovery keeps that zeroed second `stopped` from following.
 */
export function announceStopped(t: WTTorrent): void {
  const discovery = (t as unknown as { discovery?: { tracker?: { stop: () => void; destroy: (cb?: () => void) => void } | null } }).discovery
  const tracker = discovery?.tracker
  if (!discovery || !tracker || t.destroyed) return
  tracker.stop()
  discovery.tracker = null
  tracker.destroy() // waits briefly for the stop request to go out
}
