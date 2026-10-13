import { useEffect, useRef, useState } from 'react'
import { useParams } from 'react-router'
import { api } from '../api.ts'
import type { SeasonDetails, ShowPage } from '../api.ts'
import { Ambient } from '../components/Ambient.tsx'
import { ImdbBadge } from '../components/ImdbBadge.tsx'
import { TrailerModal } from '../components/TrailerModal.tsx'
import { formatRuntime, tmdbImage } from '../format.ts'
import { useAutoFocus } from '../nav/useAutoFocus.ts'
import { defaultSeason, seasonCount } from '../showSeasons.ts'

/** Show page: hero, season pills, episode list. Episode playback arrives in Stage 2. */
export function Show() {
  const id = Number(useParams().id)
  const [page, setPage] = useState<ShowPage | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [seasonNo, setSeasonNo] = useState<number | null>(null)
  const [season, setSeason] = useState<SeasonDetails | null>(null)
  const [seasonError, setSeasonError] = useState<string | null>(null)
  /** Bumped by a pill click, so picking the same season again retries a failed load. */
  const [reload, setReload] = useState(0)
  const [trailerOpen, setTrailerOpen] = useState(false)
  const trailerBtn = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    api.show(id).then((p) => {
      setPage(p)
      setSeasonNo(defaultSeason(p.show.seasons))
    }).catch((e: Error) => setError(e.message))
  }, [id])

  useEffect(() => {
    if (seasonNo === null) return
    let cancelled = false
    setSeason(null)
    setSeasonError(null)
    api.season(id, seasonNo).then((s) => { if (!cancelled) setSeason(s) }).catch((e: Error) => { if (!cancelled) setSeasonError(e.message) })
    return () => { cancelled = true }
  }, [id, seasonNo, reload])

  useAutoFocus([page])

  if (error) return <main className="page"><p className="error">{error}</p></main>
  if (!page) return <main className="page"><div className="skeleton-row" /></main>
  const s = page.show
  const years = s.year ? (s.inProduction ? `${s.year}–` : s.lastYear && s.lastYear !== s.year ? `${s.year}–${s.lastYear}` : String(s.year)) : ''
  const regular = seasonCount(s.seasons)

  return (
    <main className="movie show">
      <Ambient movie={s} />
      <section className="movie__hero">
        <div className="hero__shade" />
        <div className="movie__head">
          <h1>{s.title}</h1>
          {s.originalTitle !== s.title && <p className="muted">{s.originalTitle}</p>}
          <p className="movie__facts">
            <ImdbBadge imdb={page.imdb} tmdbRating={s.rating} size="large" />
            {years && <span>{years}</span>}
            {regular > 0 && <span>{regular} {regular === 1 ? 'season' : 'seasons'}</span>}
          </p>
          <div className="hero__actions">
            {s.trailerKey && <button ref={trailerBtn} className="btn" data-autofocus onClick={() => setTrailerOpen(true)}>Trailer</button>}
          </div>
        </div>
      </section>

      <div className="show__body">
        <p className="movie__overview">{s.overview}</p>
        {s.cast.length > 0 && <p className="muted">Cast: {s.cast.slice(0, 8).map((c) => c.name).join(', ')}</p>}

        <div className="seasons" role="tablist" aria-label="Seasons">
          {s.seasons.map((x) => (
            <button key={x.number} role="tab" aria-selected={x.number === seasonNo} className={`season-pill${x.number === seasonNo ? ' is-on' : ''}`}
              data-autofocus={!s.trailerKey && x.number === seasonNo ? true : undefined} onClick={() => { setSeasonNo(x.number); setReload((n) => n + 1) }}>
              {x.number === 0 ? (x.name || 'Specials') : `Season ${x.number}`}
              <span className="season-pill__count">{x.episodeCount}</span>
            </button>
          ))}
        </div>

        {seasonNo === null && <p className="muted">No episodes yet.</p>}
        {seasonError && <p className="error">Couldn't load this season ({seasonError}). Pick it again to retry.</p>}
        {seasonNo !== null && !season && !seasonError && <div className="skeleton-row" />}
        {season && season.episodes.length === 0 && <p className="muted">No episodes listed for this season.</p>}
        {season && (
          <ol className="episodes">
            {season.episodes.map((e) => (
              <li key={e.number} className="episode" tabIndex={0} data-focusable>
                {e.stillPath ? <img className="episode__still" src={tmdbImage(e.stillPath, 'w300') ?? ''} alt="" loading="lazy" /> : <span className="episode__still episode__still--empty" />}
                <div className="episode__text">
                  <strong>{e.number}. {e.name}</strong>
                  <span className="muted">{[e.airDate, e.runtime ? formatRuntime(e.runtime) : null].filter(Boolean).join(' · ')}</span>
                  {e.overview && <p className="episode__overview">{e.overview}</p>}
                </div>
              </li>
            ))}
          </ol>
        )}
        <p className="muted show__note">Episode playback is coming in the next update.</p>
      </div>
      {trailerOpen && s.trailerKey && <TrailerModal youtubeKey={s.trailerKey} title={s.title} onClose={() => { setTrailerOpen(false); trailerBtn.current?.focus() }} />}
    </main>
  )
}
