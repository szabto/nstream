import { Link } from 'react-router'
import { HeroTrailer } from './HeroTrailer.tsx'
import { tmdbImage } from '../format.ts'
import { ImdbBadge } from './ImdbBadge.tsx'
import type { CardMovie } from '../api.ts'
import { cardHref, isShow } from '../media.ts'
import { continueLabel, heroPlayHref } from '../episodes.ts'

/**
 * Text half of Home's hero — the backdrop image itself is drawn by the shared `<Ambient>` layer
 * (see components/Ambient.tsx + Home.tsx), which this section sits in front of.
 *
 * Only `.hero__text` (title/facts/overview) is keyed by movie id, so it remounts and replays its
 * fade/slide-in CSS animation whenever the focused/hovered movie changes. The Play/More info
 * links deliberately stay the *same* DOM nodes across that change (just their `href`/text update)
 * — remounting them would drop focus if the remote had it there, breaking Task 19's autofocus.
 */
export function Hero({ movie }: { movie: CardMovie }) {
  return (
    <section className="hero">
      {/* Its own backdrop (not just the ambient layer): the hero is sticky and rows scroll under it. */}
      <div className="hero__backdrop" key={movie.id} style={movie.backdropPath ? { backgroundImage: `url(${tmdbImage(movie.backdropPath, 'w1280')})` } : undefined} />
      <HeroTrailer movieId={movie.id} kind={isShow(movie) ? 'show' : 'movie'} />
      <div className="hero__shade" />
      <div className="hero__content">
        <div className="hero__text" key={movie.id}>
          <h1>{movie.title}</h1>
          <p className="hero__facts">
            {movie.year && <span>{movie.year}</span>}
            <ImdbBadge imdb={movie.imdb} tmdbRating={movie.rating} size="large" />
          </p>
          {movie.episode && <p className="hero__episode">{continueLabel(movie.episode)}</p>}
          <p className="hero__overview">{movie.overview}</p>
        </div>
        <div className="hero__actions">
          <Link to={heroPlayHref(movie)} className="btn btn--primary" data-autofocus>▶ Play</Link>
          <Link to={cardHref(movie)} className="btn">ⓘ More info</Link>
        </div>
      </div>
    </section>
  )
}
