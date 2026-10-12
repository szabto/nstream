import { it, expect } from 'vitest'
import { cueKey, newCues, SubtitleFeeder } from '../../web/src/player/subtitles.ts'

it('newCues returns only unseen cues and remembers them', () => {
  const seen = new Set<string>()
  const a = { start: 1, end: 2, text: 'a' }
  const b = { start: 3, end: 4, text: 'b' }
  expect(newCues(seen, [a])).toEqual([a])
  expect(newCues(seen, [a, b])).toEqual([b])
  expect(seen.has(cueKey(b))).toBe(true)
  expect(newCues(seen, [a, b])).toEqual([])
})

it('SubtitleFeeder drops cues from a fetch that resolves after stop()', async () => {
  class FakeTrack {
    mode = 'disabled'
    cues: unknown[] = []
    addCue(c: unknown) {
      this.cues.push(c)
    }
    removeCue(c: unknown) {
      this.cues = this.cues.filter((x) => x !== c)
    }
  }
  const track = new FakeTrack()

  let resolveFetch!: (text: string) => void
  const pending = new Promise<{ text: () => Promise<string> }>((resolve) => {
    resolveFetch = (text) => resolve({ text: async () => text })
  })

  const originalFetch = globalThis.fetch
  const originalVTTCue = (globalThis as { VTTCue?: unknown }).VTTCue
  globalThis.fetch = (() => pending) as unknown as typeof fetch
  ;(globalThis as { VTTCue?: unknown }).VTTCue = class {
    constructor(
      public start: number,
      public end: number,
      public text: string,
    ) {}
  }

  try {
    const feeder = new SubtitleFeeder(track as unknown as TextTrack, '/subs.vtt', { poll: false })
    feeder.start()
    feeder.stop()
    resolveFetch('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nhello\n')
    // Let the fetch/.text()/addCue microtask chain run to completion.
    await new Promise((r) => setTimeout(r, 0))
    expect(track.cues).toEqual([])
  } finally {
    globalThis.fetch = originalFetch
    ;(globalThis as { VTTCue?: unknown }).VTTCue = originalVTTCue
  }
})
