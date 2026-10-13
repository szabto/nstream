import { it, expect } from 'vitest'
import { dailyShuffle } from '../../src/library/dailyShuffle.ts'

it('dailyShuffle is deterministic per seed and keeps every item', () => {
  const items = Array.from({ length: 20 }, (_, i) => i)
  const a = dailyShuffle(items, '2026-10-13')
  expect(dailyShuffle(items, '2026-10-13')).toEqual(a)
  expect([...a].sort((x, y) => x - y)).toEqual(items)
  expect(dailyShuffle(items, '2026-10-14')).not.toEqual(a)
})
