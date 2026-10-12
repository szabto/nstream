export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

export type Dir = 'up' | 'down' | 'left' | 'right'

interface Center {
  cx: number
  cy: number
}

function center(r: Rect): Center {
  return { cx: r.x + r.w / 2, cy: r.y + r.h / 2 }
}

/**
 * Picks the best candidate to move focus to from `from` in direction `dir`.
 * A candidate is only eligible if its centre lies beyond the relevant edge of
 * `from` on the primary axis. Among eligible candidates, the one with the
 * lowest `primary-axis distance + 2 * orthogonal-axis offset` (centre to
 * centre) wins; ties keep the lower index. Returns -1 if nothing qualifies.
 */
export function pickNext(from: Rect, candidates: Rect[], dir: Dir): number {
  const f = center(from)
  let bestIndex = -1
  let bestScore = Infinity

  for (let i = 0; i < candidates.length; i++) {
    const c = center(candidates[i])
    let eligible: boolean
    let primaryDist: number
    let orthoOffset: number

    switch (dir) {
      case 'right':
        eligible = c.cx > from.x + from.w
        primaryDist = c.cx - f.cx
        orthoOffset = Math.abs(c.cy - f.cy)
        break
      case 'left':
        eligible = c.cx < from.x
        primaryDist = f.cx - c.cx
        orthoOffset = Math.abs(c.cy - f.cy)
        break
      case 'down':
        eligible = c.cy > from.y + from.h
        primaryDist = c.cy - f.cy
        orthoOffset = Math.abs(c.cx - f.cx)
        break
      case 'up':
        eligible = c.cy < from.y
        primaryDist = f.cy - c.cy
        orthoOffset = Math.abs(c.cx - f.cx)
        break
    }

    if (!eligible) continue
    const score = primaryDist + 2 * orthoOffset
    if (score < bestScore) {
      bestScore = score
      bestIndex = i
    }
  }

  return bestIndex
}
