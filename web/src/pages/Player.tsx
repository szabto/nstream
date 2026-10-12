import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import Hls from 'hls.js'
import { ApiError, api } from '../api.ts'
import type { PlaybackStatus, ReleaseGroup, SessionInfo } from '../api.ts'
import { apiUrl } from '../apiBase.ts'
import { formatSpeed } from '../format.ts'
import { keyAction } from '../nav/tvKeys.ts'
import { Controls } from '../player/Controls.tsx'
import type { Panel } from '../player/Controls.tsx'
import { playerArrowAction, playerBackAction, shouldBlurOnHide } from '../player/keys.ts'
import { SubtitleFeeder } from '../player/subtitles.ts'

const HLS_CONFIG = {
  maxBufferLength: 60,
  backBufferLength: 30,
  fragLoadPolicy: {
    default: {
      maxTimeToFirstByteMs: 120_000,
      maxLoadTimeMs: 180_000,
      timeoutRetry: { maxNumRetry: 3, retryDelayMs: 0, maxRetryDelayMs: 0 },
      errorRetry: { maxNumRetry: 5, retryDelayMs: 1000, maxRetryDelayMs: 8000 },
    },
  },
}

type StartOpts = { torrentId: string; audioIndex?: number | null; subtitleId?: string | null; startAt?: number }

export function Player() {
  const tmdbId = Number(useParams().id)
  const [params] = useSearchParams()
  const torrentParam = params.get('torrent') ?? ''
  const tParam = params.get('t')
  const navigate = useNavigate()

  const shellRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const hlsRef = useRef<Hls | null>(null)
  const sessionRef = useRef<SessionInfo | null>(null)
  const feederRef = useRef<SubtitleFeeder | null>(null)
  const textTrackRef = useRef<TextTrack | null>(null)
  const startEpoch = useRef(0)

  const [session, setSession] = useState<SessionInfo | null>(null)
  const [status, setStatus] = useState<PlaybackStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [buffering, setBuffering] = useState(true)
  const [bufferingSince, setBufferingSince] = useState<number | null>(Date.now())
  const [subtitleId, setSubtitleId] = useState<string | null>(null)
  const [releases, setReleases] = useState<ReleaseGroup[]>([])
  const [title, setTitle] = useState('')
  const [panel, setPanel] = useState<Panel>(null)
  const [controlsVisible, setControlsVisible] = useState(true)
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Read by the hide-timer callback below, which fires asynchronously and must see whichever
  // panel is open *then*, not whatever `panel` happened to be when the timer was scheduled.
  const panelRef = useRef<Panel>(null)
  panelRef.current = panel

  const report = useCallback(() => {
    const v = videoRef.current
    const s = sessionRef.current
    if (v && s && v.currentTime > 0) void api.reportProgress(s.sessionId, v.currentTime, s.duration).catch(() => {})
  }, [])

  const attach = useCallback((s: SessionInfo) => {
    const video = videoRef.current!
    hlsRef.current?.destroy()
    hlsRef.current = null
    if (Hls.isSupported()) {
      const hls = new Hls({ ...HLS_CONFIG, startPosition: s.startAt })
      hls.on(Hls.Events.MANIFEST_PARSED, () => void video.play().catch(() => {}))
      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (!data.fatal) return
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError()
        else if (data.response?.code === 404) setError('The playback session ended. Press Resume to continue.')
        else setError('Playback failed — the torrent may have no peers. Try another version.')
      })
      hls.loadSource(apiUrl(s.playlistUrl))
      hls.attachMedia(video)
      hlsRef.current = hls
    } else {
      video.src = apiUrl(s.playlistUrl)
      video.addEventListener('loadedmetadata', () => { video.currentTime = s.startAt; void video.play().catch(() => {}) }, { once: true })
    }
  }, [])

  const start = useCallback(async (opts: StartOpts) => {
    // StrictMode (and rapid quality/audio/subtitle switches) can fire start() more than once
    // concurrently. Tag each call with an epoch so a stale response — resolving after a newer
    // start has already superseded it — is discarded instead of clobbering state. The server
    // serializes starts and ends the superseded session itself, so there's nothing to clean up here.
    const epoch = ++startEpoch.current
    setError(null)
    setBuffering(true)
    setBufferingSince(Date.now())
    try {
      const s = await api.startSession({ tmdbId, ...opts })
      if (epoch !== startEpoch.current) return
      sessionRef.current = s
      setSession(s)
      setSubtitleId((cur) => s.burnedSubtitleId ?? (cur && s.subtitles.some((t) => t.id === cur && t.kind === 'text') ? cur : null))
      attach(s)
    } catch (e) {
      if (epoch !== startEpoch.current) return
      setError(e instanceof ApiError ? e.message : String(e))
    }
  }, [tmdbId, attach])

  // (Re)start whenever the release or explicit start time in the URL changes.
  useEffect(() => {
    report()
    void start({ torrentId: torrentParam, startAt: tParam !== null ? Number(tParam) : undefined })
  }, [torrentParam, tParam, start, report])

  useEffect(() => {
    api.movie(tmdbId).then((p) => { setReleases(p.releases.groups); setTitle(p.movie.title) }).catch(() => {})
  }, [tmdbId])

  // Leave: save progress, stop the server session.
  useEffect(() => () => {
    report()
    hlsRef.current?.destroy()
    feederRef.current?.stop()
    if (sessionRef.current) api.endSession(sessionRef.current.sessionId)
  }, [report])

  // Progress every 10 s + on pause; buffering state from media events.
  useEffect(() => {
    const v = videoRef.current!
    const onWaiting = () => { setBuffering(true); setBufferingSince(Date.now()) }
    const onPlaying = () => { setBuffering(false); setBufferingSince(null) }
    v.addEventListener('waiting', onWaiting)
    v.addEventListener('playing', onPlaying)
    v.addEventListener('pause', report)
    const t = setInterval(() => { if (!v.paused) report() }, 10_000)
    return () => {
      v.removeEventListener('waiting', onWaiting)
      v.removeEventListener('playing', onPlaying)
      v.removeEventListener('pause', report)
      clearInterval(t)
    }
  }, [report])

  // Status polling (also keeps the server session alive while the page is open).
  useEffect(() => {
    if (!session) return
    const poll = () => api.sessionStatus(session.sessionId).then(setStatus).catch(() => {})
    poll()
    const t = setInterval(poll, 2000)
    return () => clearInterval(t)
  }, [session])

  // Client-side text subtitles.
  useEffect(() => {
    feederRef.current?.stop()
    feederRef.current = null
    const track = session?.subtitles.find((t) => t.id === subtitleId)
    if (!session || !track || track.kind !== 'text') return
    if (!textTrackRef.current) textTrackRef.current = videoRef.current!.addTextTrack('subtitles', 'Subtitles', '')
    const feeder = new SubtitleFeeder(textTrackRef.current, apiUrl(`/stream/${session.sessionId}/subs/${track.id}.vtt`), { poll: !track.external })
    feeder.start()
    feederRef.current = feeder
    return () => feeder.stop()
  }, [session, subtitleId])

  const now = () => videoRef.current?.currentTime ?? 0

  const onAudio = (audioIndex: number) => {
    if (!session || audioIndex === session.audioIndex) return
    void start({ torrentId: session.torrentId, audioIndex, subtitleId: session.burnedSubtitleId, startAt: now() })
  }

  const onSubtitle = (id: string | null) => {
    if (!session) return
    const track = session.subtitles.find((t) => t.id === id)
    const needsBurn = track?.kind === 'image'
    if (needsBurn || session.burnedSubtitleId) {
      // switching to/from a burned-in track needs a new encode
      void start({ torrentId: session.torrentId, audioIndex: session.audioIndex, subtitleId: needsBurn ? id : null, startAt: now() })
    }
    setSubtitleId(id)
  }

  const onQuality = (torrentId: string) => {
    if (!session || torrentId === session.torrentId) return
    navigate(`/watch/${tmdbId}?torrent=${torrentId}&t=${Math.floor(now())}`, { replace: true })
  }

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen()
    else void shellRef.current?.requestFullscreen()
  }

  const back = () => navigate(`/movie/${tmdbId}`)

  const focusPlayPause = () => shellRef.current?.querySelector<HTMLElement>('[data-play-pause]')?.focus()

  const poke = () => {
    setControlsVisible(true)
    if (hideTimer.current) clearTimeout(hideTimer.current)
    hideTimer.current = setTimeout(() => {
      // Never hide (or blur out of) the controls while a panel is open — the controls bar
      // (which wraps any open panel) stays visibly shown regardless, so hiding here would just
      // desync `controlsVisible` from reality, and blurring would drop focus out from under
      // someone still browsing the panel with the remote.
      if (panelRef.current) return
      setControlsVisible(false)
      // Once the controls auto-hide, drop focus out of them so the next Left/Right seeks again
      // instead of being swallowed by spatial navigation inside a now-invisible controls bar.
      const active = document.activeElement as HTMLElement | null
      if (shouldBlurOnHide(!!active?.closest('.controls'), !!panelRef.current)) active?.blur()
    }, 3000)
  }

  // Hides the controls immediately and unconditionally blurs whatever had focus (e.g. the seek
  // bar), so the next Up/Down/Left/Right starts clean instead of being swallowed by spatial nav
  // inside a now-invisible controls bar. Used by Back (see playerBackAction) and by Up on the
  // seek bar (see playerArrowAction) — both ways a user "backs out" of the controls.
  const hideControls = () => {
    if (hideTimer.current) clearTimeout(hideTimer.current)
    setControlsVisible(false)
    ;(document.activeElement as HTMLElement | null)?.blur()
  }

  // Capture phase: must run before the app-level global Back handler (see App.tsx) and before
  // useSpatialNav's window listener (nav/useSpatialNav.ts), both of which only act on a key this
  // handler did NOT already consume via preventDefault — e.g. because it closed an open panel,
  // or because it seeked/opened the controls (see player/keys.ts for the seek-vs-spatial-nav
  // decision). The handler body lives in a ref, reassigned every render so it always closes
  // over the latest state (panel, etc.), while the actual addEventListener/removeEventListener
  // below only runs once — attaching/detaching the real DOM listener on every render was
  // needlessly expensive and not what we want here.
  const onKeyRef = useRef<(e: KeyboardEvent) => void>(() => {})
  onKeyRef.current = (e: KeyboardEvent) => {
    // Any key seen while the player is mounted counts as activity, including arrows that end up
    // left entirely to spatial navigation below (e.g. browsing a panel with the remote) — so
    // active use never trips the controls' auto-hide timer.
    poke()

    const v = videoRef.current
    if (!v) return
    const action = keyAction(e)

    if (action === 'back') {
      const backAction = playerBackAction(!!panel, controlsVisible)
      if (backAction === 'close-panel') { setPanel(null); e.preventDefault(); return }
      if (document.fullscreenElement) { void document.exitFullscreen(); e.preventDefault(); return }
      if (backAction === 'hide-controls') { hideControls(); e.preventDefault(); return }
      return // exit: let the app-level handler take it from here (history back, or exit on Tizen)
    }

    // Arrow keys are checked before the "any INPUT swallows this key" guard below, because Up
    // on the seek bar (an <input type="range">) must still hide the controls instead of being
    // silently absorbed by it — see playerArrowAction's onSeekBar param.
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      const activeEl = document.activeElement as HTMLElement | null
      const focusInControls = !!activeEl?.closest('.controls')
      const onSeekBar = !!activeEl?.hasAttribute('data-seek')
      const arrow = playerArrowAction(e.key, focusInControls, onSeekBar)
      if (arrow === 'seek-back') { e.preventDefault(); e.stopPropagation(); v.currentTime = Math.max(0, v.currentTime - 10) }
      else if (arrow === 'seek-fwd') { e.preventDefault(); e.stopPropagation(); v.currentTime = v.currentTime + 10 }
      else if (arrow === 'show-controls') { e.preventDefault(); e.stopPropagation(); focusPlayPause() }
      else if (arrow === 'hide-controls') { e.preventDefault(); e.stopPropagation(); hideControls() }
      // arrow === null: leave the event alone entirely — either native input behaviour (Left/
      // Right scrubbing a range) or useSpatialNav moving focus between controls/panel items.
      return
    }

    if ((e.target as HTMLElement).tagName === 'INPUT') return

    if (action) {
      e.preventDefault()
      if (action === 'playpause') { if (v.paused) void v.play(); else v.pause() }
      else if (action === 'play') void v.play()
      else if (action === 'pause') v.pause()
      else if (action === 'stop') back()
      else if (action === 'ff') v.currentTime = v.currentTime + 10
      else if (action === 'rew') v.currentTime = Math.max(0, v.currentTime - 10)
      else if (action === 'red') setPanel((cur) => (cur === 'tracks' ? null : 'tracks'))
      else if (action === 'green') setPanel((cur) => (cur === 'quality' ? null : 'quality'))
      return
    }

    if (e.key === ' ') { e.preventDefault(); if (v.paused) void v.play(); else v.pause() }
    else if (e.key === 'f') toggleFullscreen()
    else if (e.key === 'm') v.muted = !v.muted
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => onKeyRef.current(e)
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  const stalledNoPeers = buffering && bufferingSince !== null && Date.now() - bufferingSince > 30_000 && (status?.peers ?? 0) === 0

  return (
    <div className={`player ${controlsVisible ? '' : 'player--idle'}`} ref={shellRef} onMouseMove={poke}
      onClick={() => { const v = videoRef.current; if (v) { if (v.paused) void v.play(); else v.pause() } }}>
      <video ref={videoRef} className="player__video" playsInline />

      {buffering && !error && (
        <div className="player__buffer">
          <div className="spinner" />
          {status && (
            <p>
              {status.peers} peers · {formatSpeed(status.downloadSpeed)} · {(status.progress * 100).toFixed(1)}% downloaded
              {status.encoding ? '' : ' · preparing'}
            </p>
          )}
          {stalledNoPeers && <button className="btn" onClick={(e) => { e.stopPropagation(); back() }}>No peers yet — choose another version</button>}
        </div>
      )}

      {error && (
        <div className="player__error" onClick={(e) => e.stopPropagation()}>
          <p>{error}</p>
          <div className="hero__actions">
            {session && <button className="btn btn--primary" onClick={() => void start({ torrentId: session.torrentId, audioIndex: session.audioIndex, subtitleId: session.burnedSubtitleId, startAt: now() })}>Resume</button>}
            <button className="btn" onClick={back}>Choose another version</button>
          </div>
        </div>
      )}

      {session && (
        <Controls
          videoRef={videoRef}
          duration={session.duration}
          title={title}
          visible={controlsVisible}
          releases={releases}
          torrentId={session.torrentId}
          audio={session.audio}
          audioIndex={session.audioIndex}
          subtitles={session.subtitles}
          subtitleId={subtitleId}
          panel={panel}
          onPanelChange={setPanel}
          onBack={back}
          onFullscreen={toggleFullscreen}
          onQuality={onQuality}
          onAudio={onAudio}
          onSubtitle={onSubtitle}
        />
      )}
    </div>
  )
}
