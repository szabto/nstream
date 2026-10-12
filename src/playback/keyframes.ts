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
    stream.on('data', (c: Buffer) => chunks.push(c))
    stream.once('end', () => {
      track?.delete(stream)
      resolve(Buffer.concat(chunks))
    })
    stream.once('error', (err) => {
      track?.delete(stream)
      reject(err)
    })
  })
}

/**
 * Video keyframe times from the container index (Matroska Cues only; other containers → null).
 * The head and tail of the video file are prefetched by the torrent engine, so this is normally
 * instant; if the index lives somewhere not yet downloaded and doesn't arrive in time, give up
 * (null → the caller falls back to transcoding) and release the pending reads.
 */
export async function readFileKeyframes(file: StreamableFile, container: string, timeoutMs = 20_000): Promise<number[] | null> {
  if (container !== 'matroska') return null
  const pending = new Set<Readable>()
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs)
  })
  try {
    return await Promise.race([readMkvKeyframes((o, l) => readRange(file, o, l, pending), file.length), timeout])
  } finally {
    clearTimeout(timer)
    for (const s of pending) s.destroy()
  }
}
