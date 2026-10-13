import type { OpenOptions, OpenedTorrent, StorageMode, TorrentEngine } from '../torrent/engine.ts'
import type { MediaInfo } from '../transcode/probe.ts'
import type { CacheIndex } from './cacheIndex.ts'
import { KeyedQueue } from './keyedQueue.ts'

/** The pool user that keeps a full-mode torrent open to seed it. */
export const SEED_USER = 'seed'

/** The pool user of a background download (spec §16.2). */
export function downloadUser(torrentId: string): string {
  return `download:${torrentId}`
}

/** Seeding / downloading: keeps a torrent open but never reads its file (unlike a playback session). */
export function isBackgroundUser(user: string): boolean {
  return user === SEED_USER || user.startsWith('download:')
}

/**
 * One open torrent, shared by every user of the release. The object stays the same while the
 * torrent is open (a reopen in another mode replaces `torrent` in place), so sessions keep a
 * reference to it rather than to the torrent.
 */
export interface PoolEntry {
  torrentId: string
  torrent: OpenedTorrent
  /** Probe + keyframe index per file index, shared by every session of that file while the torrent is open. */
  files: Map<number, FileCache>
}

/** Probe + keyframe index of one file of an open torrent (shared by its sessions). */
export interface FileCache {
  /** Probe result (null: not probed / failed). */
  info: Promise<MediaInfo> | null
  /** undefined = not read yet; null = no usable index. */
  keyframes: number[] | null | undefined
  /** In-flight keyframe read (shared by concurrent starts). */
  keyframesRead: Promise<number[] | null | undefined> | null
}

export function fileCache(entry: PoolEntry, index: number): FileCache {
  let c = entry.files.get(index)
  if (!c) {
    c = { info: null, keyframes: undefined, keyframesRead: null }
    entry.files.set(index, c)
  }
  return c
}

export interface TorrentPoolDeps {
  engine: Pick<TorrentEngine, 'open' | 'close'>
  cache: Pick<CacheIndex, 'all' | 'addTransfer'>
  /** Open options for a mode, without the memory budget (the pool splits that). */
  openOptions: (mode: StorageMode) => Omit<OpenOptions, 'memoryLimitBytes'>
  /** The memory limit: a total across every open rolling torrent. */
  memoryTotalBytes: () => number
}

/**
 * Reference-counted open torrents. Users are opaque strings: a playback session id (also while
 * its start is still in flight), SEED_USER, and downloadUser(id). A torrent with users must
 * not be deleted or evicted; whoever removes the last user closes it (see the manager).
 *
 * Opening, closing and mode switches of one torrent are serialized with `withLock()`; user
 * add/remove is synchronous so a start can claim its torrent before it queues.
 */
export class TorrentPool {
  private readonly deps: TorrentPoolDeps
  private readonly users = new Map<string, Set<string>>()
  private readonly entries = new Map<string, PoolEntry>()
  private readonly locks = new KeyedQueue()
  /** Per open torrent: the received/uploaded counters already added to the lifetime totals. */
  private readonly accounted = new Map<string, { received: number; uploaded: number }>()

  constructor(deps: TorrentPoolDeps) {
    this.deps = deps
  }

  withLock<T>(torrentId: string, fn: () => Promise<T>): Promise<T> {
    return this.locks.run(torrentId, fn)
  }

  addUser(torrentId: string, user: string): void {
    let set = this.users.get(torrentId)
    if (!set) this.users.set(torrentId, (set = new Set()))
    set.add(user)
  }

  /** Removes a user (closing is the caller's job, under the torrent's lock). */
  removeUser(torrentId: string, user: string): void {
    const set = this.users.get(torrentId)
    if (!set) return
    set.delete(user)
    if (set.size === 0) this.users.delete(torrentId)
  }

  usersOf(torrentId: string): ReadonlySet<string> {
    return this.users.get(torrentId) ?? new Set()
  }

  hasUser(torrentId: string, user: string): boolean {
    return this.users.get(torrentId)?.has(user) ?? false
  }

  /**
   * Some playback session reads it (or a start of one is in flight), other than `except`. Seeding
   * and downloads don't read: a torrent with only those can be reopened in another mode.
   */
  hasReaders(torrentId: string, except?: string): boolean {
    for (const u of this.usersOf(torrentId)) if (u !== except && !isBackgroundUser(u)) return true
    return false
  }

  /** Torrents with at least one user (open, or being opened): never deleted or evicted. */
  inUse(): Set<string> {
    return new Set(this.users.keys())
  }

  get(torrentId: string): PoolEntry | undefined {
    return this.entries.get(torrentId)
  }

  openEntries(): PoolEntry[] {
    return [...this.entries.values()]
  }

  /** Opens the torrent (or returns the open entry). Call under the torrent's lock. */
  async open(torrentId: string, torrentFile: Buffer, mode: StorageMode): Promise<PoolEntry> {
    const existing = this.entries.get(torrentId)
    if (existing) return existing
    const torrent = await this.openTorrent(torrentId, torrentFile, mode)
    const entry: PoolEntry = { torrentId, torrent, files: new Map() }
    this.entries.set(torrentId, entry)
    this.rebalance()
    return entry
  }

  /**
   * Reopens an open torrent in another mode from its own .torrent (the store can't be swapped
   * under WebTorrent). Keeps the probe/index cache — same file. Call under the torrent's lock,
   * and only while no session is reading it.
   */
  async reopen(torrentId: string, mode: StorageMode): Promise<PoolEntry> {
    const entry = this.entries.get(torrentId)
    if (!entry) throw new Error(`torrent ${torrentId} is not open`)
    this.flush(torrentId)
    await this.deps.engine.close(torrentId)
    this.accounted.delete(torrentId)
    this.entries.delete(torrentId)
    this.rebalance()
    entry.torrent = await this.openTorrent(torrentId, entry.torrent.torrentFile, mode)
    this.entries.set(torrentId, entry)
    this.rebalance()
    return entry
  }

  /** Flushes its transfer totals and closes it. Call under the torrent's lock. */
  async close(torrentId: string): Promise<void> {
    if (!this.entries.has(torrentId)) return
    this.flush(torrentId)
    this.entries.delete(torrentId)
    await this.deps.engine.close(torrentId)
    this.accounted.delete(torrentId)
    this.rebalance()
  }

  /**
   * Adds the bytes transferred since the last flush to the torrent's lifetime totals. Wire-level
   * `received` is used, not `downloaded` (disk-verified, inflated to the full size on a reopen with
   * nothing re-fetched). An open torrent outlives sessions, so only deltas are added. The cache
   * row must exist (addTransfer drops transfers of unknown torrents).
   */
  flush(torrentId: string): void {
    const entry = this.entries.get(torrentId)
    if (!entry) return
    const s = entry.torrent.stats()
    const base = this.accounted.get(torrentId) ?? { received: 0, uploaded: 0 }
    const dr = Math.max(0, s.received - base.received)
    const du = Math.max(0, s.uploaded - base.uploaded)
    if (dr > 0 || du > 0) this.deps.cache.addTransfer(torrentId, dr, du)
    this.accounted.set(torrentId, { received: s.received, uploaded: s.uploaded })
  }

  /** Lifetime totals including what has not been flushed yet. */
  lifetime(torrentId: string): { downloaded: number; uploaded: number } {
    const row = this.deps.cache.all().find((e) => e.torrentId === torrentId)
    const entry = this.entries.get(torrentId)
    const s = entry?.torrent.stats()
    const base = this.accounted.get(torrentId) ?? { received: 0, uploaded: 0 }
    return {
      downloaded: (row?.downloadedBytes ?? 0) + (s ? Math.max(0, s.received - base.received) : 0),
      uploaded: (row?.uploadedBytes ?? 0) + (s ? Math.max(0, s.uploaded - base.uploaded) : 0),
    }
  }

  private rollingCount(): number {
    let n = 0
    for (const e of this.entries.values()) if (e.torrent.mode === 'rolling') n++
    return n
  }

  private openTorrent(torrentId: string, torrentFile: Buffer, mode: StorageMode): Promise<OpenedTorrent> {
    // A new rolling torrent gets its share of the total right away; the others shrink after.
    const share = Math.floor(this.deps.memoryTotalBytes() / (this.rollingCount() + (mode === 'rolling' ? 1 : 0) || 1))
    return this.deps.engine.open(torrentFile, torrentId, { ...this.deps.openOptions(mode), memoryLimitBytes: share })
  }

  /** The memory limit is a total: each open rolling torrent gets an even share (spilling beyond it). */
  private rebalance(): void {
    const n = this.rollingCount()
    if (n === 0) return
    const share = Math.floor(this.deps.memoryTotalBytes() / n)
    for (const e of this.entries.values()) if (e.torrent.mode === 'rolling') e.torrent.setMemoryLimit(share)
  }
}
