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
  private readonly video: HTMLVideoElement
  private readonly url: string
  private readonly opts: { label: string; lang: string; poll: boolean }
  private readonly seen = new Set<string>()
  private track: TextTrack | null = null
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(video: HTMLVideoElement, url: string, opts: { label: string; lang: string; poll: boolean }) {
    this.video = video
    this.url = url
    this.opts = opts
  }

  start(): void {
    this.track = this.video.addTextTrack('subtitles', this.opts.label, this.opts.lang)
    this.track.mode = 'showing'
    void this.fetchCues()
    if (this.opts.poll) this.timer = setInterval(() => void this.fetchCues(), 5000)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    if (this.track) {
      for (const cue of Array.from(this.track.cues ?? [])) this.track.removeCue(cue)
      this.track.mode = 'disabled'
    }
    this.track = null
  }

  private async fetchCues(): Promise<void> {
    try {
      const text = await (await fetch(this.url)).text()
      const track = this.track
      if (!track) return
      for (const c of newCues(this.seen, parseVtt(text))) track.addCue(new VTTCue(c.start, c.end, c.text))
    } catch {
      /* transient — next poll retries */
    }
  }
}
