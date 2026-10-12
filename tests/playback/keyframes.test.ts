import { describe, it, expect, beforeAll } from 'vitest'
import fs from 'node:fs'
import { Readable } from 'node:stream'
import { readFileKeyframes, readRange } from '../../src/playback/keyframes.ts'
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
  it('gives up (null) and destroys pending streams when data never arrives', async () => {
    const streams: Readable[] = []
    const file: StreamableFile = {
      name: 'x', length: 1_000_000,
      createReadStream: () => {
        const s = new Readable({ read() {} }) // never produces data, like a piece nobody seeds
        streams.push(s)
        return s
      },
    }
    expect(await readFileKeyframes(file, 'matroska', 50)).toBeNull()
    expect(streams.length).toBeGreaterThan(0)
    expect(streams.every((s) => s.destroyed)).toBe(true)
  })
})
