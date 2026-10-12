/**
 * Thin, defensive wrapper over Samsung's native player (`webapis.avplay`, Tizen TV only).
 *
 * AVPlay is a single global state machine (NONE → IDLE → READY → PLAYING/PAUSED) that renders the
 * video on a hardware plane *below* the web page, so the page must be transparent where the video
 * shows (see `html.avplay-active` in styles.css) and subtitles are drawn as a DOM overlay.
 * Every AVPlay call can throw a WebAPIException; this module turns those into `AvPlayError`s with
 * readable messages for the player's error overlay, and never lets a listener callback throw back
 * into the native player.
 */

export type AvPlayState = 'NONE' | 'IDLE' | 'READY' | 'PLAYING' | 'PAUSED'

export interface AvPlayStreamInfo {
  index: number
  type: 'VIDEO' | 'AUDIO' | 'TEXT' | string
  /** JSON string. AUDIO: language, channels, fourCC, …; TEXT: track_num, track_lang, subtitle_type, fourCC. */
  extra_info: string
}

export interface AvPlayListener {
  onbufferingstart?: () => void
  onbufferingprogress?: (percent: number) => void
  onbufferingcomplete?: () => void
  oncurrentplaytime?: (ms: number) => void
  onstreamcompleted?: () => void
  onevent?: (type: string, data: string) => void
  onerror?: (type: string) => void
  onsubtitlechange?: (durationMs: number, text: string, type: number, attributes: unknown) => void
  ondrmevent?: (type: string, data: unknown) => void
}

type ErrCb = (e: unknown) => void

/** The subset of `webapis.avplay` used here. Optional members are called only when present. */
export interface AvPlayApi {
  open(url: string): void
  close(): void
  stop(): void
  prepareAsync(ok?: () => void, err?: ErrCb): void
  play(): void
  pause(): void
  seekTo(ms: number, ok?: () => void, err?: ErrCb): void
  getCurrentTime(): number
  getDuration(): number
  getState(): string
  getTotalTrackInfo(): AvPlayStreamInfo[]
  setSelectTrack(type: string, index: number): void
  setListener(listener: AvPlayListener): void
  setDisplayRect(x: number, y: number, w: number, h: number): void
  setDisplayMethod?(method: string): void
  setStreamingProperty?(key: string, value: string): void
  setSilentSubtitle?(on: boolean): void
  setTimeoutForBuffering?(seconds: number): void
  setBufferingParam?(option: string, unit: string, amount: number): void
  suspend?(): void
  restore?(): void
}

type WebapisWindow = { webapis?: { avplay?: AvPlayApi; avinfo?: { isHdrTvSupport?: () => boolean } } }

/** `webapis.avplay` when running in the Tizen app with webapis.js loaded, else null. */
export function getAvPlay(): AvPlayApi | null {
  if (typeof window === 'undefined') return null
  try {
    return (window as unknown as WebapisWindow).webapis?.avplay ?? null
  } catch {
    return null
  }
}

export class AvPlayError extends Error {
  /** True when the operation was abandoned because close() (or a newer open()) superseded it. */
  aborted: boolean
  constructor(message: string, aborted = false) {
    super(message)
    this.name = 'AvPlayError'
    this.aborted = aborted
  }
}

export interface AvTrack {
  /** AVPlay's own track index (what setSelectTrack takes). */
  index: number
  lang: string | null
  codec: string | null
}

export interface AvOpenOptions {
  /** Movie-timeline position to start at, in seconds. */
  startAt?: number
  /**
   * Seconds the stream's timestamps run ahead of the movie timeline (`SessionInfo.hlsTimeOffset`
   * for the remux playlist; 0 for the original file). If AVPlay turns out to report raw stream
   * time, positions are corrected by it; if it hides the start PTS (like hls.js) nothing changes.
   */
  timeOffset?: number
}

export interface AvPlayer {
  open(url: string, opts?: AvOpenOptions): Promise<void>
  play(): void
  pause(): void
  paused(): boolean
  /** Seconds on the movie timeline. Overlapping seeks collapse to the latest target. */
  seek(sec: number): Promise<void>
  currentTime(): number
  duration(): number
  /** Seconds subtracted from AVPlay's reported time (0 or the stream's time offset). */
  timeCorrection(): number
  tracks(): { audio: AvTrack[]; text: AvTrack[] }
  selectAudio(index: number): void
  /** null hides subtitles. */
  selectText(index: number | null): void
  onBuffering(cb: (buffering: boolean) => void): void
  /** text null = clear. AVPlay gives each cue a duration instead of a clear event. */
  onSubtitle(cb: (text: string | null, durationMs: number) => void): void
  onEnded(cb: () => void): void
  onError(cb: (message: string) => void): void
  onTime(cb: (sec: number) => void): void
  suspend(): void
  restore(): void
  close(): void
}

const FULL_SCREEN = [0, 0, 1920, 1080] as const // AVPlay's rect is always in 1920×1080 space

/*
 * Buffering for torrent-backed streams, whose first bytes (and bytes after a seek) can take many
 * seconds to arrive. setTimeoutForBuffering: seconds after which AVPlay ends a buffering phase
 * (onbufferingcomplete) regardless of progress — longer than Samsung's 3–10 s suggestion so a slow
 * piece doesn't resume into an immediate stall. setBufferingParam: seconds of media buffered
 * before playback starts / resumes after a stall (Samsung minimum 4). AVPlay has no prepare /
 * connection timeout to configure.
 */
export const BUFFERING_TIMEOUT_S = 30
export const BUFFER_FOR_PLAY_S = 5
export const BUFFER_FOR_RESUME_S = 10
/** A raw-PTS calibration sample only counts if it arrives this soon after play(). */
const CALIBRATION_WINDOW_MS = 1000

const SEEKABLE = new Set(['READY', 'PLAYING', 'PAUSED'])

/** Readable text for a WebAPIException / error callback argument / onerror type string. */
export function describeAvError(e: unknown): string {
  if (typeof e === 'string') return e
  if (e && typeof e === 'object') {
    const o = e as { message?: unknown; name?: unknown }
    const msg = typeof o.message === 'string' && o.message ? o.message : ''
    const name = typeof o.name === 'string' && o.name ? o.name : ''
    if (msg && name && !msg.includes(name)) return `${msg} (${name})`
    if (msg || name) return msg || name
  }
  return String(e)
}

const ERROR_TEXT: Record<string, string> = {
  PLAYER_ERROR_CONNECTION_FAILED: 'The TV lost its connection to the server',
  PLAYER_ERROR_NOT_SUPPORTED_FILE: 'The TV cannot play this file',
  PLAYER_ERROR_NOT_SUPPORTED_FORMAT: 'The TV cannot play this format',
  PLAYER_ERROR_INVALID_URI: 'Invalid stream address',
  PLAYER_ERROR_SEEK_FAILED: 'Seeking failed',
  PLAYER_ERROR_GENEREIC: 'The TV player failed',
  PLAYER_ERROR_GENERIC: 'The TV player failed',
}

function playbackErrorText(type: string): string {
  const known = ERROR_TEXT[type]
  return known ? `${known} (${type})` : `Playback error on the TV (${type})`
}

function parseExtra(json: string): Record<string, unknown> {
  try {
    const v = JSON.parse(json) as unknown
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)

/** AVPlay subtitle text uses <br> for line breaks and may carry simple markup. */
function cleanSubtitle(text: string): string {
  return text.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').trim()
}

/**
 * @param el the `<object type="application/avplayer">` element (must be in the DOM on the TV;
 *   AVPlay draws into the full screen regardless, so it is only a presence requirement here).
 * @param api `webapis.avplay` (injected for tests).
 */
export function createAvPlayer(el: HTMLElement | null, api: AvPlayApi | null = getAvPlay(), deps: { now?: () => number } = {}): AvPlayer {
  void el
  const now = deps.now ?? Date.now
  if (!api) throw new AvPlayError('The TV player (webapis.avplay) is not available')
  const av = api

  let generation = 0
  let abortOpen: (() => void) | null = null
  let correction = 0
  /** When starting a remux stream at 0, the first time report reveals raw-PTS reporting. */
  let calibrate: { offset: number; playAt: number } | null = null
  /** True while open() runs: its own rejection reports failures, so listener errors are noise. */
  let opening = false
  let seekTarget: number | null = null // latest requested, not yet issued
  let seekShown: number | null = null // what currentTime() shows while seeks are in flight
  let seekChain: Promise<void> | null = null

  const cbs = {
    buffering: [] as Array<(b: boolean) => void>,
    subtitle: [] as Array<(t: string | null, ms: number) => void>,
    ended: [] as Array<() => void>,
    error: [] as Array<(m: string) => void>,
    time: [] as Array<(s: number) => void>,
  }
  const emit = <A extends unknown[]>(list: Array<(...a: A) => void>, ...args: A) => {
    for (const cb of list) {
      try {
        cb(...args)
      } catch {
        /* never throw back into the native player */
      }
    }
  }

  const state = (): string => {
    try {
      return av.getState()
    } catch {
      return 'NONE'
    }
  }

  /** Runs an AVPlay call, converting a throw into an AvPlayError prefixed with `what`. */
  const call = <T>(what: string, fn: () => T): T => {
    try {
      return fn()
    } catch (e) {
      throw new AvPlayError(`${what}: ${describeAvError(e)}`)
    }
  }
  const tryCall = (fn: () => void) => {
    try {
      fn()
    } catch {
      /* optional / best-effort */
    }
  }

  const rawSeek = (sec: number) =>
    new Promise<void>((resolve, reject) => {
      try {
        av.seekTo(Math.round((Math.max(0, sec) + correction) * 1000), () => resolve(), (e) => reject(new AvPlayError(`Seek failed: ${describeAvError(e)}`)))
      } catch (e) {
        reject(new AvPlayError(`Seek failed: ${describeAvError(e)}`))
      }
    })

  /**
   * One listener per open(): events from a stream that was since closed or replaced (AVPlay can
   * still deliver queued callbacks) are dropped instead of surfacing over the current stream.
   */
  const makeListener = (gen: number): AvPlayListener => {
    const live = () => gen === generation
    return {
      onbufferingstart: () => { if (live()) emit(cbs.buffering, true) },
      onbufferingcomplete: () => { if (live()) emit(cbs.buffering, false) },
      oncurrentplaytime: (ms) => {
        if (!live()) return
        if (calibrate && calibrate.playAt >= 0) {
          const raw = ms / 1000
          const inWindow = now() - calibrate.playAt <= CALIBRATION_WINDOW_MS
          if (inWindow && raw >= calibrate.offset - 0.5 && raw <= calibrate.offset + 1) correction = calibrate.offset
          calibrate = null
        }
        emit(cbs.time, Math.max(0, ms / 1000 - correction))
      },
      onstreamcompleted: () => { if (live()) emit(cbs.ended) },
      onerror: (type) => { if (live() && !opening) emit(cbs.error, playbackErrorText(String(type))) },
      onsubtitlechange: (durationMs, text) => {
        if (!live()) return
        const t = typeof text === 'string' ? cleanSubtitle(text) : ''
        emit(cbs.subtitle, t || null, Number(durationMs) || 0)
      },
    }
  }

  const teardown = () => {
    if (state() === 'NONE') return
    tryCall(() => av.stop())
    tryCall(() => av.close())
  }

  const openStream = async (gen: number, url: string, opts: AvOpenOptions): Promise<void> => {
    correction = 0
    calibrate = null
    seekTarget = null
    seekShown = null
    seekChain = null
    const offset = opts.timeOffset ?? 0
    const startAt = Math.max(0, opts.startAt ?? 0)
    const check = () => {
      if (gen !== generation) throw new AvPlayError('Playback was closed', true)
    }

    teardown()
    call('The TV player could not open the stream', () => av.open(url))
    call('The TV player rejected the listener', () => av.setListener(makeListener(gen)))
    call('The TV player could not set the video area', () => av.setDisplayRect(...FULL_SCREEN))
    tryCall(() => av.setDisplayMethod?.('PLAYER_DISPLAY_MODE_LETTER_BOX'))
    // Forces the UHD decoder; must be set in IDLE. Harmless for HD content on a 4K panel.
    tryCall(() => av.setStreamingProperty?.('SET_MODE_4K', 'TRUE'))
    tryCall(() => av.setTimeoutForBuffering?.(BUFFERING_TIMEOUT_S))
    tryCall(() => av.setBufferingParam?.('PLAYER_BUFFER_FOR_PLAY', 'PLAYER_BUFFER_SIZE_IN_SECOND', BUFFER_FOR_PLAY_S))
    tryCall(() => av.setBufferingParam?.('PLAYER_BUFFER_FOR_RESUME', 'PLAYER_BUFFER_SIZE_IN_SECOND', BUFFER_FOR_RESUME_S))

    await new Promise<void>((resolve, reject) => {
      abortOpen = () => reject(new AvPlayError('Playback was closed', true))
      try {
        av.prepareAsync(() => resolve(), (e) => reject(new AvPlayError(`The TV player could not prepare the stream: ${describeAvError(e)}`)))
      } catch (e) {
        reject(new AvPlayError(`The TV player could not prepare the stream: ${describeAvError(e)}`))
      }
    }).finally(() => { abortOpen = null })
    check()

    if (offset > 0) {
      // Remux HLS segments carry a constant timestamp offset. Players that anchor on the first
      // fragment report 0 here; one that reports raw stream time shows the start PTS.
      let raw = 0
      try { raw = av.getCurrentTime() } catch { /* treat as 0 */ }
      if (raw >= offset * 500) correction = offset
      else if (startAt <= 0.5) calibrate = { offset, playAt: -1 } // armed once play() starts
    }

    if (startAt > 0) {
      await rawSeek(startAt)
      check()
    }
    call('The TV player could not start playback', () => av.play())
    if (calibrate) calibrate.playAt = now()
  }

  const player: AvPlayer = {
    async open(url, opts = {}) {
      abortOpen?.()
      const gen = ++generation
      opening = true
      try {
        await openStream(gen, url, opts)
      } finally {
        if (gen === generation) opening = false
      }
    },

    play() {
      const s = state()
      if (s === 'READY' || s === 'PAUSED') tryCall(() => av.play())
    },
    pause() {
      if (state() === 'PLAYING') tryCall(() => av.pause())
    },
    paused() {
      return state() !== 'PLAYING'
    },

    seek(sec) {
      // AVPlay rejects seekTo before it is prepared; open() positions the stream itself.
      if (opening || !SEEKABLE.has(state())) return Promise.resolve()
      const end = player.duration()
      const target = Math.max(0, end > 1 ? Math.min(sec, end - 1) : sec)
      seekTarget = target
      seekShown = target
      if (!seekChain) {
        const gen = generation
        seekChain = (async () => {
          try {
            while (seekTarget !== null && gen === generation) {
              const t = seekTarget
              seekTarget = null
              await rawSeek(t)
            }
          } finally {
            if (gen === generation) {
              seekChain = null
              seekShown = null
              seekTarget = null
            }
          }
        })()
      }
      return seekChain
    },

    currentTime() {
      if (seekShown !== null) return seekShown
      if (state() === 'NONE') return 0
      try {
        return Math.max(0, av.getCurrentTime() / 1000 - correction)
      } catch {
        return 0
      }
    },
    duration() {
      try {
        return Math.max(0, av.getDuration() / 1000)
      } catch {
        return 0
      }
    },
    timeCorrection() {
      return correction
    },

    tracks() {
      const s = state()
      if (s !== 'READY' && s !== 'PLAYING' && s !== 'PAUSED') return { audio: [], text: [] }
      let info: AvPlayStreamInfo[] = []
      try {
        info = av.getTotalTrackInfo() ?? []
      } catch {
        return { audio: [], text: [] }
      }
      const audio: AvTrack[] = []
      const text: AvTrack[] = []
      for (const t of [...info].sort((a, b) => a.index - b.index)) {
        const extra = parseExtra(t.extra_info)
        if (t.type === 'AUDIO') audio.push({ index: t.index, lang: str(extra.language), codec: str(extra.fourCC) })
        else if (t.type === 'TEXT') text.push({ index: t.index, lang: str(extra.track_lang), codec: str(extra.fourCC) })
      }
      return { audio, text }
    },
    selectAudio(index) {
      call('The TV could not switch the audio track', () => av.setSelectTrack('AUDIO', index))
    },
    selectText(index) {
      if (index === null) {
        tryCall(() => av.setSilentSubtitle?.(true))
        return
      }
      call('The TV could not switch subtitles', () => av.setSelectTrack('TEXT', index))
      tryCall(() => av.setSilentSubtitle?.(false))
    },

    onBuffering: (cb) => void cbs.buffering.push(cb),
    onSubtitle: (cb) => void cbs.subtitle.push(cb),
    onEnded: (cb) => void cbs.ended.push(cb),
    onError: (cb) => void cbs.error.push(cb),
    onTime: (cb) => void cbs.time.push(cb),

    suspend() {
      tryCall(() => av.suspend?.())
    },
    restore() {
      tryCall(() => av.restore?.())
    },

    close() {
      generation++
      opening = false
      abortOpen?.()
      seekChain = null
      seekShown = null
      seekTarget = null
      calibrate = null
      teardown()
    },
  }
  return player
}

/** HDR capability the TV reports (webapis.avinfo), or null when unknown. */
export function tvHdrSupport(): boolean | null {
  if (typeof window === 'undefined') return null
  try {
    const avinfo = (window as unknown as WebapisWindow).webapis?.avinfo
    return typeof avinfo?.isHdrTvSupport === 'function' ? Boolean(avinfo.isHdrTvSupport()) : null
  } catch {
    return null
  }
}
