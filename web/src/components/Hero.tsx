import { Link } from 'react-router'
import type { CardMovie } from '../api.ts'
import { tmdbImage } from '../format.ts'

export function Hero({ movie }: { movie: CardMovie }) {
  const bg = tmdbImage(movie.backdropPath, 'original')
  return (
    <section className="hero" style={bg ? { backgroundImage: `url(${bg})` } : undefined}>
      <div className="hero__shade" />
      <div className="hero__content">
        <h1>{movie.title}</h1>
        <p className="hero__overview">{movie.overview}</p>
        <div className="hero__actions">
          <Link to={`/movie/${movie.id}?play=1`} className="btn btn--primary" data-autofocus>▶ Play</Link>
          <Link to={`/movie/${movie.id}`} className="btn">ⓘ More info</Link>
        </div>
      </div>
    </section>
  )
}
