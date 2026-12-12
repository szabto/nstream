import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import Hls from 'hls.js'
import { ApiError, api } from '../api.ts'
import type { Availability, NextEpisode, PlaybackStatus, ReleaseGroup, SessionInfo, StorageMode, SubtitleTrack } from '../api.ts'
import { apiUrl, isTizen } from '../apiBase.ts'
import { formatSpeed } from '../format.ts'
import { keyAction } from '../nav/tvKeys.ts'
import { Controls } from '../player/Controls.tsx'
import type { Panel } from '../player/Controls.tsx'
import { AvPlayError, createAvPlayer, getAvPlay } from '../player/avplay.ts'
import type { AvPlayer, AvTrack } from '../player/avplay.ts'
import { detectCaps } from '../player/caps.ts'
import { playerArrowAction, playerBackAction, shouldBlurOnHide } from '../player/keys.ts'
import { subtitleLabel } from '../player/labels.ts'
import { avMedia, videoMedia } from '../player/media.ts'
import type { MediaControl } from '../player/media.ts'
import { avAudioIndex, avTextIndex } from '../player/nativeTracks.ts'
import { leaveSession } from '../player/sessionFlow.ts'
import { backUrl, episodeTitle, playerTarget, sessionPlaysTarget, watchUrl } from '../player/target.ts'
import { NextEpisodeCard } from '../player/NextEpisodeCard.tsx'
import { StatsPanel } from '../player/StatsPanel.tsx'
import { statsVisible } from '../player/stats.ts'
import { CueList, SubtitleFeeder } from '../player/subtitles.ts'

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

/** What AVPlay is actually playing once open() succeeded (null while opening / on hls.js). */
interface NativePlayback {
  /** The original file (track switches happen inside AVPlay) vs. an HLS playlist. */
  direct: boolean
  tracks: { audio: AvTrack[]; text: AvTrack[] }
  /** Set when the original file failed and the session's HLS fallback is playing instead. */
  fallbackReason: string | null
}

/** Samsung AVPlay is present only in the Tizen app build (webapis.js). */
const HAS_AVPLAY = getAvPlay() !== null

/** Samsung TV app (body.tv): no on-screen back/volume/fullscreen; the stats panel follows the controls. */
const TV = isTizen()

/** Browser: the `i` key's stats-panel toggle, remembered per device. */
const STATS_KEY = 'nstream.playerStats'
function loadStatsPref(): boolean {
  try {
    return localStorage.getItem(STATS_KEY) === '1'
  } catch {
    return false
  }
}
function saveStatsPref(on: boolean): void {
  try {
    localStorage.setItem(STATS_KEY, on ? '1' : '0')
  } catch {
    /* storage unavailable: the toggle just isn't remembered */
  }
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const isAborted = (e: unknown): boolean => e instanceof AvPlayError && e.aborted

export function Player() {
  const routeParams = useParams()
  // Keyed by the param values, not the params object (a new object every render).
  const target = useMemo(() => playerTarget(routeParams), [routeParams.id, routeParams.showId, routeParams.season, routeParams.episode])
  /** The TMDB id the session carries: the movie, or the show (TV id) of an episode. */
  const tmdbId = target.kind === 'movie' ? target.tmdbId : target.showId
  const epSeason = target.kind === 'episode' ? target.season : null
  const epNumber = target.kind === 'episode' ? target.number : null
  const [params] = useSearchParams()
  const torrentParam = params.get('torrent') ?? ''
  const tParam = params.get('t')
  // "Download & seed this one" from the movie page; absent → the server's default storage mode.
  const storageParam = params.get('storage')
  const storageRef = useRef<StorageMode | undefined>(undefined)
  storageRef.current = storageParam === 'full' || storageParam === 'rolling' ? storageParam : undefined
  const navigate = useNavigate()

  const shellRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const hlsRef = useRef<Hls | null>(null)
  const sessionRef = useRef<SessionInfo | null>(null)
  const feederRef = useRef<SubtitleFeeder | null>(null)
  const textTrackRef = useRef<TextTrack | null>(null)
  const startEpoch = useRef(0)
  // Samsung AVPlay (Tizen only): one wrapper for the page's lifetime over the global webapis.avplay.
  const avObjRef = useRef<HTMLObjectElement>(null)
  const avRef = useRef<AvPlayer | null>(null)
  const avMediaRef = useRef<MediaControl | null>(null)
  const videoMediaRef = useRef<MediaControl | null>(null)
  const mediaRef = useRef<MediaControl | null>(null)
  const cueListRef = useRef(new CueList())
  // AVPlay delivers embedded-subtitle cues as events with a duration; only shown while one is selected.
  const nativeSubRef = useRef(false)
  const nativeSubTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // "Force transcode" sticks for this release until undone, so track switches / Resume keep it.
  const forcedRef = useRef(false)

  const [session, setSession] = useState<SessionInfo | null>(null)
  const [status, setStatus] = useState<PlaybackStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [buffering, setBuffering] = useState(true)
  const [bufferingSince, setBufferingSince] = useState<number | null>(Date.now())
  const [subtitleId, setSubtitleId] = useState<string | null>(null)
  /** The session's subtitle tracks, plus any downloaded during playback. */
  const [subs, setSubs] = useState<SubtitleTrack[]>([])
  const [releases, setReleases] = useState<ReleaseGroup[]>([])
  const [title, setTitle] = useState('')
  const [year, setYear] = useState<number | null>(null)
  const [availability, setAvailability] = useState<Availability | null>(null)
  const [statsOn, setStatsOn] = useState(loadStatsPref)
  const [panel, setPanel] = useState<Panel>(null)
  const [media, setMedia] = useState<MediaControl | null>(null)
  const [engine, setEngine] = useState<'hls' | 'avplay'>('hls')
  const [native, setNative] = useState<NativePlayback | null>(null)
  const [audioIndex, setAudioIndex] = useState<number | null>(null)
  const [forced, setForced] = useState(false)
  const [subText, setSubText] = useState('')
  const [notice, setNotice] = useState<string | null>(null)
  /** The last start was refused by the server's transcode limit: what was asked (to retry without transcoding). */
  const [limitHit, setLimitHit] = useState<{ opts: StartOpts; forced: boolean } | null>(null)
  const [controlsVisible, setControlsVisible] = useState(true)
  // Episodes: the next one (undefined: resolving, null: none) and the end card's state.
  const [nextEp, setNextEp] = useState<NextEpisode | null | undefined>(undefined)
  const [endDismissed, setEndDismissed] = useState(false)
  const endCardRef = useRef(false)
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Read by the hide-timer callback below, which fires asynchronously and must see whichever
  // panel is open *then*, not whatever `panel` happened to be when the timer was scheduled.
  const panelRef = useRef<Panel>(null)
  panelRef.current = panel

  // Dedupes back-to-back reports of the same position (e.g. a <video> fires pause then ended).
  const lastReport = useRef<{ sessionId: string; t: number; at: number } | null>(null)
  const report = useCallback((final = false): Promise<unknown> => {
    const t = mediaRef.current?.time() ?? 0
    const s = sessionRef.current
    if (!s || t <= 0) return Promise.resolve()
    const last = lastReport.current
    const at = Date.now()
    if (last && last.sessionId === s.sessionId && Math.abs(last.t - t) < 0.5 && at - last.at < 2000) return Promise.resolve()
    lastReport.current = { sessionId: s.sessionId, t, at }
    return api.reportProgress(s.sessionId, t, s.duration, final).catch(() => {})
  }, [])

  const setActiveMedia = (m: MediaControl) => {
    mediaRef.current = m
    setMedia(m)
  }

  /** Lazily creates the AVPlay wrapper (and its media adapter) the first time it's needed. */
  const avPlayer = (): AvPlayer => {
    if (avRef.current) return avRef.current
    const p = createAvPlayer(avObjRef.current)
    // Only errors of the stream that is playing now reach here (the wrapper drops stale ones and
    // those raised while open() is in flight — attachNative handles open failures itself).
    p.onError((msg) => setError(msg))
    p.onSubtitle((text, ms) => {
      if (!nativeSubRef.current) return
      if (nativeSubTimer.current) clearTimeout(nativeSubTimer.current)
      setSubText(text ?? '')
      if (text && ms > 0) nativeSubTimer.current = setTimeout(() => setSubText(''), ms)
    })
    avRef.current = p
    avMediaRef.current = avMedia(p, { onSeekError: (msg) => setNotice(msg) })
    return p
  }

  /** Plays `s` through Samsung AVPlay: the original file in direct mode, else the HLS playlist. */
  const attachNative = (s: SessionInfo, epoch: number) => {
    const video = videoRef.current!
    if (video.getAttribute('src')) { video.removeAttribute('src'); video.load() }
    let p: AvPlayer
    try {
      p = avPlayer()
    } catch (e) {
      setError(errorText(e))
      return
    }
    setEngine('avplay')
    setNative(null)
    setActiveMedia(avMediaRef.current!)
    const hls = { startAt: s.startAt, timeOffset: s.hlsTimeOffset }
    void (async () => {
      let direct = s.mode === 'direct' && s.directUrl !== null
      let fallbackReason: string | null = null
      try {
        if (direct) {
          try {
            await p.open(apiUrl(s.directUrl!), { startAt: s.startAt })
          } catch (e) {
            if (isAborted(e) || epoch !== startEpoch.current) return
            // The TV refused the original file: the session's HLS playlist (remux/transcode) is the fallback.
            direct = false
            fallbackReason = `The TV could not play the original file (${errorText(e)}); playing a converted stream instead`
            await p.open(apiUrl(s.playlistUrl), hls)
          }
        } else {
          await p.open(apiUrl(s.playlistUrl), hls)
        }
        if (epoch !== startEpoch.current) return
        const tracks = p.tracks()
        if (direct && s.audioIndex !== null) {
          // AVPlay starts on the file's default audio track; the server picked one by language.
          const avIndex = avAudioIndex(s.audio, s.audioIndex, tracks.audio)
          if (avIndex === null) setNotice('Could not match the audio tracks on the TV — playing the file\'s default track')
          else {
            try { p.selectAudio(avIndex) } catch (e) { setNotice(errorText(e)) }
          }
        }
        setError(null)
        setBuffering(false)
        setBufferingSince(null)
        setNative({ direct, tracks, fallbackReason })
        if (fallbackReason) setNotice(fallbackReason)
      } catch (e) {
        if (isAborted(e) || epoch !== startEpoch.current) return
        setError(errorText(e))
      }
    })()
  }

  const attach = (s: SessionInfo, epoch: number) => {
    const video = videoRef.current!
    hlsRef.current?.destroy()
    hlsRef.current = null
    if (HAS_AVPLAY && (s.mode === 'direct' || s.mode === 'remux')) {
      attachNative(s, epoch)
      return
    }
    avRef.current?.close()
    setEngine('hls')
    setNative(null)
    if (!videoMediaRef.current) videoMediaRef.current = videoMedia(video)
    setActiveMedia(videoMediaRef.current)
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
  }
  // attach() only touches refs and state setters; the latest closure is always fine to call.
  const attachRef = useRef(attach)
  attachRef.current = attach

  const start = useCallback(async (opts: StartOpts) => {
    // StrictMode (and rapid quality/audio/subtitle switches) can fire start() more than once
    // concurrently. Tag each call with an epoch so a stale response — resolving after a newer
    // start has already superseded it — is discarded instead of clobbering state. The server
    // serializes starts and ends the superseded session itself, so there's nothing to clean up here.
    const epoch = ++startEpoch.current
    // The server ends the current session as soon as the new one starts; stop the native player
    // now so the old stream can't fail (connection lost) over the new one. hls.js is swapped in attach().
    avRef.current?.close()
    setError(null)
    setLimitHit(null)
    setBuffering(true)
    setBufferingSince(Date.now())
    try {
      const storageMode = storageRef.current
      const episode = epSeason !== null && epNumber !== null ? { episode: { season: epSeason, number: epNumber } } : {}
      const s = await api.startSession({ tmdbId, ...episode, ...opts, caps: detectCaps(), forceTranscode: forcedRef.current, ...(storageMode ? { storageMode } : {}) })
      if (epoch !== startEpoch.current) return
      sessionRef.current = s
      setSession(s)
      setSubs(s.subtitles)
      setAudioIndex(s.audioIndex)
      setSubtitleId((cur) => s.burnedSubtitleId ?? (cur && s.subtitles.some((t) => t.id === cur && t.kind === 'text') ? cur : null))
      attachRef.current(s, epoch)
    } catch (e) {
      if (epoch !== startEpoch.current) return
      // Too many viewers transcoding at once: the original quality (direct/remux) may still play.
      if (e instanceof ApiError && e.code === 'transcode_limit') setLimitHit({ opts, forced: forcedRef.current })
      setError(e instanceof ApiError ? e.message : String(e))
    }
  }, [tmdbId, epSeason, epNumber])

  // (Re)start whenever the release or explicit start time in the URL changes. An episode link
  // without a release waits: the metadata effect below replaces the URL with its default version.
  useEffect(() => {
    if (!torrentParam) return
    report()
    forcedRef.current = false
    setForced(false)
    void start({ torrentId: torrentParam, startAt: tParam !== null ? Number(tParam) : undefined })
  }, [torrentParam, tParam, start, report])

  // Metadata once per movie / episode — not again on a quality switch (only `?torrent` changes).
  const torrentParamRef = useRef(torrentParam)
  torrentParamRef.current = torrentParam
  const tParamRef = useRef(tParam)
  tParamRef.current = tParam
  useEffect(() => {
    let cancelled = false
    if (target.kind === 'movie') {
      api.movie(target.tmdbId).then((p) => {
        if (cancelled) return
        setReleases(p.releases.groups)
        setTitle(p.movie.title)
        setYear(p.movie.year)
        setAvailability(p.availability)
      }).catch(() => {})
    } else {
      const { showId, season, number } = target
      Promise.all([api.show(showId), api.episodeReleases(showId, season, number)]).then(([show, rel]) => {
        if (cancelled) return
        setTitle(episodeTitle(show.show.title, season, number, rel.episodeName))
        setYear(null)
        setReleases(rel.groups)
        if (!torrentParamRef.current) {
          const t = tParamRef.current
          if (rel.defaultTorrentId) navigate(watchUrl(target, rel.defaultTorrentId, t !== null ? Number(t) : undefined), { replace: true })
          else setError('No seeded version of this episode on nCore right now.')
        }
        // With a release already playing, a metadata failure only costs the title / Quality list:
        // it must not cover a working video with the error screen.
      }).catch((e: unknown) => { if (!cancelled && !torrentParamRef.current) setError(errorText(e)) })
    }
    return () => { cancelled = true }
  }, [target, navigate])

  // A new episode: resolve its next one again, and the end card starts fresh.
  useEffect(() => { setNextEp(undefined); setEndDismissed(false) }, [target])
  // Only once the target episode's own session plays (its torrent decides "same pack").
  const sessionTorrent = session && sessionPlaysTarget(session, target) ? session.torrentId : undefined
  useEffect(() => {
    if (target.kind !== 'episode' || !sessionTorrent) return
    let cancelled = false
    api.nextEpisode(target.showId, target.season, target.number, sessionTorrent)
      .then((r) => { if (!cancelled) setNextEp(r.next) }, () => { if (!cancelled) setNextEp(null) })
    return () => { cancelled = true }
  }, [target, sessionTorrent])
  const playNext = useCallback(() => {
    if (target.kind !== 'episode' || !nextEp) return
    navigate(watchUrl({ kind: 'episode', showId: target.showId, season: nextEp.season, number: nextEp.number }, nextEp.torrentId), { replace: true })
  }, [target, nextEp, navigate])
  const backToShow = useCallback(() => navigate(backUrl(target)), [target, navigate])
  const onEndCardVisible = useCallback((v: boolean) => { endCardRef.current = v }, [])

  // Leave: save progress, stop the server session.
  useEffect(() => () => {
    // Read the position before the players are torn down; end the session only once it's saved.
    const finalReport = report(true)
    hlsRef.current?.destroy()
    feederRef.current?.stop()
    // AVPlay keeps decoding onto its video plane after the page moves on unless it is closed.
    avRef.current?.close()
    const s = sessionRef.current
    if (s) void leaveSession(() => finalReport, () => api.endSession(s.sessionId))
  }, [report])

  // Progress every 10 s + on pause/end; buffering state from media events.
  useEffect(() => {
    if (!media) return
    const off = media.subscribe((ev) => {
      if (ev === 'waiting') { setBuffering(true); setBufferingSince(Date.now()) }
      else if (ev === 'playing') { setBuffering(false); setBufferingSince(null) }
      else if (ev === 'pause' || ev === 'ended') report()
    })
    const t = setInterval(() => { if (!media.paused()) report() }, 10_000)
    return () => {
      off()
      clearInterval(t)
    }
  }, [media, report])

  // AVPlay draws below the web page: make the page transparent while it's the active engine.
  useEffect(() => {
    if (engine !== 'avplay') return
    const root = document.documentElement
    root.classList.add('avplay-active')
    // Samsung: suspend the native player while the app is hidden (Home / source switch), restore after.
    const onVisibility = () => {
      const p = avRef.current
      if (!p) return
      if (document.hidden) { report(); p.suspend() } else p.restore()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      root.classList.remove('avplay-active')
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [engine, report])

  // Transient, non-fatal messages (e.g. a native track switch that wasn't possible).
  useEffect(() => {
    if (!notice) return
    const t = setTimeout(() => setNotice(null), 8000)
    return () => clearTimeout(t)
  }, [notice])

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
    const track = subs.find((t) => t.id === subtitleId)
    if (engine === 'avplay') {
      const p = avRef.current
      // Wait for AVPlay to finish opening: whether it plays the file or a playlist decides the route.
      if (!session || !p || !native) return
      const silenceNative = () => { if (native.direct) { try { p.selectText(null) } catch { /* best effort */ } } }
      if (!track || track.kind !== 'text') { silenceNative(); return }
      if (native.direct && !track.external) {
        // Embedded text track inside the original file: AVPlay decodes it and emits cue events.
        const idx = avTextIndex(session.subtitles, track.id, native.tracks.text)
        if (idx === null) { setNotice('This subtitle cannot be shown with the original file — try Force transcode in Quality'); return }
        try {
          p.selectText(idx)
        } catch (e) {
          setNotice(errorText(e))
          return
        }
        nativeSubRef.current = true
        return () => {
          nativeSubRef.current = false
          if (nativeSubTimer.current) clearTimeout(nativeSubTimer.current)
          setSubText('')
          silenceNative()
        }
      }
      // External .srt/.vtt, or the remux playlist's WebVTT side output: a DOM overlay timed by AVPlay's clock.
      silenceNative()
      const list = cueListRef.current
      const feeder = new SubtitleFeeder(list, apiUrl(`/stream/${session.sessionId}/subs/${track.id}.vtt`), { poll: !track.external }, (c) => c)
      feeder.start()
      feederRef.current = feeder
      const tick = setInterval(() => setSubText(list.textAt(mediaRef.current?.time() ?? 0)), 200)
      return () => {
        feeder.stop()
        clearInterval(tick)
        setSubText('')
      }
    }
    if (!session || !track || track.kind !== 'text') return
    if (!textTrackRef.current) textTrackRef.current = videoRef.current!.addTextTrack('subtitles', 'Subtitles', '')
    const feeder = new SubtitleFeeder(textTrackRef.current, apiUrl(`/stream/${session.sessionId}/subs/${track.id}.vtt`), { poll: !track.external })
    feeder.start()
    feederRef.current = feeder
    return () => feeder.stop()
  }, [session, subtitleId, engine, native, subs])

  const now = () => mediaRef.current?.time() ?? 0

  const onAudio = (index: number) => {
    if (!session || index === audioIndex) return
    // Original file on AVPlay: switch inside the player when the TV decodes that track's codec.
    const track = session.audio.find((t) => t.index === index)
    const p = avRef.current
    if (engine === 'avplay' && native?.direct && p && track && detectCaps().audio.includes(track.codec)) {
      const avIndex = avAudioIndex(session.audio, index, native.tracks.audio)
      if (avIndex !== null) {
        try {
          p.selectAudio(avIndex)
          setAudioIndex(index)
          return
        } catch {
          /* fall back to a server restart below */
        }
      }
    }
    void start({ torrentId: session.torrentId, audioIndex: index, subtitleId: session.burnedSubtitleId, startAt: now() })
  }

  const onForceTranscode = (on: boolean) => {
    if (!session) return
    forcedRef.current = on
    setForced(on)
    void start({ torrentId: session.torrentId, audioIndex, subtitleId: session.burnedSubtitleId, startAt: now() })
  }

  const onSubtitle = (id: string | null) => {
    if (!session) return
    const track = subs.find((t) => t.id === id)
    const needsBurn = track?.kind === 'image'
    if (needsBurn || session.burnedSubtitleId) {
      // switching to/from a burned-in track needs a new encode
      void start({ torrentId: session.torrentId, audioIndex, subtitleId: needsBurn ? id : null, startAt: now() })
    }
    setSubtitleId(id)
  }

  const onQuality = (torrentId: string) => {
    if (!session || torrentId === session.torrentId) return
    navigate(watchUrl(target, torrentId, now(), storageRef.current), { replace: true })
  }

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen()
    else void shellRef.current?.requestFullscreen()
  }

  const back = () => navigate(backUrl(target))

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

    const m = mediaRef.current
    if (!m) return
    const action = keyAction(e)

    if (action === 'back') {
      // Back on the end card cancels it (for this episode) and keeps watching.
      if (endCardRef.current && !endDismissed) { setEndDismissed(true); endCardRef.current = false; e.preventDefault(); return }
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
      if (arrow === 'seek-back') { e.preventDefault(); e.stopPropagation(); m.seek(Math.max(0, m.time() - 10)) }
      else if (arrow === 'seek-fwd') { e.preventDefault(); e.stopPropagation(); m.seek(m.time() + 10) }
      else if (arrow === 'show-controls') { e.preventDefault(); e.stopPropagation(); focusPlayPause() }
      else if (arrow === 'hide-controls') { e.preventDefault(); e.stopPropagation(); hideControls() }
      // arrow === null: leave the event alone entirely — either native input behaviour (Left/
      // Right scrubbing a range) or useSpatialNav moving focus between controls/panel items.
      return
    }

    if ((e.target as HTMLElement).tagName === 'INPUT') return

    if (action) {
      e.preventDefault()
      if (action === 'playpause') { if (m.paused()) m.play(); else m.pause() }
      else if (action === 'play') m.play()
      else if (action === 'pause') m.pause()
      else if (action === 'stop') back()
      else if (action === 'ff') m.seek(m.time() + 10)
      else if (action === 'rew') m.seek(Math.max(0, m.time() - 10))
      else if (action === 'red') setPanel((cur) => (cur === 'tracks' ? null : 'tracks'))
      else if (action === 'green') setPanel((cur) => (cur === 'quality' ? null : 'quality'))
      return
    }

    if (e.key === ' ') { e.preventDefault(); if (m.paused()) m.play(); else m.pause() }
    else if (e.key === 'f') toggleFullscreen()
    else if (e.key === 'm' && m.canVolume) m.setMuted(!m.muted())
    else if (e.key === 'i' && !TV) { saveStatsPref(!statsOn); setStatsOn(!statsOn) }
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => onKeyRef.current(e)
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  const fallback = !!native?.fallbackReason
  const effectiveMode = session && fallback ? (session.hlsTimeOffset > 0 ? 'remux' : 'transcode') : session?.mode
  const activeSub = subs.find((t) => t.id === subtitleId)

  const stalledNoPeers = buffering && bufferingSince !== null && Date.now() - bufferingSince > 30_000 && (status?.peers ?? 0) === 0

  return (
    <div className={`player ${controlsVisible ? '' : 'player--idle'} ${engine === 'avplay' ? 'player--avplay' : ''}`} ref={shellRef} onMouseMove={poke}
      onClick={() => { const m = mediaRef.current; if (m) { if (m.paused()) m.play(); else m.pause() } }}>
      {HAS_AVPLAY && <object id="av-player" type="application/avplayer" className="player__av" ref={avObjRef} />}
      <video ref={videoRef} className="player__video" playsInline />
      {subText && <div className="player__subs"><span>{subText}</span></div>}
      {notice && !error && <div className="player__notice">{notice}</div>}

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
            {session && <button className={limitHit?.forced ? 'btn' : 'btn btn--primary'} onClick={() => void start({ torrentId: session.torrentId, audioIndex, subtitleId: session.burnedSubtitleId, startAt: now() })}>Resume</button>}
            {limitHit?.forced && (
              <button className="btn btn--primary" onClick={() => { forcedRef.current = false; setForced(false); void start(limitHit.opts) }}>Play original instead</button>
            )}
            {limitHit && !limitHit.forced && limitHit.opts.subtitleId && (
              <button className="btn" onClick={() => void start({ ...limitHit.opts, subtitleId: null })}>Play without burned-in subtitles</button>
            )}
            {session && engine === 'avplay' && !limitHit && <button className="btn" onClick={() => onForceTranscode(true)}>Play transcoded</button>}
            <button className="btn" onClick={back}>Choose another version</button>
          </div>
        </div>
      )}

      {session && target.kind === 'episode' && sessionPlaysTarget(session, target) && (
        // Keyed per episode: a fresh card (countdown, "already advanced" flag) for every episode.
        <NextEpisodeCard key={`${target.season}x${target.number}`} media={media} duration={session.duration} next={nextEp} dismissed={endDismissed}
          onVisibleChange={onEndCardVisible} onPlayNext={playNext} onBackToShow={backToShow} />
      )}

      {session && (
        <Controls
          media={media}
          duration={session.duration}
          mode={effectiveMode ?? session.mode}
          modeReason={native?.fallbackReason ?? session.modeReason}
          audioMode={(fallback ? session.media?.fallbackOutput.audio : undefined) ?? session.audioMode}
          forced={forced}
          onForceTranscode={onForceTranscode}
          title={title}
          visible={controlsVisible}
          releases={releases}
          torrentId={session.torrentId}
          audio={session.audio}
          audioIndex={audioIndex}
          subtitles={subs}
          sessionId={session.sessionId}
          onSubtitlesChanged={(list, selectId) => { setSubs(list); if (selectId !== undefined) setSubtitleId(selectId) }}
          subtitleId={subtitleId}
          panel={panel}
          onPanelChange={setPanel}
          onBack={back}
          onNextEpisode={nextEp && sessionPlaysTarget(session, target) ? playNext : undefined}
          onFullscreen={toggleFullscreen}
          onQuality={onQuality}
          onAudio={onAudio}
          onSubtitle={onSubtitle}
          tv={TV}
          stats={statsVisible(TV, statsOn) && (
            <StatsPanel
              media={media}
              title={title}
              year={year}
              session={session}
              mode={effectiveMode ?? session.mode}
              modeReason={native?.fallbackReason ?? session.modeReason}
              fallback={fallback}
              engine={engine}
              status={status}
              availability={availability}
              subtitle={activeSub ? subtitleLabel(activeSub) : null}
            />
          )}
        />
      )}
    </div>
  )
}
