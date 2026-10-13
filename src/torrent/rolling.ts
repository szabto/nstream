import { windowPieces } from './window.ts'

/** The slice of a WebTorrent torrent the rolling window drives. */
export interface RollingTorrent {
  pieceLength: number
  bitfield: { get(i: number): boolean }
  select(from: number, to: number, priority?: number): void
  deselect(from: number, to: number): void
  /** WebTorrent internal: new empty Piece + bitfield bit cleared (re-fetched when selected again). */
  _markUnverified(index: number): void
  on(event: 'verified', fn: (index: number) => void): unknown
  removeListener(event: 'verified', fn: (index: number) => void): unknown
}

export interface RollingStore {
  keys(): number[]
  evict(index: number): Promise<void>
}

export interface FileSpan {
  offset: number
  length: number
}

export interface RollingOptions {
  /** Byte offset / length of the (default) video file within the torrent. */
  fileOffset: number
  fileLength: number
  /** Every file of the torrent (season packs): any of them can be played. Default: just the default file. */
  files?: FileSpan[]
  /** Index into `files` of the default file (setWindow/openReader without a file use it). */
  defaultFile?: number
  /** Indexes into `files` whose pieces are never evicted (external subtitles: the caller selects them). */
  keepFiles?: number[]
  readAheadSec: number
  keepBehindSec: number
  /** Container header + trailing index pieces that are always kept. */
  headTailPieces: number
}

export interface WindowInfo {
  fromSec: number
  playheadSec: number
  toSec: number
  durationSec: number
}

export interface Reader {
  /** Bytes just handed to the consumer. */
  advance(bytes: number): void
  close(): void
}

/**
 * Reader read-ahead (pieces) until the duration — and so the bitrate — is known. Those early reads
 * are ffprobe / index lookups that stop after a few KB, so a long read-ahead would only waste
 * bandwidth on pieces evicted right after.
 */
const UNKNOWN_BITRATE_AHEAD_PIECES = 4

const DEFAULT_OWNER = 'default'

interface ReaderState {
  file: number
  cursor: number
  end: number
}

/**
 * Rolling-buffer policy for a torrent's video files (one movie, or any episode of a pack). What is *selected* (fetched) is the pinned head/tail,
 * every owner's (viewer's) playhead fetch window and every open reader's [cursor, cursor + read-ahead] (capped at the
 * reader's range end). What is *kept* additionally includes the keep-behind part of the playhead
 * window. Every stored, verified video piece outside the kept set is evicted from the store and
 * cleared from the bitfield, so it is re-fetched if it is needed again.
 *
 * WebTorrent merges overlapping non-stream selections and `deselect()` cuts ranges out of any
 * selection, so this keeps its own per-piece view: newly wanted runs are selected first, runs no
 * longer wanted are deselected (never toggling interest off in between), and every wanted run is
 * selected again last so no cut selection keeps a stale offset (see apply()). A selection WebTorrent garbage-collects once complete never matters: kept pieces
 * are never evicted, so they stay verified.
 */
export class RollingController {
  private readonly t: RollingTorrent
  private readonly store: RollingStore
  private readonly o: RollingOptions
  private readonly spans: FileSpan[]
  private readonly defaultFile: number
  private readonly first: number
  private readonly last: number
  private selected: Uint8Array
  private kept: Uint8Array
  /** Playhead per owner (a playback session) and the file it plays; the windows are united. Insertion order = recency. */
  private readonly positions = new Map<string, { file: number; sec: number }>()
  /** Duration (s) per file, as reported by its viewers. */
  private readonly durations = new Map<number, number>()
  private readonly readers = new Set<ReaderState>()
  private sweepQueued = false
  private destroyed = false
  private readonly onVerified = () => this.queueSweep()

  constructor(t: RollingTorrent, store: RollingStore, opts: RollingOptions) {
    this.t = t
    this.store = store
    this.o = opts
    this.spans = opts.files ?? [{ offset: opts.fileOffset, length: opts.fileLength }]
    this.defaultFile = opts.files ? (opts.defaultFile ?? 0) : 0
    const pieces = this.spans.filter((s) => s.length > 0).map((s) => this.pieceSpan(s))
    this.first = Math.min(...pieces.map((p) => p[0]))
    this.last = Math.max(...pieces.map((p) => p[1]))
    this.selected = new Uint8Array(this.last - this.first + 1)
    this.kept = new Uint8Array(this.last - this.first + 1)
    t.on('verified', this.onVerified)
    this.apply()
  }

  /** Moves `owner`'s playhead window on `file` (each viewer of a shared torrent has its own). */
  setWindow(positionSec: number, durationSec: number, owner: string = DEFAULT_OWNER, file: number = this.defaultFile): void {
    if (this.destroyed || !this.spans[file]) return
    this.positions.delete(owner) // re-insert: the most recently moved window is last
    this.positions.set(owner, { file, sec: positionSec })
    if (durationSec > 0) this.durations.set(file, durationSec)
    this.apply()
  }

  /** Drops `owner`'s window (its session ended); pieces only it kept become evictable. */
  clearWindow(owner: string): void {
    if (this.destroyed || !this.positions.delete(owner)) return
    this.apply()
  }

  /** Registers a byte-range read [start, end] of `file`; its read-ahead follows `advance()`. */
  openReader(start: number, end: number, file: number = this.defaultFile): Reader {
    const r: ReaderState = { file, cursor: start, end }
    this.readers.add(r)
    this.apply()
    return {
      advance: (bytes) => {
        const before = this.pieceOf(r.file, r.cursor)
        r.cursor += bytes
        if (this.pieceOf(r.file, r.cursor) !== before) this.apply()
      },
      close: () => {
        if (this.readers.delete(r)) this.apply()
      },
    }
  }

  /** `owner`'s window in seconds (on its file); without an owner, the most recently moved one. */
  windowInfo(owner?: string): WindowInfo | null {
    const pos = owner === undefined ? [...this.positions.values()].at(-1) : this.positions.get(owner)
    const duration = pos ? (this.durations.get(pos.file) ?? 0) : 0
    if (!pos || !(duration > 0)) return null
    const p = Math.min(duration, Math.max(0, pos.sec))
    return {
      fromSec: Math.max(0, p - this.o.keepBehindSec),
      playheadSec: p,
      toSec: Math.min(duration, p + this.o.readAheadSec),
      durationSec: duration,
    }
  }

  destroy(): void {
    this.destroyed = true
    this.readers.clear()
    this.t.removeListener('verified', this.onVerified)
  }

  private pieceSpan(s: FileSpan): [number, number] {
    return [Math.floor(s.offset / this.t.pieceLength), Math.floor((s.offset + Math.max(0, s.length - 1)) / this.t.pieceLength)]
  }

  private pieceOf(file: number, fileByte: number): number {
    return Math.floor((this.spans[file].offset + fileByte) / this.t.pieceLength)
  }

  private readerAheadPieces(file: number): number {
    const duration = this.durations.get(file) ?? 0
    if (!(duration > 0)) return UNKNOWN_BITRATE_AHEAD_PIECES
    const bps = this.spans[file].length / duration
    return Math.max(2, Math.ceil((this.o.readAheadSec * bps) / this.t.pieceLength))
  }

  private apply(): void {
    if (this.destroyed) return
    const n = this.last - this.first + 1
    const want = new Uint8Array(n)
    const keep = new Uint8Array(n)
    const mark = (arr: Uint8Array, from: number, to: number) => {
      for (let i = Math.max(from, this.first); i <= Math.min(to, this.last); i++) arr[i - this.first] = 1
    }
    const h = Math.max(1, this.o.headTailPieces)
    // Files in use: the default one (always pinned, as before) and every file a window or reader is on.
    const active = new Set<number>([this.defaultFile])
    for (const p of this.positions.values()) active.add(p.file)
    for (const r of this.readers) active.add(r.file)
    for (const file of active) {
      const span = this.spans[file]
      if (!span || span.length <= 0) continue
      const [a, b] = this.pieceSpan(span)
      mark(want, a, a + h - 1)
      mark(want, b - h + 1, b)
    }
    for (const { file, sec } of this.positions.values()) {
      const span = this.spans[file]
      const w = windowPieces({
        positionSec: sec,
        durationSec: this.durations.get(file) ?? 0,
        fileOffset: span.offset,
        fileLength: span.length,
        pieceLength: this.t.pieceLength,
        readAheadSec: this.o.readAheadSec,
        keepBehindSec: this.o.keepBehindSec,
      })
      mark(want, w.fetchFrom, w.fetchTo)
      mark(keep, w.keepFrom, w.keepTo)
    }
    for (const r of this.readers) {
      if (r.cursor > r.end) continue
      const from = this.pieceOf(r.file, r.cursor)
      mark(want, from, Math.min(this.pieceOf(r.file, r.end), from + this.readerAheadPieces(r.file) - 1))
    }
    for (const file of this.o.keepFiles ?? []) {
      const span = this.spans[file]
      if (span && span.length > 0) mark(keep, ...this.pieceSpan(span))
    }
    for (let i = 0; i < n; i++) keep[i] |= want[i]

    // Select newly wanted runs, deselect runs no longer wanted, then re-select EVERY wanted run.
    // WebTorrent's Selections.remove() keeps an item's `offset` (pieces already passed by
    // _gcSelections) when it cuts the item's front, and _updateWire requests only from
    // `from + offset` — so a cut item would skip the pieces right after the cut (a reader's next
    // pieces, never requested → stall). The final insert merges over every wanted item with a
    // fresh offset 0 (gc advances it again past verified pieces). Selecting new runs before the
    // deselect keeps interest from flapping off when the window jumps.
    const wanted = (i: number) => want[i] === 1
    this.runs((i) => wanted(i) && this.selected[i] === 0, (a, b) => this.t.select(a, b, 1))
    this.runs((i) => !wanted(i) && this.selected[i] === 1, (a, b) => this.t.deselect(a, b))
    this.runs(wanted, (a, b) => this.t.select(a, b, 1))
    this.selected = want
    this.kept = keep
    this.sweep()
  }

  private runs(pred: (rel: number) => boolean, fn: (from: number, to: number) => void): void {
    const n = this.last - this.first + 1
    let start = -1
    for (let i = 0; i <= n; i++) {
      const on = i < n && pred(i)
      if (on && start === -1) start = i
      else if (!on && start !== -1) {
        fn(this.first + start, this.first + i - 1)
        start = -1
      }
    }
  }

  private queueSweep(): void {
    if (this.sweepQueued || this.destroyed) return
    this.sweepQueued = true
    setImmediate(() => {
      this.sweepQueued = false
      this.sweep()
    })
  }

  private sweep(): void {
    if (this.destroyed) return
    for (const i of this.store.keys()) {
      if (i < this.first || i > this.last || this.kept[i - this.first] === 1) continue
      // A stored piece whose bit is not set yet is mid-verification (put landed, _markVerified
      // pending): leave it — the 'verified' event that follows sweeps again.
      if (!this.t.bitfield.get(i)) continue
      this.t._markUnverified(i)
      void this.store.evict(i)
    }
  }
}
