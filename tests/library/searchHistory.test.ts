import { it, expect } from 'vitest'
import { openDb } from '../../src/db/index.ts'
import { SearchHistory } from '../../src/library/searchHistory.ts'

it('records normalized queries, most recent first, ignores blanks', () => {
  let t = 0
  const h = new SearchHistory(openDb(':memory:'), () => ++t)
  h.record('Matrix')
  h.record('dune')
  h.record('  matrix ')
  h.record('   ')
  expect(h.recent()).toEqual(['matrix', 'dune'])
  expect(h.recent(1)).toEqual(['matrix'])
})
