import { useRef } from 'react'
import { cardKey } from '../media.ts'
import { Link } from 'react-router'
import type { CardMovie, Row as RowData } from '../api.ts'
import { useFilter } from '../filter.tsx'
import { tmdbImage } from '../format.ts'
import { Card } from './Card.tsx'

/** Warms the browser's image cache for a card's backdrop before it's actually focused, so the
 *  ambient layer's crossfade to it (if the user keeps moving that way) has little/nothing left to
 *  wait on. Fire-and-forget; errors (missing image, etc.) are the <img> element's problem, not
 *  ours. */
function preloadBackdrop(movie: CardMovie | undefined): void {
  const url = movie && tmdbImage(movie.backdropPath, 'w1280')
  if (url) new Image().src = url
}

export function Row({
  row,
  autoFocusFirst,
  onFocusMovie,
}: {
  row: RowData
  autoFocusFirst?: boolean
  /** Bubbles a card's focus/hover change up to Home, which debounces it into the ambient
   *  backdrop + hero text. */
  onFocusMovie?: (movie: CardMovie | null) => void
}) {
  const { apply } = useFilter()
  const ref = useRef<HTMLDivElement>(null)
  const items = apply(row.items)
  if (items.length === 0) return null
  const scroll = (dir: 1 | -1) => {
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ref.current?.scrollBy({ left: dir * ref.current.clientWidth * 0.9, behavior: reduceMotion ? 'auto' : 'smooth' })
  }
  const handleFocusChange = (movie: CardMovie | null, index: number) => {
    onFocusMovie?.(movie)
    if (!movie) return
    preloadBackdrop(items[index - 1])
    preloadBackdrop(items[index + 1])
  }
  return (
    <section className="row">
      <h2 className="row__title">
        {row.seeAll ? <Link to={row.seeAll} className="row__link" data-nav-skip-down>{row.title}<span className="row__more">See all ›</span></Link> : row.title}
      </h2>
      <div className="row__wrap">
        <button className="row__arrow row__arrow--left" onClick={() => scroll(-1)} aria-label="Scroll left">‹</button>
        <div className="row__track" ref={ref}>
          {items.map((m, i) => (
            <Card key={cardKey(m)} movie={m} autoFocus={autoFocusFirst && i === 0} onFocusChange={(movie) => handleFocusChange(movie, i)} />
          ))}
        </div>
        <button className="row__arrow row__arrow--right" onClick={() => scroll(1)} aria-label="Scroll right">›</button>
      </div>
    </section>
  )
}
