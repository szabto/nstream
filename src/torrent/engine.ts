import path from 'node:path'
import type { Readable } from 'node:stream'
import WebTorrent from 'webtorrent'
import type { WTTorrent } from 'webtorrent'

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
  subtitles: { index: number; name: string }[]
  readFile(index: number): Promise<Buffer>
  stats(): TorrentStats
  addPeer(addr: string): void
}

export interface EngineOptions {
  dir: string
  client?: WebTorrent
  headTailBytes?: number
}

const VIDEO_EXT = /\.(mkv|mp4|m4v|avi|m2ts|ts|mov|wmv|webm|mpg)$/i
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

export class TorrentEngine {
  private readonly client: WebTorrent
  private readonly dir: string
  private readonly headTailBytes: number
  private readonly open_ = new Map<string, Promise<OpenedTorrent>>()
  private readonly torrents = new Map<string, WTTorrent>()

  constructor(opts: EngineOptions) {
    this.dir = opts.dir
    this.headTailBytes = opts.headTailBytes ?? 10 * 1024 * 1024
    this.client = opts.client ?? new WebTorrent({ dht: false, lsd: false, natUpnp: false, natPmp: false, webSeeds: false })
  }

  open(torrentFile: Buffer, key: string, fileIndex?: number): Promise<OpenedTorrent> {
    const existing = this.open_.get(key)
    if (existing) return existing
    const p = this.add(torrentFile, key, fileIndex)
    this.open_.set(key, p)
    p.catch(() => this.open_.delete(key))
    return p
  }

  async close(key: string): Promise<void> {
    const t = this.torrents.get(key)
    this.open_.delete(key)
    this.torrents.delete(key)
    if (!t) return
    await new Promise<void>((resolve) => this.client.remove(t, { destroyStore: false }, () => resolve()))
  }

  async destroy(): Promise<void> {
    await new Promise<void>((resolve) => this.client.destroy(() => resolve()))
  }

  private add(torrentFile: Buffer, key: string, fileIndex?: number): Promise<OpenedTorrent> {
    const dir = path.join(this.dir, key)
    return new Promise((resolve, reject) => {
      const torrent = this.client.add(torrentFile, { path: dir, deselect: true }, (t) => {
        try {
          resolve(this.prepare(t, key, dir, fileIndex))
        } catch (err) {
          this.torrents.delete(key)
          this.client.remove(t, { destroyStore: false }, () => reject(err))
        }
      })
      torrent.once('error', reject)
    })
  }

  private prepare(t: WTTorrent, key: string, dir: string, fileIndex?: number): OpenedTorrent {
    const files = t.files.map((f) => ({ name: f.name, path: f.path, length: f.length }))
    const videoIndex = fileIndex ?? pickVideoFile(files)
    if (videoIndex < 0 || videoIndex >= files.length) throw new Error('No playable video file in torrent')
    this.torrents.set(key, t)
    const video = t.files[videoIndex]

    video.select(0)
    const subs = subtitleFileIndexes(files)
    for (const i of subs) t.files[i].select(1)

    // Prefetch container headers and trailing index (MKV cues / MP4 moov) at high priority.
    const pl = t.pieceLength
    const first = Math.floor(video.offset / pl)
    const last = Math.floor((video.offset + video.length - 1) / pl)
    const n = Math.max(1, Math.ceil(this.headTailBytes / pl))
    t.select(first, Math.min(last, first + n - 1), 1)
    t.select(Math.max(first, last - n + 1), last, 1)

    return {
      key,
      infoHash: t.infoHash,
      dir,
      files,
      videoIndex,
      video: {
        name: video.name,
        length: video.length,
        createReadStream: (range) => video.createReadStream(range),
      },
      subtitles: subs.map((index) => ({ index, name: files[index].name })),
      readFile: async (index) => Buffer.from(await t.files[index].arrayBuffer()),
      stats: () => ({
        peers: t.numPeers,
        downloadSpeed: t.downloadSpeed,
        uploadSpeed: t.uploadSpeed,
        progress: video.progress,
        downloaded: t.downloaded,
      }),
      addPeer: (addr) => {
        t.addPeer(addr)
      },
    }
  }
}
