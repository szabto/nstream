import { useEffect, useRef, useState } from 'react'
import { createFocusDebouncer, pickAmbientMovie } from '../ambient.ts'
import type { FocusDebouncer } from '../ambient.ts'
import { api } from '../api.ts'
import type { CardMovie, Row as RowData } from '../api.ts'
import { Ambient } from '../components/Ambient.tsx'
import { Hero } from '../components/Hero.tsx'
import { Row } from '../components/Row.tsx'
import { useAutoFocus } from '../nav/useAutoFocus.ts'

// How long a card has to stay focused/hovered before the ambient backdrop + hero text follow it
// — see ambient.ts. Keeps fast scrolling through a row from thrashing both.
const AMBIENT_DEBOUNCE_MS = 250

export function Home() {
  const [data, setData] = useState<{ hero: CardMovie | null; rows: RowData[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [focused, setFocused] = useState<CardMovie | null>(null)
  const debouncerRef = useRef<FocusDebouncer<CardMovie | null> | null>(null)
  if (!debouncerRef.current) debouncerRef.current = createFocusDebouncer(AMBIENT_DEBOUNCE_MS, setFocused)

  useEffect(() => {
    api.home().then(setData).catch((e) => setError(String(e.message ?? e)))
  }, [])

  // Nothing left to debounce once the page itself is going away.
  useEffect(() => () => debouncerRef.current?.clear(), [])

  useAutoFocus([data])

  if (error) return <main className="page"><p className="error">{error}</p></main>
  if (!data) return <main className="page"><div className="skeleton-row" /><div className="skeleton-row" /></main>

  const ambientMovie = pickAmbientMovie(focused, data.hero)

  return (
    <main className="home">
      <Ambient movie={ambientMovie} />
      {data.hero && <Hero movie={ambientMovie ?? data.hero} />}
      <div className={data.hero ? 'home__rows' : 'home__rows home__rows--nohero'}>
        {data.rows.map((r, i) => (
          <Row key={r.id} row={r} autoFocusFirst={!data.hero && i === 0} onFocusMovie={(m) => debouncerRef.current?.set(m)} />
        ))}
      </div>
    </main>
  )
}
