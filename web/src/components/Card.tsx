import { Link } from 'react-router'
import type { CardMovie } from '../api.ts'
import { tmdbImage } from '../format.ts'

export function Card({ movie, onOpen, autoFocus }: { movie: CardMovie; onOpen?: () => void; autoFocus?: boolean }) {
  const poster = tmdbImage(movie.posterPath, 'w342')
  const p = movie.progress
  const pct = p && p.duration > 0 && !p.watched ? Math.min(100, (p.position / p.duration) * 100) : 0
  const a = movie.availability
  return (
    <Link to={`/movie/${movie.id}`} className="card" onClick={onOpen} title={movie.title} data-autofocus={autoFocus || undefined}>
      {poster ? <img src={poster} alt="" loading="lazy" /> : <div className="card__fallback">{movie.title}</div>}
      {p?.watched && <span className="card__watched" aria-label="Watched">✓</span>}
      {a && <span className={`card__avail ${a.available ? 'is-on' : 'is-off'}`}>{a.available ? 'Available' : 'Unavailable'}</span>}
      {pct > 0 && <span className="card__progress"><span style={{ width: `${pct}%` }} /></span>}
      <span className="card__meta">
        <strong>{movie.title}</strong>
        <span>{movie.year ?? ''} · ★ {movie.rating.toFixed(1)}</span>
      </span>
    </Link>
  )
}
