import { Link } from 'react-router'
import type { CardMovie } from '../api.ts'
import { downloadBadge } from '../downloadLabel.ts'
import { tmdbImage } from '../format.ts'
import { ImdbBadge } from './ImdbBadge.tsx'
import { cardHref, isShow } from '../media.ts'
import { continueLabel } from '../episodes.ts'

export function Card({
  movie,
  onOpen,
  autoFocus,
  onFocusChange,
}: {
  movie: CardMovie
  onOpen?: () => void
  autoFocus?: boolean
  /** Reports this card gaining focus (remote) or hover (mouse) with its movie, and losing it
   *  with null — see Row.tsx (preloads neighbours) and Home.tsx (feeds the ambient backdrop). */
  onFocusChange?: (movie: CardMovie | null) => void
}) {
  const poster = tmdbImage(movie.posterPath, 'w342')
  const p = movie.progress
  const pct = p && p.duration > 0 && !p.watched ? Math.min(100, (p.position / p.duration) * 100) : 0
  const a = movie.availability
  const dl = downloadBadge(movie.download)
  const markLoaded = (el: HTMLImageElement | null) => {
    if (el?.complete) el.classList.add('is-loaded')
  }
  return (
    <Link
      to={cardHref(movie)}
      className="card"
      onClick={onOpen}
      title={movie.title}
      data-autofocus={autoFocus || undefined}
      onFocus={() => onFocusChange?.(movie)}
      onBlur={() => onFocusChange?.(null)}
      onMouseEnter={() => onFocusChange?.(movie)}
      onMouseLeave={() => onFocusChange?.(null)}
    >
      {poster ? (
        <img src={poster} alt="" loading="lazy" ref={markLoaded} onLoad={(e) => e.currentTarget.classList.add('is-loaded')} />
      ) : (
        <div className="card__fallback">{movie.title}</div>
      )}
      {p?.watched && <span className="card__watched" aria-label="Watched">✓</span>}
      {isShow(movie) && <span className="card__kind">Series</span>}
      {a && !dl && <span className={`card__avail ${a.available ? 'is-on' : 'is-off'}`}>{a.available ? 'Available' : 'Unavailable'}</span>}
      {dl && <span className={`card__avail card__download${movie.download?.state === 'complete' ? ' is-on' : ''}`}>{dl}</span>}
      <span className="card__imdb"><ImdbBadge imdb={movie.imdb} tmdbRating={movie.rating} /></span>
      {movie.episode && <span className="card__episode">{continueLabel(movie.episode)}</span>}
      {pct > 0 && <span className="card__progress"><span style={{ width: `${pct}%` }} /></span>}
      <span className="card__meta">
        <strong>{movie.title}</strong>
        <span className="card__facts">{movie.year ?? ''} <ImdbBadge imdb={movie.imdb} tmdbRating={movie.rating} /></span>
      </span>
    </Link>
  )
}
