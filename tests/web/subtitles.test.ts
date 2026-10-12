import { it, expect } from 'vitest'
import { cueKey, newCues } from '../../web/src/player/subtitles.ts'

it('newCues returns only unseen cues and remembers them', () => {
  const seen = new Set<string>()
  const a = { start: 1, end: 2, text: 'a' }
  const b = { start: 3, end: 4, text: 'b' }
  expect(newCues(seen, [a])).toEqual([a])
  expect(newCues(seen, [a, b])).toEqual([b])
  expect(seen.has(cueKey(b))).toBe(true)
  expect(newCues(seen, [a, b])).toEqual([])
})
