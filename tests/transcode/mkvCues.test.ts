import { describe, it, expect, beforeAll } from 'vitest'
import fs from 'node:fs'
import { readMkvKeyframes } from '../../src/transcode/mkvCues.ts'
import { hasFfmpeg, makeKeyframeMkv, probeKeyframes } from '../helpers/media.ts'

const fileReader = (file: string) => {
  const buf = fs.readFileSync(file)
  const reads: { offset: number; length: number }[] = []
  return {
    size: buf.length,
    reads,
    read: async (offset: number, length: number) => {
      reads.push({ offset, length })
      return buf.subarray(offset, Math.min(buf.length, offset + length))
    },
    buf,
  }
}

// --- minimal EBML writer for synthetic files -------------------------------------------------
const idBytes = (id: number) => {
  const out: number[] = []
  for (let v = id; v > 0; v = Math.floor(v / 256)) out.unshift(v & 0xff)
  return Buffer.from(out)
}
const sizeBytes = (n: number) => {
  const b = Buffer.alloc(8)
  b[0] = 0x01 // 8-byte EBML size
  for (let i = 7; i >= 1; i--, n = Math.floor(n / 256)) b[i] = n & 0xff
  return b
}
const el = (id: number, ...children: Buffer[]) => {
  const body = Buffer.concat(children)
  return Buffer.concat([idBytes(id), sizeBytes(body.length), body])
}
const uint = (id: number, v: number) => {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(v)
  return el(id, b)
}

function synthetic(timestampScale: number | null): Buffer {
  const ebml = el(0x1a45dfa3, el(0x4282, Buffer.from('matroska')))
  const info = el(0x1549a966, ...(timestampScale === null ? [] : [uint(0x2ad7b1, timestampScale)]))
  const tracks = el(0x1654ae6b, el(0xae, uint(0xd7, 1), uint(0x83, 2)), el(0xae, uint(0xd7, 2), uint(0x83, 1)))
  const cuePoint = (time: number, track: number) => el(0xbb, uint(0xb3, time), el(0xb7, uint(0xf7, track), uint(0xf1, 0)))
  const cues = el(0x1c53bb6b, cuePoint(0, 2), cuePoint(0, 1), cuePoint(25000, 2), cuePoint(30000, 1), cuePoint(50000, 2))
  // No SeekHead: the cues must be found by the top-level walk / tail scan.
  const segment = el(0x18538067, info, tracks, el(0xec, Buffer.alloc(16)), cues)
  return Buffer.concat([ebml, segment])
}

describe('readMkvKeyframes (synthetic EBML)', () => {
  const reader = (buf: Buffer) => async (o: number, l: number) => buf.subarray(o, Math.min(buf.length, o + l))

  it('honours TimestampScale and keeps only the video track (auto-detected from Tracks)', async () => {
    const buf = synthetic(100_000) // 0.1 ms ticks
    expect(await readMkvKeyframes(reader(buf), buf.length)).toEqual([0, 2.5, 5])
  })

  it('defaults TimestampScale to 1 ms and lets the caller pick the track', async () => {
    const buf = synthetic(null)
    expect(await readMkvKeyframes(reader(buf), buf.length)).toEqual([0, 25, 50])
    expect(await readMkvKeyframes(reader(buf), buf.length, 1)).toEqual([0, 30])
  })

  it('returns null for garbage, truncated input and non-Matroska files', async () => {
    const junk = Buffer.from('this is not a matroska file at all, just text')
    expect(await readMkvKeyframes(reader(junk), junk.length)).toBeNull()
    const buf = synthetic(null)
    const cut = buf.subarray(0, buf.length - 20)
    expect(await readMkvKeyframes(reader(cut), cut.length)).toBeNull()
    expect(await readMkvKeyframes(async () => { throw new Error('io') }, 1000)).toBeNull()
  })
})

describe.skipIf(!hasFfmpeg)('readMkvKeyframes (ffmpeg-made MKV)', () => {
  let plain: string
  let audioFirst: string
  beforeAll(() => {
    plain = makeKeyframeMkv({ seconds: 10, gop: 48, withSubtitle: true })
    audioFirst = makeKeyframeMkv({ seconds: 10, gop: 36, audioFirst: true })
  }, 60_000)

  it('matches ffprobe keyframe times (±1 ms) via SeekHead → Cues', async () => {
    const r = fileReader(plain)
    const kf = await readMkvKeyframes(r.read, r.size)
    const expected = probeKeyframes(plain)
    expect(expected.length).toBeGreaterThan(3)
    expect(kf).toHaveLength(expected.length)
    kf!.forEach((t, i) => expect(Math.abs(t - expected[i])).toBeLessThan(0.001))
    // Reads stay small: the header region plus the Cues element, not the whole file.
    expect(r.reads.reduce((n, x) => n + x.length, 0)).toBeLessThan(r.size)
  })

  it('finds the video track when it is not track 1', async () => {
    const r = fileReader(audioFirst)
    const kf = await readMkvKeyframes(r.read, r.size)
    const expected = probeKeyframes(audioFirst)
    expect(kf).toHaveLength(expected.length)
    kf!.forEach((t, i) => expect(Math.abs(t - expected[i])).toBeLessThan(0.001))
  })

  it('falls back to scanning the file tail when the SeekHead has no Cues entry', async () => {
    const r = fileReader(plain)
    const buf = Buffer.from(r.buf)
    const cuesId = Buffer.from([0x1c, 0x53, 0xbb, 0x6b])
    const seekId = buf.indexOf(Buffer.concat([Buffer.from([0x53, 0xab, 0x84]), cuesId]))
    expect(seekId).toBeGreaterThan(0)
    buf.writeUInt32BE(0x11111111, seekId + 3) // SeekID → an unknown element
    const kf = await readMkvKeyframes(async (o, l) => buf.subarray(o, Math.min(buf.length, o + l)), buf.length)
    expect(kf).toEqual(await readMkvKeyframes(r.read, r.size))
  })

  it('returns null when the file has no Cues', async () => {
    const file = makeKeyframeMkv({ seconds: 4, noCues: true })
    const r = fileReader(file)
    expect(await readMkvKeyframes(r.read, r.size)).toBeNull()
  })
})
