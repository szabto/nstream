import type { AvPlayer } from './avplay.ts'

/**
 * One playback surface for the player UI (controls, keys, progress reporting), whichever engine
 * is underneath: a <video> fed by hls.js, or Samsung's native AVPlay. Times are seconds on the
 * movie timeline.
 */
export type MediaEvent = 'time' | 'play' | 'pause' | 'waiting' | 'playing' | 'volume' | 'progress' | 'ended'

export interface MediaControl {
  readonly kind: 'video' | 'avplay'
  /** False on AVPlay: TV volume belongs to the remote's volume keys. */
  readonly canVolume: boolean
  time(): number
  paused(): boolean
  /** End of the buffered range containing the playhead (0 when unknown). */
  buffered(): number
  play(): void
  pause(): void
  seek(t: number): void
  muted(): boolean
  setMuted(m: boolean): void
  volume(): number
  setVolume(v: number): void
  subscribe(cb: (ev: MediaEvent) => void): () => void
}

export function videoMedia(v: HTMLVideoElement): MediaControl {
  const events: Array<[string, MediaEvent]> = [
    ['timeupdate', 'time'], ['seeking', 'time'], ['play', 'play'], ['pause', 'pause'], ['waiting', 'waiting'],
    ['playing', 'playing'], ['volumechange', 'volume'], ['progress', 'progress'], ['ended', 'ended'],
  ]
  return {
    kind: 'video',
    canVolume: true,
    time: () => v.currentTime,
    paused: () => v.paused,
    buffered: () => {
      let end = 0
      for (let i = 0; i < v.buffered.length; i++) {
        if (v.buffered.start(i) <= v.currentTime + 0.5 && v.buffered.end(i) >= v.currentTime) end = v.buffered.end(i)
      }
      return end
    },
    play: () => void v.play().catch(() => {}),
    pause: () => v.pause(),
    seek: (t) => { v.currentTime = Math.max(0, t) },
    muted: () => v.muted,
    setMuted: (m) => { v.muted = m },
    volume: () => v.volume,
    setVolume: (x) => { v.volume = x },
    subscribe(cb) {
      const handlers = events.map(([dom, ev]) => [dom, () => cb(ev)] as const)
      handlers.forEach(([dom, h]) => v.addEventListener(dom, h))
      return () => handlers.forEach(([dom, h]) => v.removeEventListener(dom, h))
    },
  }
}

/**
 * Adapter over the AVPlay wrapper. AVPlay has no DOM events: state changes made through this
 * adapter are announced directly, buffering/time/end come from the AVPlay listener, and a light
 * poll keeps the clock moving while anyone is subscribed.
 */
/** `onSeekError` gets a failed seek's message — a transient notice, never a fatal error: playback continues. */
export function avMedia(p: AvPlayer, opts: { onSeekError?: (message: string) => void; pollMs?: number } = {}): MediaControl {
  const subs = new Set<(ev: MediaEvent) => void>()
  let timer: ReturnType<typeof setInterval> | null = null
  const emit = (ev: MediaEvent) => subs.forEach((cb) => { try { cb(ev) } catch { /* isolate subscribers */ } })

  p.onBuffering((b) => emit(b ? 'waiting' : 'playing'))
  p.onTime(() => emit('time'))
  p.onEnded(() => emit('ended'))

  return {
    kind: 'avplay',
    canVolume: false,
    time: () => p.currentTime(),
    paused: () => p.paused(),
    buffered: () => 0,
    play: () => { p.play(); emit('play') },
    pause: () => { p.pause(); emit('pause') },
    seek: (t) => {
      p.seek(Math.max(0, t)).catch((e: unknown) => {
        if (e instanceof Error && (e as { aborted?: boolean }).aborted) return
        opts.onSeekError?.(e instanceof Error ? e.message : String(e))
      })
      emit('time')
    },
    muted: () => false,
    setMuted: () => {},
    volume: () => 1,
    setVolume: () => {},
    subscribe(cb) {
      subs.add(cb)
      if (!timer) timer = setInterval(() => emit('time'), opts.pollMs ?? 500)
      return () => {
        subs.delete(cb)
        if (subs.size === 0 && timer) { clearInterval(timer); timer = null }
      }
    },
  }
}
