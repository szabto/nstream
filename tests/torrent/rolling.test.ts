import { describe, it, expect } from 'vitest'
import { EventEmitter } from 'node:events'
import { Selections } from 'webtorrent/lib/selections.js'
import { RollingController } from '../../src/torrent/rolling.ts'
import type { RollingStore, RollingTorrent } from '../../src/torrent/rolling.ts'

const PL = 100

/** 100 pieces of 100 bytes; the video file is the whole torrent. */
function fake() {
  const t = Object.assign(new EventEmitter(), {
    pieceLength: PL,
    have: new Set<number>(),
    selected: new Set<number>(),
    unverified: [] as number[],
    bitfield: { get: (i: number) => t.have.has(i) },
    select(from: number, to: number) {
      for (let i = from; i <= to; i++) t.selected.add(i)
    },
    deselect(from: number, to: number) {
      for (let i = from; i <= to; i++) t.selected.delete(i)
    },
    _markUnverified(i: number) {
      t.have.delete(i)
      t.unverified.push(i)
    },
  })
  const held = new Set<number>()
  const store: RollingStore & { held: Set<number> } = {
    held,
    keys: () => [...held],
    evict: async (i: number) => void held.delete(i),
  }
  const gain = (i: number) => {
    t.have.add(i)
    held.add(i)
    t.emit('verified', i)
  }
  return { t: t as typeof t & RollingTorrent, store, gain }
}

const tick = () => new Promise((r) => setImmediate(r))
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i)
const sorted = (s: Iterable<number>) => [...s].sort((a, b) => a - b)

function mk(opts: Partial<ConstructorParameters<typeof RollingController>[2]> = {}) {
  const f = fake()
  // 10 000 byte file over 100 s → 100 B/s = one piece per second.
  const c = new RollingController(f.t, f.store, { fileOffset: 0, fileLength: 100 * PL, readAheadSec: 5, keepBehindSec: 3, headTailPieces: 2, ...opts })
  return { ...f, c }
}

describe('RollingController', () => {
  it('initially selects only the pinned head and tail pieces', () => {
    const { t } = mk()
    expect(sorted(t.selected)).toEqual([0, 1, 98, 99])
  })

  it('setWindow selects [pos, pos+ahead] and moving it deselects the old range', () => {
    const { t, c } = mk()
    c.setWindow(50, 100)
    expect(sorted(t.selected)).toEqual([0, 1, ...range(50, 55), 98, 99])
    c.setWindow(20, 100)
    expect(sorted(t.selected)).toEqual([0, 1, ...range(20, 25), 98, 99])
  })

  it('evicts stored pieces outside [pos-behind, pos+ahead] (never pinned ones) and clears them from the bitfield', async () => {
    const { t, c, store, gain } = mk()
    c.setWindow(10, 100)
    for (const i of [0, 1, 5, 7, 8, 12, 15, 16, 40, 99]) gain(i)
    await tick()
    // keep = [7, 15] ∪ pinned {0,1,98,99}
    expect(sorted(store.held)).toEqual([0, 1, 7, 8, 12, 15, 99])
    expect(sorted(t.unverified)).toEqual([5, 16, 40])
    expect(t.have.has(5)).toBe(false)
    c.setWindow(60, 100)
    expect(sorted(store.held)).toEqual([0, 1, 99])
  })

  it('does not evict a stored piece whose verification has not completed yet', async () => {
    const { c, store } = mk()
    c.setWindow(10, 100)
    store.held.add(70) // put landed, bitfield not set yet
    c.setWindow(11, 100)
    await tick()
    expect(store.held.has(70)).toBe(true)
  })

  it('readers keep their cursor piece + read-ahead selected and protected, capped at the range end', async () => {
    const { t, c, store, gain } = mk()
    c.setWindow(10, 100)
    const r = c.openReader(3000, 3450) // pieces 30..34
    expect(sorted(t.selected)).toEqual(expect.arrayContaining(range(30, 34)))
    expect(t.selected.has(35)).toBe(false)
    gain(30)
    gain(31)
    await tick()
    expect(store.held.has(30)).toBe(true)
    r.advance(100) // consumed piece 30
    await tick()
    expect(store.held.has(30)).toBe(false)
    expect(store.held.has(31)).toBe(true)
    r.close()
    await tick()
    expect(store.held.has(31)).toBe(false)
    expect(t.selected.has(31)).toBe(false)
  })

  it('without a duration, readers use a short fixed read-ahead (4 pieces)', () => {
    const { t, c } = mk()
    c.openReader(5000, 9999)
    expect(range(50, 53).every((i) => t.selected.has(i))).toBe(true)
    expect(t.selected.has(54)).toBe(false)
  })

  it('reports the window in seconds', () => {
    const { c } = mk()
    expect(c.windowInfo()).toBeNull()
    c.setWindow(50, 100)
    expect(c.windowInfo()).toEqual({ fromSec: 47, playheadSec: 50, toSec: 55, durationSec: 100 })
    c.setWindow(1, 100)
    expect(c.windowInfo()).toMatchObject({ fromSec: 0 })
  })

  it('per-owner windows: the selection and kept set are the union of every owner\'s window', async () => {
    const { t, c, store, gain } = mk()
    c.setWindow(10, 100, 'a')
    c.setWindow(60, 100, 'b')
    expect(sorted(t.selected)).toEqual([0, 1, ...range(10, 15), ...range(60, 65), 98, 99])
    for (const i of [8, 12, 30, 58, 63]) gain(i)
    await tick()
    // keep = [7, 15] ∪ [57, 65] ∪ pinned
    expect(sorted(store.held)).toEqual([8, 12, 58, 63])
    // Moving one owner leaves the other's window alone.
    c.setWindow(20, 100, 'a')
    expect(sorted(t.selected)).toEqual([0, 1, ...range(20, 25), ...range(60, 65), 98, 99])
    expect(sorted(store.held)).toEqual([58, 63])
  })

  it('clearWindow(owner) drops only that owner\'s window; windowInfo(owner) reports each', async () => {
    const { t, c } = mk()
    c.setWindow(10, 100, 'a')
    c.setWindow(60, 100, 'b')
    expect(c.windowInfo('a')).toMatchObject({ playheadSec: 10 })
    expect(c.windowInfo('b')).toMatchObject({ playheadSec: 60 })
    expect(c.windowInfo()).toMatchObject({ playheadSec: 60 }) // most recently moved
    c.clearWindow('b')
    expect(c.windowInfo('b')).toBeNull()
    expect(c.windowInfo()).toMatchObject({ playheadSec: 10 })
    expect(sorted(t.selected)).toEqual([0, 1, ...range(10, 15), 98, 99])
    c.clearWindow('a')
    expect(c.windowInfo()).toBeNull()
    expect(sorted(t.selected)).toEqual([0, 1, 98, 99])
  })

  it('destroy() stops reacting to verified pieces', async () => {
    const { c, store, gain } = mk()
    c.setWindow(10, 100)
    c.destroy()
    gain(60)
    await tick()
    expect(store.held.has(60)).toBe(true)
  })
})

describe('RollingController with WebTorrent\'s real Selections', () => {
  // Mirrors Torrent#_select/_deselect/_gcSelections: the offset of a selection advances past
  // verified pieces, and _updateWire only requests pieces in [from + offset, to].
  function realTorrent() {
    const sel = new Selections()
    const have = new Set<number>()
    const gc = () => {
      for (const s of sel) {
        while (have.has(s.from + s.offset) && s.from + s.offset < s.to) s.offset += 1
        if (s.to === s.from + s.offset && have.has(s.from + s.offset)) s.remove!()
      }
    }
    const t = Object.assign(new EventEmitter(), {
      pieceLength: 1,
      bitfield: { get: (i: number) => have.has(i) },
      select(from: number, to: number, priority?: number) {
        sel.insert({ from, to, offset: 0, priority: priority ?? 0 })
        gc()
      },
      deselect(from: number, to: number) {
        sel.remove({ from, to })
        gc()
      },
      _markUnverified(i: number) {
        have.delete(i)
      },
    })
    const requestable = (p: number) => {
      for (const s of sel) if (p >= s.from + s.offset && p <= s.to) return true
      return false
    }
    const verify = (from: number, to: number) => {
      for (let i = from; i <= to; i++) have.add(i)
      gc()
    }
    return { t: t as typeof t & RollingTorrent, requestable, verify }
  }

  it('a window move that cuts the front of a partly downloaded selection keeps the reader\'s next pieces requestable', () => {
    const { t, requestable, verify } = realTorrent()
    const store: RollingStore = { keys: () => [], evict: async () => {} }
    // 1-byte pieces, 1000 s over 1000 bytes → 1 piece per second.
    const c = new RollingController(t, store, { fileOffset: 0, fileLength: 1000, readAheadSec: 80, keepBehindSec: 10, headTailPieces: 1 })
    c.setWindow(100, 1000)
    const r = c.openReader(120, 999)
    verify(100, 129)
    r.advance(10) // cursor 130
    c.setWindow(110, 1000)
    for (let p = 130; p <= 139; p++) expect(requestable(p)).toBe(true)
  })
})

describe('RollingController over several files (season packs)', () => {
  // Two 50-piece files back to back: file 0 = pieces 0..49, file 1 = pieces 50..99.
  const files = [{ offset: 0, length: 50 * PL }, { offset: 50 * PL, length: 50 * PL }]
  function mk2() {
    const f = fake()
    const c = new RollingController(f.t, f.store, { fileOffset: 0, fileLength: 50 * PL, files, defaultFile: 0, readAheadSec: 5, keepBehindSec: 3, headTailPieces: 2 })
    return { ...f, c }
  }

  it('initially pins only the default file\'s head and tail', () => {
    const { t } = mk2()
    expect(sorted(t.selected)).toEqual([0, 1, 48, 49])
  })

  it('a window on another file pins that file\'s head/tail and selects its window', () => {
    const { t, c } = mk2()
    c.setWindow(10, 50, 'b', 1) // 50 s over 50 pieces → one piece per second; file 1 starts at piece 50
    expect(sorted(t.selected)).toEqual([0, 1, 48, 49, 50, 51, ...range(60, 65), 98, 99])
    expect(c.windowInfo('b')).toEqual({ fromSec: 7, playheadSec: 10, toSec: 15, durationSec: 50 })
  })

  it('two owners on two files keep both windows; clearing the last owner of a file releases its pieces', async () => {
    const { t, c, store, gain } = mk2()
    c.setWindow(10, 50, 'a', 0)
    c.setWindow(10, 50, 'b', 1)
    for (const i of [10, 11, 60, 61]) gain(i)
    await tick()
    expect(sorted(store.held)).toEqual([10, 11, 60, 61])
    c.clearWindow('b')
    await tick()
    expect(sorted(store.held)).toEqual([10, 11])
    expect(sorted(t.selected).filter((i) => i >= 50)).toEqual([])
  })

  it('readers on a file read that file\'s pieces', () => {
    const { t, c } = mk2()
    c.setWindow(0, 50, 'x', 1) // gives file 1 a duration (bitrate) for the reader's read-ahead
    c.clearWindow('x')
    const r = c.openReader(5 * PL, 9 * PL, 1)
    expect(sorted(t.selected).filter((i) => i >= 50 && i < 98)).toEqual([50, 51, ...range(55, 59)])
    r.close()
  })

  it('a piece shared by two files stays while either needs it', async () => {
    // File 0 ends mid-piece 49; file 1 starts in that same piece.
    const f = fake()
    const shared = [{ offset: 0, length: 49 * PL + 50 }, { offset: 49 * PL + 50, length: 51 * PL - 50 }]
    const c = new RollingController(f.t, f.store, { fileOffset: 0, fileLength: shared[0].length, files: shared, defaultFile: 0, readAheadSec: 5, keepBehindSec: 3, headTailPieces: 1 })
    c.setWindow(0, 50, 'b', 1) // file 1's head piece is 49, also file 0's tail
    f.gain(49)
    await tick()
    c.clearWindow('b')
    await tick()
    expect(f.store.held.has(49)).toBe(true) // still file 0's pinned tail
  })
})

describe('RollingController and files it never evicts (external subtitles)', () => {
  it('keeps a subtitle file\'s verified pieces (selected by the caller) through sweeps', async () => {
    const f = fake()
    // Movie = pieces 0..49, movie.srt = piece 50 (the rest of the torrent is other files).
    const files = [{ offset: 0, length: 50 * PL }, { offset: 50 * PL, length: 60 }]
    const c = new RollingController(f.t, f.store, { fileOffset: 0, fileLength: 50 * PL, files, defaultFile: 0, keepFiles: [1], readAheadSec: 5, keepBehindSec: 3, headTailPieces: 2 })
    f.gain(50)
    f.gain(30) // an ordinary out-of-window video piece: still evicted
    await tick()
    c.setWindow(10, 50)
    await tick()
    expect(f.store.held.has(50)).toBe(true)
    expect(f.store.held.has(30)).toBe(false)
    expect(f.t.selected.has(50)).toBe(false) // kept, not fetched by the controller
  })
})
