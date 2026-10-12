import { describe, it, expect } from 'vitest'
import { windowPieces } from '../../src/torrent/window.ts'

// 100 MB file over 100 s → 1 MB/s; 1 MB pieces; file starts at torrent byte 0.
const MB = 1024 * 1024
const base = { durationSec: 100, fileOffset: 0, fileLength: 100 * MB, pieceLength: MB, readAheadSec: 10, keepBehindSec: 5 }

describe('windowPieces', () => {
  it('maps the playhead to pieces by average bitrate: keep [pos-behind, pos+ahead], fetch [pos, pos+ahead]', () => {
    expect(windowPieces({ ...base, positionSec: 50 })).toEqual({ keepFrom: 45, keepTo: 60, fetchFrom: 50, fetchTo: 60 })
  })

  it('clamps at the start of the file', () => {
    expect(windowPieces({ ...base, positionSec: 2 })).toEqual({ keepFrom: 0, keepTo: 12, fetchFrom: 2, fetchTo: 12 })
    expect(windowPieces({ ...base, positionSec: -5 })).toEqual({ keepFrom: 0, keepTo: 10, fetchFrom: 0, fetchTo: 10 })
  })

  it('clamps at the end of the file (and beyond the duration)', () => {
    expect(windowPieces({ ...base, positionSec: 95 })).toEqual({ keepFrom: 90, keepTo: 99, fetchFrom: 95, fetchTo: 99 })
    expect(windowPieces({ ...base, positionSec: 500 })).toEqual({ keepFrom: 94, keepTo: 99, fetchFrom: 99, fetchTo: 99 })
  })

  it('returns absolute torrent piece indexes when the file does not start at byte 0', () => {
    // file starts half way into piece 10
    const w = windowPieces({ ...base, fileOffset: 10 * MB + MB / 2, positionSec: 0 })
    expect(w).toEqual({ keepFrom: 10, keepTo: 20, fetchFrom: 10, fetchTo: 20 })
    const end = windowPieces({ ...base, fileOffset: 10 * MB + MB / 2, positionSec: 100 })
    expect(end.fetchTo).toBe(110) // last file byte: 10.5 MB + 100 MB - 1 → piece 110
    expect(end.keepTo).toBe(110)
  })

  it('without a usable duration it keeps only the head piece window', () => {
    const w = windowPieces({ ...base, durationSec: 0, positionSec: 30 })
    expect(w).toEqual({ keepFrom: 0, keepTo: 0, fetchFrom: 0, fetchTo: 0 })
  })

  it('zero keep-behind keeps from the playhead piece', () => {
    expect(windowPieces({ ...base, keepBehindSec: 0, positionSec: 50 })).toMatchObject({ keepFrom: 50, fetchFrom: 50 })
  })
})
