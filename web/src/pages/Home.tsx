import { useEffect, useRef, useState } from 'react'
import { useInfinite } from '../paging.ts'
import { createFocusDebouncer, pickAmbientMovie } from '../ambient.ts'
import type { FocusDebouncer } from '../ambient.ts'
import { api } from '../api.ts'
import type { CardMovie } from '../api.ts'
import { Hero } from '../components/Hero.tsx'
import { Row } from '../components/Row.tsx'
import { useAutoFocus } from '../nav/useAutoFocus.ts'

// How long a card has to stay focused/hovered before the ambient backdrop + hero text follow it
// — see ambient.ts. Keeps fast scrolling through a row from thrashing both.
const AMBIENT_DEBOUNCE_MS = 250

export function Home() {
  const [hero, setHero] = useState<CardMovie | null | undefined>(undefined)
  const [focused, setFocused] = useState<CardMovie | null>(null)
  const debouncerRef = useRef<FocusDebouncer<CardMovie | null> | null>(null)
  if (!debouncerRef.current) debouncerRef.current = createFocusDebouncer(AMBIENT_DEBOUNCE_MS, setFocused)

  // Rows arrive a page at a time as you scroll (or move focus down on the TV); page one carries the hero.
  const { items: rows, done, error, sentinel } = useInfinite(
    (offset) => api.home(offset).then((p) => {
      if (offset === 0) setHero(p.hero)
      return { items: p.rows, nextOffset: p.nextOffset }
    }),
    (r) => r.id,
    'home',
  )

  // Nothing left to debounce once the page itself is going away.
  useEffect(() => () => debouncerRef.current?.clear(), [])

  useAutoFocus([hero])

  if (error && rows.length === 0) return <main className="page"><p className="error">{error}</p></main>
  if (hero === undefined) return <main className="page"><div className="skeleton-row" /><div className="skeleton-row" /></main>

  const ambientMovie = pickAmbientMovie(focused, hero)

  return (
    <main className="home">
      {/* No full-screen ambient layer here: the sticky hero has its own backdrop, and a second,
          differently cropped copy behind the rows showed a seam at the hero's edge. */}
      {hero && <Hero movie={ambientMovie ?? hero} />}
      <div className={hero ? 'home__rows' : 'home__rows home__rows--nohero'} data-pin-rows={hero ? '' : undefined}>
        {rows.map((r, i) => (
          <Row key={r.id} row={r} autoFocusFirst={!hero && i === 0} onFocusMovie={(m) => debouncerRef.current?.set(m)} />
        ))}
        {!done && <div data-sentinel ref={sentinel} className="skeleton-row home__more" />}
      </div>
    </main>
  )
}
