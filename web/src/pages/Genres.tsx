import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { api } from '../api.ts'
import type { GenreTile } from '../api.ts'
import { tmdbImage } from '../format.ts'
import { useAutoFocus } from '../nav/useAutoFocus.ts'

export function Genres() {
  const [genres, setGenres] = useState<{ movie: GenreTile[]; tv: GenreTile[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    api.genres().then(setGenres).catch((e: Error) => setError(e.message))
  }, [])
  useAutoFocus([genres])
  if (error) return <main className="page"><p className="error">{error}</p></main>
  if (!genres) return <main className="page"><div className="skeleton-row" /></main>
  const tile = (g: GenreTile, i: number, kind: 'genre' | 'tvgenre') => (
    <Link key={`${kind}-${g.id}`} to={`/browse/${kind}/${g.id}`} className="category-tile" data-autofocus={(kind === 'genre' && i === 0) || undefined}>
      {g.backdropPath && <img src={tmdbImage(g.backdropPath, 'w780') ?? ''} alt="" loading="lazy" />}
      <span className="category-tile__text"><strong>{g.name}</strong></span>
    </Link>
  )
  return (
    <main className="page">
      <h1>Genres</h1>
      <div className="category-grid">{genres.movie.map((g, i) => tile(g, i, 'genre'))}</div>
      {genres.tv.length > 0 && (
        <>
          <h2 className="genres__heading">Series</h2>
          <div className="category-grid">{genres.tv.map((g, i) => tile(g, i, 'tvgenre'))}</div>
        </>
      )}
    </main>
  )
}
