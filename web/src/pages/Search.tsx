import { useEffect, useState } from 'react'
import { cardKey } from '../media.ts'
import { useSearchParams } from 'react-router'
import { api } from '../api.ts'
import type { CardMovie } from '../api.ts'
import { Card } from '../components/Card.tsx'
import { useFilter } from '../filter.tsx'
import { useAutoFocus } from '../nav/useAutoFocus.ts'
import { useDebounced } from '../useDebounced.ts'

export function Search() {
  const [params, setParams] = useSearchParams()
  const [q, setQ] = useState(params.get('q') ?? '')
  const debounced = useDebounced(q, 300)
  const [results, setResults] = useState<CardMovie[]>([])
  const [recent, setRecent] = useState<string[]>([])
  const [loading, setLoading] = useState(false)
  const { apply } = useFilter()

  useEffect(() => {
    setParams(debounced ? { q: debounced } : {}, { replace: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debounced])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    api.search(debounced)
      .then((r) => { if (!cancelled) { setResults(r.results); setRecent(r.recent) } })
      .catch(() => {})
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [debounced])

  // The input (and any recent-search chips) are already in the DOM on the very first render —
  // unlike Home/Movie, Search has no loading skeleton gating it — so a single mount-time
  // attempt is all that's useful here; later ones would just find focus already taken.
  useAutoFocus([])

  const shown = apply(results)
  return (
    <main className="page search">
      <input className="search__input" data-autofocus placeholder="Titles, original titles…" value={q} onChange={(e) => setQ(e.target.value)} />
      {!debounced && recent.length > 0 && (
        <div className="chips">
          <span className="muted">Recent:</span>
          {recent.map((r) => <button key={r} className="chip" onClick={() => setQ(r)}>{r}</button>)}
        </div>
      )}
      {debounced && !loading && shown.length === 0 && <p className="muted">No results for "{debounced}".</p>}
      <div className="grid">
        {shown.map((m) => <Card key={cardKey(m)} movie={m} onOpen={() => void api.recordSearch(debounced)} />)}
      </div>
    </main>
  )
}
