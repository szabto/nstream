import { parseVtt } from '../../../src/shared/vtt.ts'
import type { Cue } from '../../../src/shared/vtt.ts'

export const cueKey = (c: Cue): string => `${c.start}|${c.end}|${c.text}`

export function newCues(seen: Set<string>, cues: Cue[]): Cue[] {
  const out: Cue[] = []
  for (const c of cues) {
    const k = cueKey(c)
    if (seen.has(k)) continue
    seen.add(k)
    out.push(c)
  }
  return out
}

/** Where a feeder puts cues: a <video> TextTrack, or a CueList rendered as a DOM overlay. */
export interface CueTarget<C = unknown> {
  mode: string
  readonly cues: ArrayLike<C> | null
  addCue(cue: C): void
  removeCue(cue: C): void
}

/**
 * Cue store for players that render below the web page (Samsung AVPlay), where a TextTrack on a
 * <video> element is never shown: the player polls textAt(currentTime) into an overlay <div>.
 */
export class CueList implements CueTarget<Cue> {
  mode = 'disabled'
  private list: Cue[] = []

  get cues(): Cue[] {
    return this.list
  }

  addCue(cue: Cue): void {
    this.list.push(cue)
  }

  removeCue(cue: Cue): void {
    this.list = this.list.filter((c) => c !== cue)
  }

  /** Text of all cues active at `t` (start inclusive, end exclusive), one per line. */
  textAt(t: number): string {
    if (this.mode !== 'showing') return ''
    return this.list.filter((c) => c.start <= t && t < c.end).map((c) => c.text).join('\n')
  }
}

const toVttCue = (c: Cue): unknown => new VTTCue(c.start, c.end, c.text)

export class SubtitleFeeder {
  private readonly track: CueTarget
  private readonly url: string
  private readonly opts: { poll: boolean }
  private readonly makeCue: (c: Cue) => unknown
  private readonly seen = new Set<string>()
  private timer: ReturnType<typeof setInterval> | null = null
  private controller: AbortController | null = null
  // The track is shared/reused across feeder instances (see Player.tsx). A fetch started
  // before stop() can still resolve after it — guard against adding its cues to whatever
  // (possibly unrelated) subtitle the track is showing by then.
  private stopped = false

  /** `makeCue` turns a parsed cue into what `track` stores (VTTCue for a TextTrack). */
  constructor(track: CueTarget, url: string, opts: { poll: boolean }, makeCue: (c: Cue) => unknown = toVttCue) {
    this.track = track
    this.url = url
    this.opts = opts
    this.makeCue = makeCue
  }

  start(): void {
    this.track.mode = 'showing'
    void this.fetchCues()
    if (this.opts.poll) this.timer = setInterval(() => void this.fetchCues(), 5000)
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.controller?.abort()
    for (const cue of Array.from(this.track.cues ?? [])) this.track.removeCue(cue)
    this.track.mode = 'disabled'
  }

  private async fetchCues(): Promise<void> {
    const controller = new AbortController()
    this.controller = controller
    try {
      const text = await (await fetch(this.url, { signal: controller.signal })).text()
      if (this.stopped) return
      for (const c of newCues(this.seen, parseVtt(text))) this.track.addCue(this.makeCue(c))
    } catch {
      /* transient (or aborted by stop()) — next poll retries, or there is no next poll */
    }
  }
}
