import { it, expect } from 'vitest'
import { appendPage, initialPaging } from '../../web/src/paging.ts'

it('appends pages, tracks the next offset and stops when done', () => {
  let s = initialPaging<number>()
  expect(s).toEqual({ items: [], nextOffset: 0, done: false })
  s = appendPage(s, { items: [1, 2], nextOffset: 2 })
  expect(s).toEqual({ items: [1, 2], nextOffset: 2, done: false })
  s = appendPage(s, { items: [3], nextOffset: null })
  expect(s).toEqual({ items: [1, 2, 3], nextOffset: null, done: true })
})

it('drops duplicates by key when pages overlap (the index changed between requests)', () => {
  const s = appendPage(appendPage(initialPaging<{ id: string }>(), { items: [{ id: 'a' }, { id: 'b' }], nextOffset: 2 }, (x) => x.id), { items: [{ id: 'b' }, { id: 'c' }], nextOffset: null }, (x) => x.id)
  expect(s.items.map((x) => x.id)).toEqual(['a', 'b', 'c'])
})
