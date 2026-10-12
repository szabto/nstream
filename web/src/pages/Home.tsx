import { useEffect, useState } from 'react'
import { api } from '../api.ts'
import type { CardMovie, Row as RowData } from '../api.ts'
import { Hero } from '../components/Hero.tsx'
import { Row } from '../components/Row.tsx'
import { useAutoFocus } from '../nav/useAutoFocus.ts'

export function Home() {
  const [data, setData] = useState<{ hero: CardMovie | null; rows: RowData[] } | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    api.home().then(setData).catch((e) => setError(String(e.message ?? e)))
  }, [])

  useAutoFocus([data])

  if (error) return <main className="page"><p className="error">{error}</p></main>
  if (!data) return <main className="page"><div className="skeleton-row" /><div className="skeleton-row" /></main>
  return (
    <main className="home">
      {data.hero && <Hero movie={data.hero} />}
      <div className={data.hero ? 'home__rows' : 'home__rows home__rows--nohero'}>
        {data.rows.map((r, i) => <Row key={r.id} row={r} autoFocusFirst={!data.hero && i === 0} />)}
      </div>
    </main>
  )
}
