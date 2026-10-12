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
