import { describe, it, expect, beforeAll } from 'vitest'
import fs from 'node:fs'
import { Readable } from 'node:stream'
import { KeyframeTimeoutError, readFileKeyframes, readRange } from '../../src/playback/keyframes.ts'
import type { StreamableFile } from '../../src/torrent/engine.ts'
import { hasFfmpeg, makeKeyframeMkv, probeKeyframes } from '../helpers/media.ts'

const fsFile = (file: string): StreamableFile & { opened: number } => {
  const f = {
    name: 'movie.mkv',
    length: fs.statSync(file).size,
    opened: 0,
    createReadStream: ({ start, end }: { start: number; end: number }) => {
      f.opened++
      return fs.createReadStream(file, { start, end })
    },
  }
  return f
}

describe('readRange', () => {
  it('reads an exact byte range, clamped to the file end', async () => {
    const file: StreamableFile = { name: 'x', length: 10, createReadStream: ({ start, end }) => Readable.from([Buffer.from('0123456789').subarray(start, end + 1)]) }
    expect((await readRange(file, 2, 3)).toString()).toBe('234')
    expect((await readRange(file, 8, 100)).toString()).toBe('89')
    expect((await readRange(file, 10, 5)).length).toBe(0)
  })
})

describe('readRange settles when its stream is destroyed', () => {
  it('rejects on close before end (e.g. destroyed after a timeout)', async () => {
    const s = new Readable({ read() {} })
    const file: StreamableFile = { name: 'x', length: 100, createReadStream: () => s }
    const p = readRange(file, 0, 10)
    s.destroy()
    await expect(p).rejects.toThrow(/closed/)
  })
  it('rejects on stream error', async () => {
    const s = new Readable({ read() {} })
    const file: StreamableFile = { name: 'x', length: 100, createReadStream: () => s }
    const p = readRange(file, 0, 10)
    s.destroy(new Error('boom'))
    await expect(p).rejects.toThrow('boom')
  })
})

describe.skipIf(!hasFfmpeg)('readFileKeyframes', () => {
  let mkv: string
  beforeAll(() => { mkv = makeKeyframeMkv({ seconds: 8, gop: 48 }) }, 60_000)

  it('reads keyframes of an MKV through createReadStream', async () => {
    const kf = await readFileKeyframes(fsFile(mkv), 'matroska')
    expect(kf).toHaveLength(probeKeyframes(mkv).length)
  })

  it('returns null for non-Matroska containers without reading', async () => {
    const f = fsFile(mkv)
    expect(await readFileKeyframes(f, 'mov')).toBeNull()
    expect(f.opened).toBe(0)
  })
})

describe('readFileKeyframes timeout', () => {
  it('times out with KeyframeTimeoutError (transient, not "no index") and destroys pending streams', async () => {
    const streams: Readable[] = []
    const file: StreamableFile = {
      name: 'x', length: 1_000_000,
      createReadStream: () => {
        const s = new Readable({ read() {} }) // never produces data, like a piece nobody seeds
        streams.push(s)
        return s
      },
    }
    await expect(readFileKeyframes(file, 'matroska', 50)).rejects.toBeInstanceOf(KeyframeTimeoutError)
    expect(streams.length).toBeGreaterThan(0)
    expect(streams.every((s) => s.destroyed)).toBe(true)
  })
})
