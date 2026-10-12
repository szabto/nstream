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

export class SubtitleFeeder {
  private readonly track: TextTrack
  private readonly url: string
  private readonly opts: { poll: boolean }
  private readonly seen = new Set<string>()
  private timer: ReturnType<typeof setInterval> | null = null
  private controller: AbortController | null = null
  // The track is shared/reused across feeder instances (see Player.tsx). A fetch started
  // before stop() can still resolve after it — guard against adding its cues to whatever
  // (possibly unrelated) subtitle the track is showing by then.
  private stopped = false

  constructor(track: TextTrack, url: string, opts: { poll: boolean }) {
    this.track = track
    this.url = url
    this.opts = opts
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
      for (const c of newCues(this.seen, parseVtt(text))) this.track.addCue(new VTTCue(c.start, c.end, c.text))
    } catch {
      /* transient (or aborted by stop()) — next poll retries, or there is no next poll */
    }
  }
}
