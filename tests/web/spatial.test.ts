import { it, expect, describe } from 'vitest'
import { pickNext } from '../../web/src/nav/spatial.ts'
import type { Rect } from '../../web/src/nav/spatial.ts'

// 3x3 grid of equal-size cells with gaps, indices 0..8 in row-major order:
// 0 1 2
// 3 4 5
// 6 7 8
function grid(): Rect[] {
  const cells: Rect[] = []
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      cells.push({ x: col * 100, y: row * 100, w: 90, h: 90 })
    }
  }
  return cells
}

describe('pickNext', () => {
  it('picks the obvious neighbour in each direction from the centre cell', () => {
    const cells = grid()
    const from = cells[4] // centre
    expect(pickNext(from, cells, 'right')).toBe(5)
    expect(pickNext(from, cells, 'left')).toBe(3)
    expect(pickNext(from, cells, 'up')).toBe(1)
    expect(pickNext(from, cells, 'down')).toBe(7)
  })

  it('returns -1 when nothing lies in that direction (left edge, going left)', () => {
    const cells = grid()
    const from = cells[3] // leftmost column, middle row
    expect(pickNext(from, cells, 'left')).toBe(-1)
  })

  it('returns -1 on the top-right cell going up and right', () => {
    const cells = grid()
    const from = cells[2]
    expect(pickNext(from, cells, 'up')).toBe(-1)
    expect(pickNext(from, cells, 'right')).toBe(-1)
  })

  it('prefers an aligned row over a closer-but-offset item', () => {
    const from: Rect = { x: 0, y: 100, w: 90, h: 90 } // centre (45, 145)
    // index 0: closer in primary-axis distance but far off-row (large orthogonal offset)
    const closerOffset: Rect = { x: 150, y: 260, w: 90, h: 90 } // centre (195, 305)
    // index 1: farther away but perfectly aligned with `from`'s row
    const fartherAligned: Rect = { x: 300, y: 100, w: 90, h: 90 } // centre (345, 145)
    const candidates = [closerOffset, fartherAligned]
    expect(pickNext(from, candidates, 'right')).toBe(1)
  })

  it('ties break toward the lower index', () => {
    const from: Rect = { x: 0, y: 0, w: 90, h: 90 } // centre (45, 45)
    const a: Rect = { x: 200, y: 0, w: 90, h: 90 } // centre (245, 45) — same score as b
    const b: Rect = { x: 200, y: 0, w: 90, h: 90 } // identical rect, later in the array
    expect(pickNext(from, [a, b], 'right')).toBe(0)
  })
})
