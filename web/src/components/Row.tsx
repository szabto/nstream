import { useRef } from 'react'
import type { Row as RowData } from '../api.ts'
import { useFilter } from '../filter.tsx'
import { Card } from './Card.tsx'

export function Row({ row, autoFocusFirst }: { row: RowData; autoFocusFirst?: boolean }) {
  const { apply } = useFilter()
  const ref = useRef<HTMLDivElement>(null)
  const items = apply(row.items)
  if (items.length === 0) return null
  const scroll = (dir: 1 | -1) => ref.current?.scrollBy({ left: dir * ref.current.clientWidth * 0.9, behavior: 'smooth' })
  return (
    <section className="row">
      <h2 className="row__title">{row.title}</h2>
      <div className="row__wrap">
        <button className="row__arrow row__arrow--left" onClick={() => scroll(-1)} aria-label="Scroll left">‹</button>
        <div className="row__track" ref={ref}>
          {items.map((m, i) => <Card key={m.id} movie={m} autoFocus={autoFocusFirst && i === 0} />)}
        </div>
        <button className="row__arrow row__arrow--right" onClick={() => scroll(1)} aria-label="Scroll right">›</button>
      </div>
    </section>
  )
}
