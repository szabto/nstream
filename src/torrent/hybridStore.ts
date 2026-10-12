import fs from 'node:fs'
import path from 'node:path'

export interface HybridStoreOptions {
  /** Chunks are kept in RAM while the in-memory total stays at or under this; later ones spill to disk. */
  memoryLimitBytes: number
  /** Directory for spilled chunks (one file per chunk index); removed on close/destroy. */
  spillDir: string
  /** Called with the instance from the constructor (WebTorrent constructs the store itself). */
  onCreate?: (store: HybridStore) => void
}

export interface HybridStoreStats {
  memoryBytes: number
  spilledBytes: number
  memoryChunks: number
  spilledChunks: number
  memoryLimitBytes: number
}

type Cb = (err: Error | null) => void
type GetCb = (err: Error | null, buf?: Buffer) => void

/**
 * abstract-chunk-store compatible store for the rolling buffer: RAM up to `memoryLimitBytes`,
 * spill files under `spillDir` beyond it, and `evict(index)` to drop a chunk (memory or disk)
 * once it falls outside the playback window. Nothing survives close()/destroy().
 */
export class HybridStore {
  readonly chunkLength: number
  private limit: number
  private readonly spillDir: string
  private readonly mem = new Map<number, Buffer>()
  /** Spilled chunk index → byte length (the file is complete once it is in this map). */
  private readonly disk = new Map<number, number>()
  /** In-flight spill writes: served from here until the file is written. Value = write generation. */
  private readonly writing = new Map<number, { buf: Buffer; gen: number }>()
  private memBytes = 0
  private diskBytes = 0
  private gen = 0
  private closed = false
  private dirReady: Promise<void> | null = null

  constructor(chunkLength: number, opts: HybridStoreOptions) {
    this.chunkLength = Number(chunkLength)
    if (!this.chunkLength) throw new Error('First argument must be a chunk length')
    this.limit = Math.max(0, opts.memoryLimitBytes)
    this.spillDir = opts.spillDir
    opts.onCreate?.(this)
  }

  put(index: number, buf: Buffer, cb: Cb = () => {}): void {
    if (this.closed) return queueMicrotask(() => cb(new Error('Storage is closed')))
    this.drop(index)
    if (this.memBytes + buf.length <= this.limit) {
      this.mem.set(index, buf)
      this.memBytes += buf.length
      return queueMicrotask(() => cb(null))
    }
    const gen = ++this.gen
    this.writing.set(index, { buf, gen })
    this.ensureDir()
      .then(() => fs.promises.writeFile(this.file(index), buf))
      .then(
        () => {
          const w = this.writing.get(index)
          if (!w || w.gen !== gen || this.closed) {
            // evicted (or replaced, or the store closed) while writing — don't resurrect it
            if (!this.closed && !this.disk.has(index)) void fs.promises.rm(this.file(index), { force: true })
            return cb(null)
          }
          this.writing.delete(index)
          this.disk.set(index, buf.length)
          this.diskBytes += buf.length
          cb(null)
        },
        (err: Error) => {
          if (this.writing.get(index)?.gen === gen) this.writing.delete(index)
          cb(err)
        },
      )
  }

  get(index: number, opts: { offset?: number; length?: number } | null | GetCb, cb?: GetCb): void {
    if (typeof opts === 'function') return this.get(index, null, opts)
    const done = cb ?? (() => {})
    if (this.closed) return queueMicrotask(() => done(new Error('Storage is closed')))
    const offset = opts?.offset ?? 0
    const inMem = this.mem.get(index) ?? this.writing.get(index)?.buf
    if (inMem) {
      const len = opts?.length ?? inMem.length - offset
      const out = offset === 0 && len === inMem.length ? inMem : inMem.subarray(offset, offset + len)
      return queueMicrotask(() => done(null, out))
    }
    const size = this.disk.get(index)
    if (size === undefined) {
      const err = Object.assign(new Error('Chunk not found'), { notFound: true })
      return queueMicrotask(() => done(err))
    }
    const len = opts?.length ?? size - offset
    void this.readRange(index, offset, len).then(
      (buf) => done(null, buf),
      (err: Error) => done(err),
    )
  }

  has(index: number): boolean {
    return this.mem.has(index) || this.disk.has(index) || this.writing.has(index)
  }

  /** Every chunk index currently held (memory, disk, or being spilled). */
  keys(): number[] {
    return [...this.mem.keys(), ...this.disk.keys(), ...this.writing.keys()]
  }

  /** Drops a chunk. Accounting is immediate; the returned promise settles once its spill file is gone. */
  evict(index: number): Promise<void> {
    const onDisk = this.drop(index)
    return onDisk && !this.closed ? fs.promises.rm(this.file(index), { force: true }).catch(() => {}) : Promise.resolve()
  }

  /**
   * Changes the RAM budget (the global memory limit is shared by every open rolling torrent).
   * Applies to later puts: chunks already in memory stay there until they are evicted.
   */
  setMemoryLimit(bytes: number): void {
    this.limit = Math.max(0, bytes)
  }

  stats(): HybridStoreStats {
    return {
      memoryBytes: this.memBytes,
      spilledBytes: this.diskBytes,
      memoryChunks: this.mem.size,
      spilledChunks: this.disk.size,
      memoryLimitBytes: this.limit,
    }
  }

  close(cb: Cb = () => {}): void {
    this.shutdown(cb)
  }

  destroy(cb: Cb = () => {}): void {
    this.shutdown(cb)
  }

  private shutdown(cb: Cb): void {
    if (this.closed) return queueMicrotask(() => cb(new Error('Storage is closed')))
    this.closed = true
    this.mem.clear()
    this.disk.clear()
    this.writing.clear()
    this.memBytes = 0
    this.diskBytes = 0
    fs.promises.rm(this.spillDir, { recursive: true, force: true }).then(
      () => cb(null),
      () => cb(null),
    )
  }

  /** Removes `index` from every map; returns whether it had (or was getting) a spill file. */
  private drop(index: number): boolean {
    const m = this.mem.get(index)
    if (m) {
      this.mem.delete(index)
      this.memBytes -= m.length
    }
    const d = this.disk.get(index)
    if (d !== undefined) {
      this.disk.delete(index)
      this.diskBytes -= d
    }
    const w = this.writing.delete(index)
    return d !== undefined || w
  }

  private file(index: number): string {
    return path.join(this.spillDir, String(index))
  }

  private ensureDir(): Promise<void> {
    this.dirReady ??= fs.promises.mkdir(this.spillDir, { recursive: true }).then(() => undefined)
    return this.dirReady
  }

  private async readRange(index: number, offset: number, length: number): Promise<Buffer> {
    const fh = await fs.promises.open(this.file(index), 'r')
    try {
      const buf = Buffer.alloc(length)
      const { bytesRead } = await fh.read(buf, 0, length, offset)
      return bytesRead === length ? buf : buf.subarray(0, bytesRead)
    } finally {
      await fh.close()
    }
  }
}
