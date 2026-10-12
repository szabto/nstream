/**
 * Reads video keyframe times from a Matroska file's Cues index without demuxing it:
 * EBML header → Segment → (top-level walk + SeekHead) → Info (TimestampScale), Tracks (video
 * track number) and Cues → CuePoints of the video track. The Cues usually sit at the end of the
 * file, which the torrent engine prefetches together with the head.
 */

export type ReadFn = (offset: number, length: number) => Promise<Buffer>

const ID = {
  EBML: 0x1a45dfa3,
  Segment: 0x18538067,
  SeekHead: 0x114d9b74,
  Seek: 0x4dbb,
  SeekID: 0x53ab,
  SeekPosition: 0x53ac,
  Info: 0x1549a966,
  TimestampScale: 0x2ad7b1,
  Tracks: 0x1654ae6b,
  TrackEntry: 0xae,
  TrackNumber: 0xd7,
  TrackType: 0x83,
  Cues: 0x1c53bb6b,
  CuePoint: 0xbb,
  CueTime: 0xb3,
  CueTrackPositions: 0xb7,
  CueTrack: 0xf7,
  Cluster: 0x1f43b675,
  Void: 0xec,
  CRC32: 0xbf,
} as const

const HEAD_READ = 64 * 1024
const HEADER_READ = 12
const MAX_META_ELEMENT = 8 * 1024 * 1024
const MAX_CUES = 64 * 1024 * 1024
const TAIL_SCAN = 16 * 1024 * 1024
const MAX_TOP_LEVEL = 256
const TRACK_TYPE_VIDEO = 1

class ParseError extends Error {}

interface Header {
  id: number
  /** Data size; null for the EBML "unknown size" marker. */
  size: number | null
  headerLen: number
}

function vintLength(first: number, max: number): number {
  for (let len = 1; len <= max; len++) if (first & (0x80 >> (len - 1))) return len
  throw new ParseError('bad vint')
}

function readHeader(buf: Buffer, pos: number): Header {
  if (pos >= buf.length) throw new ParseError('eof')
  const idLen = vintLength(buf[pos], 4)
  if (pos + idLen >= buf.length) throw new ParseError('eof')
  let id = 0
  for (let i = 0; i < idLen; i++) id = id * 256 + buf[pos + i]
  const sp = pos + idLen
  const sizeLen = vintLength(buf[sp], 8)
  if (sp + sizeLen > buf.length) throw new ParseError('eof')
  let size = buf[sp] & (0xff >> sizeLen)
  let allOnes = size === 0xff >> sizeLen
  for (let i = 1; i < sizeLen; i++) {
    size = size * 256 + buf[sp + i]
    if (buf[sp + i] !== 0xff) allOnes = false
  }
  return { id, size: allOnes ? null : size, headerLen: idLen + sizeLen }
}

interface Child {
  id: number
  start: number
  end: number
}

/** Children of an element whose data occupies buf[start, end). Throws if they don't tile it exactly. */
function children(buf: Buffer, start: number, end: number): Child[] {
  const out: Child[] = []
  let pos = start
  while (pos < end) {
    const h = readHeader(buf, pos)
    if (h.size === null) throw new ParseError('unknown-size child')
    const s = pos + h.headerLen
    const e = s + h.size
    if (e > end) throw new ParseError('child overflows parent')
    out.push({ id: h.id, start: s, end: e })
    pos = e
  }
  return out
}

function uint(buf: Buffer, c: Child): number {
  if (c.end - c.start > 8) throw new ParseError('uint too long')
  let v = 0
  for (let i = c.start; i < c.end; i++) v = v * 256 + buf[i]
  return v
}

async function readElement(read: ReadFn, offset: number, fileSize: number, expectId: number, maxSize: number): Promise<Buffer> {
  const hb = await read(offset, Math.min(HEADER_READ, fileSize - offset))
  const h = readHeader(hb, 0)
  if (h.id !== expectId || h.size === null || h.size > maxSize) throw new ParseError('unexpected element')
  if (offset + h.headerLen + h.size > fileSize) throw new ParseError('element past end of file')
  const buf = await read(offset + h.headerLen, h.size)
  if (buf.length !== h.size) throw new ParseError('short read')
  return buf
}

interface Located {
  info?: number
  tracks?: number
  cues?: number
}

function parseSeekHead(buf: Buffer, segData: number, into: Located): void {
  for (const seek of children(buf, 0, buf.length)) {
    if (seek.id !== ID.Seek) continue
    let target = 0
    let position: number | null = null
    for (const c of children(buf, seek.start, seek.end)) {
      if (c.id === ID.SeekID) target = uint(buf, c)
      else if (c.id === ID.SeekPosition) position = uint(buf, c)
    }
    if (position === null) continue
    const abs = segData + position
    if (target === ID.Info) into.info ??= abs
    else if (target === ID.Tracks) into.tracks ??= abs
    else if (target === ID.Cues) into.cues ??= abs
  }
}

function parseTimestampScale(buf: Buffer): number {
  const c = children(buf, 0, buf.length).find((x) => x.id === ID.TimestampScale)
  return c ? uint(buf, c) : 1_000_000
}

function firstVideoTrack(buf: Buffer): number | null {
  for (const entry of children(buf, 0, buf.length)) {
    if (entry.id !== ID.TrackEntry) continue
    let number: number | null = null
    let type: number | null = null
    for (const c of children(buf, entry.start, entry.end)) {
      if (c.id === ID.TrackNumber) number = uint(buf, c)
      else if (c.id === ID.TrackType) type = uint(buf, c)
    }
    if (type === TRACK_TYPE_VIDEO && number !== null) return number
  }
  return null
}

/** Cue times (in TimestampScale ticks) for `track`. Validates the whole element structure. */
function parseCues(buf: Buffer, start: number, end: number, track: number): number[] {
  const times: number[] = []
  for (const point of children(buf, start, end)) {
    if (point.id === ID.Void || point.id === ID.CRC32) continue
    if (point.id !== ID.CuePoint) throw new ParseError('unexpected Cues child')
    let time: number | null = null
    let matches = false
    for (const c of children(buf, point.start, point.end)) {
      if (c.id === ID.CueTime) time = uint(buf, c)
      else if (c.id === ID.CueTrackPositions) {
        for (const p of children(buf, c.start, c.end)) if (p.id === ID.CueTrack && uint(buf, p) === track) matches = true
      }
    }
    if (time === null) throw new ParseError('CuePoint without CueTime')
    if (matches) times.push(time)
  }
  return times
}

/** Locate a Cues element by its ID in the file tail and parse it (first candidate that validates, from the end). */
async function scanTailForCues(read: ReadFn, size: number, track: number): Promise<number[] | null> {
  const from = Math.max(0, size - TAIL_SCAN)
  const tail = await read(from, size - from)
  const pattern = Buffer.from([0x1c, 0x53, 0xbb, 0x6b])
  for (let i = tail.lastIndexOf(pattern); i >= 0; i = i === 0 ? -1 : tail.lastIndexOf(pattern, i - 1)) {
    try {
      const h = readHeader(tail, i)
      if (h.size === null || i + h.headerLen + h.size > tail.length) continue
      const times = parseCues(tail, i + h.headerLen, i + h.headerLen + h.size, track)
      if (times.length > 0) return times
    } catch {
      // Not a real Cues element (an accidental byte match inside cluster data) — keep looking.
    }
  }
  return null
}

export async function readMkvKeyframes(read: ReadFn, size: number, videoTrackNumber?: number): Promise<number[] | null> {
  try {
    const head = await read(0, Math.min(size, HEAD_READ))
    const ebml = readHeader(head, 0)
    if (ebml.id !== ID.EBML || ebml.size === null) return null
    const segPos = ebml.headerLen + ebml.size
    const seg = readHeader(await read(segPos, Math.min(HEADER_READ, size - segPos)), 0)
    if (seg.id !== ID.Segment) return null
    const segData = segPos + seg.headerLen
    const segEnd = seg.size === null ? size : Math.min(size, segData + seg.size)

    // Walk top-level elements up to the first Cluster; the SeekHead fills in whatever lies beyond.
    const found: Located = {}
    let pos = segData
    for (let n = 0; n < MAX_TOP_LEVEL && pos < segEnd; n++) {
      const h = readHeader(await read(pos, Math.min(HEADER_READ, segEnd - pos)), 0)
      if (h.id === ID.Cluster || h.size === null) break
      if (h.id === ID.SeekHead && h.size <= MAX_META_ELEMENT) {
        parseSeekHead(await read(pos + h.headerLen, h.size), segData, found)
      } else if (h.id === ID.Info) found.info = pos
      else if (h.id === ID.Tracks) found.tracks = pos
      else if (h.id === ID.Cues) found.cues = pos
      pos += h.headerLen + h.size
    }

    const scale = found.info === undefined ? 1_000_000 : parseTimestampScale(await readElement(read, found.info, size, ID.Info, MAX_META_ELEMENT))
    const track =
      videoTrackNumber ??
      (found.tracks === undefined ? null : firstVideoTrack(await readElement(read, found.tracks, size, ID.Tracks, MAX_META_ELEMENT)))
    if (track === null) return null

    let ticks: number[] | null = null
    if (found.cues !== undefined) {
      const cues = await readElement(read, found.cues, size, ID.Cues, MAX_CUES)
      ticks = parseCues(cues, 0, cues.length, track)
    } else {
      ticks = await scanTailForCues(read, size, track)
    }
    if (!ticks || ticks.length === 0) return null
    return [...new Set(ticks)].sort((a, b) => a - b).map((t) => (t * scale) / 1e9)
  } catch {
    return null
  }
}
