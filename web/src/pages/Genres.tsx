import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { api } from '../api.ts'
import type { GenreTile } from '../api.ts'
import { tmdbImage } from '../format.ts'
import { useAutoFocus } from '../nav/useAutoFocus.ts'

export function Genres() {
  const [genres, setGenres] = useState<GenreTile[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    api.genres().then((g) => setGenres(g.movie)).catch((e: Error) => setError(e.message))
  }, [])
  useAutoFocus([genres])
  if (error) return <main className="page"><p className="error">{error}</p></main>
  if (!genres) return <main className="page"><div className="skeleton-row" /></main>
  return (
    <main className="page">
      <h1>Genres</h1>
      <div className="category-grid">
        {genres.map((g, i) => (
          <Link key={g.id} to={`/browse/genre/${g.id}`} className="category-tile" data-autofocus={i === 0 || undefined}>
            {g.backdropPath && <img src={tmdbImage(g.backdropPath, 'w780') ?? ''} alt="" loading="lazy" />}
            <span className="category-tile__text"><strong>{g.name}</strong></span>
          </Link>
        ))}
      </div>
    </main>
  )
}
