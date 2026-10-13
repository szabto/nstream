import { formatVotes } from '../format.ts'

/**
 * IMDb rating with its yellow logo and vote count. Without an IMDb score it falls back to the
 * TMDB user rating, clearly labelled as such (the old bare ★ was TMDB's and read as IMDb's).
 */
export function ImdbBadge({ imdb, tmdbRating, size = 'small' }: { imdb: { rating: number; votes: number } | null; tmdbRating?: number; size?: 'small' | 'large' }) {
  if (imdb) {
    return (
      <span className={`imdb imdb--${size}`} title={`IMDb ${imdb.rating.toFixed(1)}/10 · ${formatVotes(imdb.votes, 'full')} votes`}>
        <span className="imdb__logo">IMDb</span>
        <strong>{imdb.rating.toFixed(1)}</strong>
        {size === 'large' && <span className="imdb__max">/10</span>}
        <span className="imdb__votes">{size === 'large' ? `${formatVotes(imdb.votes, 'full')} votes` : formatVotes(imdb.votes)}</span>
      </span>
    )
  }
  if (!tmdbRating) return null
  return (
    <span className={`imdb imdb--${size} imdb--tmdb`} title="TMDB user rating (no IMDb rating yet)">
      <span className="imdb__logo">TMDB</span>
      <strong>{tmdbRating.toFixed(1)}</strong>
    </span>
  )
}
