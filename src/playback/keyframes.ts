import type { Readable } from 'node:stream'
import type { StreamableFile } from '../torrent/engine.ts'
import { readMkvKeyframes } from '../transcode/mkvCues.ts'

/** Reads [offset, offset + length) of a (torrent) file, clamped to its end. */
export function readRange(file: StreamableFile, offset: number, length: number, track?: Set<Readable>): Promise<Buffer> {
  const end = Math.min(file.length, offset + length) - 1
  if (end < offset) return Promise.resolve(Buffer.alloc(0))
  return new Promise((resolve, reject) => {
    const stream = file.createReadStream({ start: offset, end })
    track?.add(stream)
    const chunks: Buffer[] = []
    let settled = false
    const settle = (fn: () => void) => {
      if (settled) return
      settled = true
      track?.delete(stream)
      fn()
    }
    stream.on('data', (c: Buffer) => chunks.push(c))
    stream.once('end', () => settle(() => resolve(Buffer.concat(chunks))))
    stream.once('error', (err) => settle(() => reject(err)))
    // A stream destroyed before 'end' (e.g. by the timeout below) emits only 'close'.
    stream.once('close', () => settle(() => reject(new Error('read stream closed before end'))))
  })
}

/** The index could not be read in time — transient (pieces not here yet), unlike a null "no index". */
export class KeyframeTimeoutError extends Error {
  constructor() {
    super('Timed out reading the keyframe index')
    this.name = 'KeyframeTimeoutError'
  }
}

/**
 * Video keyframe times from the container index (Matroska Cues only; other containers → null).
 * The head and tail of the video file are prefetched by the torrent engine, so this is normally
 * instant; if the index lives somewhere not yet downloaded and doesn't arrive in time, give up
 * with KeyframeTimeoutError (the caller transcodes this time and may retry later) and release
 * the pending reads.
 */
export async function readFileKeyframes(file: StreamableFile, container: string, timeoutMs = 20_000): Promise<number[] | null> {
  if (container !== 'matroska') return null
  const pending = new Set<Readable>()
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new KeyframeTimeoutError()), timeoutMs)
  })
  try {
    return await Promise.race([readMkvKeyframes((o, l) => readRange(file, o, l, pending), file.length), timeout])
  } finally {
    clearTimeout(timer)
    for (const s of pending) s.destroy()
  }
}
