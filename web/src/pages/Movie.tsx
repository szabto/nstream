import { useEffect, useRef, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import { api } from '../api.ts'
import type { MoviePage, ReleasesPayload } from '../api.ts'
import { Ambient } from '../components/Ambient.tsx'
import { DownloadButton } from '../components/DownloadButton.tsx'
import { ReleasePicker } from '../components/ReleasePicker.tsx'
import { TrailerModal } from '../components/TrailerModal.tsx'
import { ImdbBadge } from '../components/ImdbBadge.tsx'
import { formatClock, formatRuntime } from '../format.ts'
import { useAutoFocus } from '../nav/useAutoFocus.ts'

const hasRelease = (r: ReleasesPayload, id: string | null) => !!id && r.groups.some((g) => g.releases.some((x) => x.torrentId === id))

export function Movie() {
  const tmdbId = Number(useParams().id)
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const [page, setPage] = useState<MoviePage | null>(null)
  const [releases, setReleases] = useState<ReleasesPayload | null>(null)
  const [checking, setChecking] = useState(true)
  const [selected, setSelected] = useState<string | null>(null)
  // "Download & seed this one": starts from the default storage mode in settings.
  const [seed, setSeed] = useState<boolean | null>(null)
  const userPicked = useRef(false)
  const [trailerOpen, setTrailerOpen] = useState(false)
  const trailerBtn = useRef<HTMLButtonElement>(null)
  const closeTrailer = () => {
    setTrailerOpen(false)
    trailerBtn.current?.focus()
  }

  useEffect(() => {
    api.settings().then((s) => setSeed((cur) => cur ?? s.storageMode === 'full')).catch(() => {})
  }, [])

  useEffect(() => {
    let cancelled = false
    userPicked.current = false
    setPage(null)
    setReleases(null)
    setChecking(true)
    api.movie(tmdbId).then((p) => {
      if (cancelled) return
      setPage(p)
      setReleases((cur) => cur ?? p.releases)
      setSelected((cur) => cur ?? p.releases.defaultTorrentId)
    }).catch(() => {})
    api.refreshReleases(tmdbId).then((r) => {
      if (cancelled) return
      setReleases(r)
      setSelected((cur) => (userPicked.current && hasRelease(r, cur) ? cur : r.defaultTorrentId))
    }).catch(() => {}).finally(() => { if (!cancelled) setChecking(false) })
    return () => { cancelled = true }
  }, [tmdbId])

  const storageQuery = seed === null ? '' : `&storage=${seed ? 'full' : 'rolling'}`
  const play = (fromStart = false) => {
    if (selected) navigate(`/watch/${tmdbId}?torrent=${selected}${fromStart ? '&t=0' : ''}${storageQuery}`)
  }

  useEffect(() => {
    if (params.get('play') === '1' && !checking && selected) navigate(`/watch/${tmdbId}?torrent=${selected}${storageQuery}`, { replace: true })
  }, [params, checking, selected, tmdbId, navigate, storageQuery])

  useAutoFocus([page, selected])

  if (!page) return <main className="page"><div className="skeleton-row" /></main>
  const m = page.movie
  const prog = page.progress
  const canResume = prog && !prog.watched && prog.position > 60
  const available = releases?.groups.some((g) => g.releases.some((r) => r.seeders > 0)) ?? false

  const toggleWatched = async () => {
    const p = await api.setWatched(tmdbId, !(prog?.watched ?? false))
    setPage((cur) => (cur ? { ...cur, progress: p } : cur))
  }

  return (
    <main className="movie">
      <Ambient movie={m} />
      <section className="movie__hero">
        <div className="hero__shade" />
        <div className="movie__head">
          <h1>{m.title}</h1>
          {m.originalTitle !== m.title && <p className="muted">{m.originalTitle}</p>}
          <p className="movie__facts">
            <ImdbBadge imdb={page.imdb} tmdbRating={m.rating} size="large" />
            <span>{m.year}</span>
            <span>{formatRuntime(m.runtime)}</span>
            {!checking && <span className={available ? 'badge badge--ok' : 'badge'}>{available ? 'Available' : 'Not available'}</span>}
            {prog?.watched && <span className="badge badge--ok">✓ Watched</span>}
          </p>
          <div className="hero__actions">
            <button className="btn btn--primary" data-autofocus disabled={!selected} onClick={() => play(false)}>
              ▶ {canResume ? `Resume ${formatClock(prog!.position)}` : 'Play'}
            </button>
            {canResume && <button className="btn" disabled={!selected} onClick={() => play(true)}>↺ From start</button>}
            <button className="btn" onClick={toggleWatched}>{prog?.watched ? 'Mark unwatched' : 'Mark watched'}</button>
            {/* A button, not a checkbox: the TV remote's OK (Enter) does not toggle checkboxes. */}
            <button className={seed ? 'btn btn--on' : 'btn'} aria-pressed={seed ?? false} disabled={seed === null}
              title="Download the whole movie to the disk cache and keep seeding it, instead of streaming it through the memory window"
              onClick={() => setSeed((v) => !v)}>
              {seed ? '✓ ' : ''}Download &amp; seed this one
            </button>
            <DownloadButton key={tmdbId} tmdbId={tmdbId} torrentId={selected} initial={page.download} />
            {m.trailerKey && <button ref={trailerBtn} className="btn" onClick={() => setTrailerOpen(true)}>Trailer</button>}
          </div>
        </div>
      </section>

      <div className="movie__body">
        <div className="movie__info">
          <p className="movie__overview">{m.overview}</p>
          <p className="muted">{m.genres.map((g) => g.name).join(' · ')}</p>
          {m.cast.length > 0 && <p className="muted">Cast: {m.cast.slice(0, 8).map((c) => c.name).join(', ')}</p>}
        </div>
        <div className="movie__releases">
          <h2>Versions on nCore</h2>
          {releases?.error === 'refresh_failed' && <p className="warn">Couldn't reach nCore — showing cached results.</p>}
          {releases && (
            <ReleasePicker groups={releases.groups} selectedId={selected} checking={checking}
              onSelect={(id) => { userPicked.current = true; setSelected(id) }} />
          )}
        </div>
      </div>
      {trailerOpen && m.trailerKey && <TrailerModal youtubeKey={m.trailerKey} title={m.title} onClose={closeTrailer} />}
    </main>
  )
}
