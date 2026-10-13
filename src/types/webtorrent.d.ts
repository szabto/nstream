declare module 'webtorrent' {
  import type { EventEmitter } from 'node:events'
  import type { Readable } from 'node:stream'

  export interface WTFile {
    name: string
    path: string
    length: number
    offset: number
    downloaded: number
    progress: number
    select(priority?: number): void
    deselect(): void
    createReadStream(opts?: { start?: number; end?: number }): Readable
    arrayBuffer(opts?: { start?: number; end?: number }): Promise<ArrayBuffer>
  }

  export interface WTTorrent extends EventEmitter {
    infoHash: string
    name: string
    files: WTFile[]
    pieceLength: number
    numPeers: number
    downloadSpeed: number
    uploadSpeed: number
    progress: number
    downloaded: number
    uploaded: number
    /** Bytes actually received over the wire this session (unlike `downloaded`, not inflated by disk-verified pre-existing data on reopen). */
    received: number
    /** Set once the torrent is being torn down (its tracker announce options are gone by then). */
    destroyed: boolean
    bitfield: { get(i: number): boolean }
    /** Internal: per-piece download state; null once a piece is verified (and again non-null after _markUnverified). */
    pieces: unknown[]
    torrentFile: Buffer
    ready: boolean
    select(from: number, to: number, priority?: number): void
    deselect(from: number, to: number): void
    /** Internal: removes a selection; `isStreamSelection` targets a file stream's own selection. */
    _deselect(from: number, to: number, isStreamSelection?: boolean): void
    /** Internal: clears a piece's bitfield bit and resets its download state so it is re-fetched. */
    _markUnverified(index: number): void
    addPeer(addr: string): boolean
  }

  export interface WTOptions {
    dht?: boolean
    lsd?: boolean
    utPex?: boolean
    natUpnp?: boolean
    natPmp?: boolean
    webSeeds?: boolean
    utp?: boolean
    tracker?: boolean | object
  }

  export interface AddOptions {
    path?: string
    deselect?: boolean
    private?: boolean
    announce?: string[]
    name?: string
    /** Chunk store class, constructed as `new store(pieceLength, { ...storeOpts, torrent, path, ... })`. */
    store?: unknown
    storeOpts?: Record<string, unknown>
    /** LRU piece cache in front of the store (default 20); 0 disables it. */
    storeCacheSlots?: number
  }

  export default class WebTorrent extends EventEmitter {
    constructor(opts?: WTOptions)
    torrents: WTTorrent[]
    add(id: Buffer | string, opts?: AddOptions, cb?: (t: WTTorrent) => void): WTTorrent
    seed(input: string | string[] | Buffer, opts?: AddOptions, cb?: (t: WTTorrent) => void): WTTorrent
    remove(id: string | WTTorrent, opts?: { destroyStore?: boolean }, cb?: (err?: Error) => void): void
    address(): { address: string; port: number } | null
    /** Bytes/s; -1 disables throttling. */
    throttleUpload(rate: number): boolean | void
    destroy(cb?: (err?: Error) => void): void
  }
}

declare module 'webtorrent/lib/selections.js' {
  export interface SelectionItem {
    from: number
    to: number
    offset: number
    priority?: number
    isStreamSelection?: boolean
    remove?: () => void
  }
  export class Selections {
    insert(item: SelectionItem): void
    remove(item: { from: number; to: number; isStreamSelection?: boolean }): void
    sort(fn?: (a: SelectionItem, b: SelectionItem) => number): void
    get length(): number
    get(i: number): SelectionItem
    [Symbol.iterator](): Iterator<SelectionItem>
  }
}
