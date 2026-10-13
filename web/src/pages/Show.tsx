import { useEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { api } from '../api.ts'
import type { EpisodeReleasesPayload, SeasonPage, ShowPage } from '../api.ts'
import { Ambient } from '../components/Ambient.tsx'
import { ImdbBadge } from '../components/ImdbBadge.tsx'
import { ReleasePicker } from '../components/ReleasePicker.tsx'
import { TrailerModal } from '../components/TrailerModal.tsx'
import { episodeState, knownVersion, playLabel, playTarget, seasonPillCount } from '../episodes.ts'
import { formatBytes, formatRuntime, tmdbImage } from '../format.ts'
import { useAutoFocus } from '../nav/useAutoFocus.ts'
import { episodeCode, watchUrl } from '../player/target.ts'
import { defaultSeason, seasonCount } from '../showSeasons.ts'

/** One episode's versions (releases containing it) with a Play button; loads on open. */
function EpisodeVersions({ showId, season, number }: { showId: number; season: number; number: number }) {
  const navigate = useNavigate()
  const [data, setData] = useState<EpisodeReleasesPayload | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  useEffect(() => {
    let cancelled = false
    api.episodeReleases(showId, season, number).then((d) => {
      if (cancelled) return
      setData(d)
      setSelected(d.defaultTorrentId)
    }).catch((e: Error) => { if (!cancelled) setError(e.message) })
    return () => { cancelled = true }
  }, [showId, season, number])
  if (error) return <p className="error episode__versions">{error}</p>
  if (!data) return <div className="skeleton-row episode__versions" />
  return (
    <div className="episode__versions">
      <ReleasePicker groups={data.groups} selectedId={selected} onSelect={setSelected} checking={false} />
      <button className="btn btn--primary" disabled={!selected} onClick={() => selected && navigate(watchUrl({ kind: 'episode', showId, season, number }, selected))}>▶ Play this version</button>
    </div>
  )
}

/** Show page: hero with Play (next-up), season pills, episodes with availability, progress and versions. */
export function Show() {
  const id = Number(useParams().id)
  const [page, setPage] = useState<ShowPage | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [seasonNo, setSeasonNo] = useState<number | null>(null)
  const [season, setSeason] = useState<SeasonPage | null>(null)
  const [seasonError, setSeasonError] = useState<string | null>(null)
  /** Bumped by a pill click, so picking the same season again retries a failed load. */
  const [reload, setReload] = useState(0)
  const [trailerOpen, setTrailerOpen] = useState(false)
  const trailerBtn = useRef<HTMLButtonElement>(null)
  const [versionsFor, setVersionsFor] = useState<number | null>(null)
  const navigate = useNavigate()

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

  // Only the first load: a later page update (watched counts) must not move the remote's focus.
  useAutoFocus([page !== null])

  // Updates in place: reloading the list would unmount the focused button (the TV remote's focus
  // would jump back to the hero).
  const toggleWatched = (n: number, watched: boolean) => {
    if (!season) return
    const sn = season.number
    void api.setEpisodeWatched(id, sn, n, watched).then((progress) => {
      setSeason((cur) => cur && cur.number === sn ? { ...cur, episodes: cur.episodes.map((e) => (e.number === n ? { ...e, progress } : e)) } : cur)
      return api.show(id).then((p) => setPage((cur) => (cur ? { ...cur, nextUp: p.nextUp, watchedCounts: p.watchedCounts } : p)))
    }).catch(() => {})
  }
  const heroPlay = () => {
    if (!page) return
    const t = playTarget(page.nextUp, page.show.seasons)
    if (t) navigate(watchUrl({ kind: 'episode', showId: id, season: t.season, number: t.number }, knownVersion(season, t), t.position || undefined))
  }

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
            <button className="btn btn--primary" data-autofocus onClick={heroPlay}>
              ▶ {playLabel(page.nextUp)}
            </button>
            {s.trailerKey && <button ref={trailerBtn} className="btn" onClick={() => setTrailerOpen(true)}>Trailer</button>}
          </div>
        </div>
      </section>

      <div className="show__body">
        <p className="movie__overview">{s.overview}</p>
        {s.cast.length > 0 && <p className="muted">Cast: {s.cast.slice(0, 8).map((c) => c.name).join(', ')}</p>}

        <div className="seasons" role="tablist" aria-label="Seasons">
          {s.seasons.map((x) => (
            <button key={x.number} role="tab" aria-selected={x.number === seasonNo} className={`season-pill${x.number === seasonNo ? ' is-on' : ''}`}
              onClick={() => { setSeasonNo(x.number); setReload((n) => n + 1) }}>
              {x.number === 0 ? (x.name || 'Specials') : `Season ${x.number}`}
              <span className="season-pill__count">{seasonPillCount(page.watchedCounts[x.number], x.episodeCount)}</span>
            </button>
          ))}
        </div>

        {seasonNo === null && <p className="muted">No episodes yet.</p>}
        {season?.error === 'refresh_failed' && <p className="muted">nCore did not answer — availability may be out of date.</p>}
        {seasonError && <p className="error">Couldn't load this season ({seasonError}). Pick it again to retry.</p>}
        {seasonNo !== null && !season && !seasonError && <div className="skeleton-row" />}
        {season && season.episodes.length === 0 && <p className="muted">No episodes listed for this season.</p>}
        {season && (
          <ol className="episodes">
            {season.episodes.map((e) => {
              const st = episodeState(e)
              const play = () => navigate(watchUrl({ kind: 'episode', showId: id, season: season.number, number: e.number }, e.defaultTorrentId))
              return (
                <li key={e.number} className={`episode${st.available ? '' : ' episode--unavailable'}${st.watched ? ' episode--watched' : ''}`}>
                  <button className="episode__main" disabled={!st.available} onClick={play} aria-label={`Play ${episodeCode(season.number, e.number)} ${e.name}`}>
                    <span className="episode__media">
                      {e.stillPath ? <img className="episode__still" src={tmdbImage(e.stillPath, 'w300') ?? ''} alt="" loading="lazy" /> : <span className="episode__still episode__still--empty" />}
                      {st.percent !== null && <span className="episode__progress"><span style={{ width: `${st.percent}%` }} /></span>}
                    </span>
                    <span className="episode__text">
                      <strong>{e.number}. {e.name}{st.watched && <span className="episode__check" aria-label="watched"> ✓</span>}</strong>
                      <span className="muted">{[e.airDate, e.runtime ? formatRuntime(e.runtime) : null, e.sizeBytes ? formatBytes(e.sizeBytes) : null, st.available ? null : 'Not available'].filter(Boolean).join(' · ')}</span>
                      {e.overview && <span className="episode__overview">{e.overview}</span>}
                    </span>
                  </button>
                  <div className="episode__actions">
                    {st.available && <button className="btn btn--small" onClick={() => setVersionsFor(versionsFor === e.number ? null : e.number)}>Versions</button>}
                    <button className="btn btn--small" onClick={() => toggleWatched(e.number, !st.watched)}>{st.watched ? 'Unwatch' : 'Mark watched'}</button>
                  </div>
                  {versionsFor === e.number && <EpisodeVersions showId={id} season={season.number} number={e.number} />}
                </li>
              )
            })}
          </ol>
        )}
      </div>
      {trailerOpen && s.trailerKey && <TrailerModal youtubeKey={s.trailerKey} title={s.title} onClose={() => { setTrailerOpen(false); trailerBtn.current?.focus() }} />}
    </main>
  )
}
