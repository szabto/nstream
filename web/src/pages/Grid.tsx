import { useState } from 'react'
import { cardKey } from '../media.ts'
import { useParams } from 'react-router'
import { api } from '../api.ts'
import { Card } from '../components/Card.tsx'
import { useFilter } from '../filter.tsx'
import { useAutoFocus } from '../nav/useAutoFocus.ts'
import { useInfinite } from '../paging.ts'

/** Full grid behind a home row's "See all ›": a list, a genre or a curated collection, TMDB page by page. */
export function Grid() {
  const { kind = '', id = '' } = useParams()
  const [title, setTitle] = useState('')
  const { apply } = useFilter()
  const { items, done, error, sentinel } = useInfinite(
    // The hook counts from 0; TMDB pages from 1 (the server returns the next page number).
    (page) => api.grid(kind, id, Math.max(1, page)).then((p) => {
      setTitle(p.title)
      return { items: p.items, nextOffset: p.nextPage }
    }),
    (m) => String(m.id),
    `${kind}/${id}`,
  )
  useAutoFocus([items.length > 0])
  const shown = apply(items)
  return (
    <main className="page">
      <h1>{title || '\u00a0'}</h1>
      {error && <p className="error">{error}</p>}
      <div className="grid">{shown.map((m, i) => <Card key={cardKey(m)} movie={m} autoFocus={i === 0} />)}</div>
      {done && items.length === 0 && <p className="muted">Nothing here.</p>}
      {!done && <div data-sentinel ref={sentinel} className="skeleton-row" />}
    </main>
  )
}
