import { it, expect, describe, vi } from 'vitest'
import { AvPlayError } from '../../web/src/player/avplay.ts'
import type { AvPlayer } from '../../web/src/player/avplay.ts'
import { avMedia } from '../../web/src/player/media.ts'
import { modeLabel } from '../../web/src/player/labels.ts'
import { CueList, SubtitleFeeder } from '../../web/src/player/subtitles.ts'
import { avAudioIndex, avTextIndex } from '../../web/src/player/nativeTracks.ts'
import type { AudioTrack, SubtitleTrack } from '../../web/src/api.ts'

describe('modeLabel', () => {
  it('names the active playback mode as the spec words it', () => {
    expect(modeLabel('direct', 'copy')).toBe('Original')
    expect(modeLabel('remux', 'copy')).toBe('Original – repackaged')
    expect(modeLabel('remux', 'eac3')).toBe('Remux – audio converted')
    expect(modeLabel('remux', 'aac')).toBe('Remux – audio converted')
    expect(modeLabel('transcode', 'aac')).toBe('Transcoded')
  })
})

describe('CueList (DOM subtitle overlay sink)', () => {
  it('returns the text of every cue active at t, joined by newlines', () => {
    const l = new CueList()
    l.mode = 'showing'
    l.addCue({ start: 1, end: 3, text: 'a' })
    l.addCue({ start: 2, end: 4, text: 'b' })
    expect(l.textAt(0.5)).toBe('')
    expect(l.textAt(1)).toBe('a')
    expect(l.textAt(2.5)).toBe('a\nb')
    expect(l.textAt(3)).toBe('b') // end is exclusive
    l.mode = 'disabled'
    expect(l.textAt(2.5)).toBe('')
  })

  it('works as a SubtitleFeeder target without VTTCue', async () => {
    const l = new CueList()
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () => ({ text: async () => 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nhello\n' })) as unknown as typeof fetch
    try {
      const f = new SubtitleFeeder(l, '/subs.vtt', { poll: false }, (c) => c)
      f.start()
      await new Promise((r) => setTimeout(r, 0))
      expect(l.mode).toBe('showing')
      expect(l.textAt(1.5)).toBe('hello')
      f.stop()
      expect(l.textAt(1.5)).toBe('')
      expect(l.mode).toBe('disabled')
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

const audio = (index: number, lang: string): AudioTrack => ({ index, lang, codec: 'ac3', profile: null, channels: 6, title: null, isDefault: false })
const sub = (id: string, index: number, kind: 'text' | 'image', external = false): SubtitleTrack =>
  ({ id, index, lang: 'hun', codec: kind === 'text' ? 'subrip' : 'hdmv_pgs_subtitle', title: null, forced: false, kind, external })
const av = (...idx: number[]) => idx.map((index) => ({ index, lang: null, codec: null }))

describe('native track mapping (ffprobe order ↔ AVPlay order)', () => {
  it('audio: the n-th audio stream maps to the n-th AVPlay AUDIO track', () => {
    const tracks = [audio(1, 'hun'), audio(2, 'eng'), audio(5, 'ger')]
    expect(avAudioIndex(tracks, 2, av(1, 2, 3))).toBe(2)
    expect(avAudioIndex(tracks, 5, av(1, 2, 3))).toBe(3)
  })

  it('audio: no mapping when the counts disagree or the track is unknown', () => {
    expect(avAudioIndex([audio(1, 'hun'), audio(2, 'eng')], 2, av(1))).toBeNull()
    expect(avAudioIndex([audio(1, 'hun')], 9, av(1))).toBeNull()
  })

  it('text: positions among all embedded subtitles when AVPlay lists them all', () => {
    const subs = [sub('emb-3', 3, 'image'), sub('emb-4', 4, 'text'), sub('ext-0', 0, 'text', true)]
    expect(avTextIndex(subs, 'emb-4', av(7, 8))).toBe(8)
  })

  it('text: positions among embedded text subtitles when AVPlay lists only those (image tracks skipped)', () => {
    const subs = [sub('emb-3', 3, 'image'), sub('emb-4', 4, 'text'), sub('emb-5', 5, 'text')]
    expect(avTextIndex(subs, 'emb-5', av(7, 8))).toBe(8)
  })

  it('text: null for external tracks, image tracks and unmappable counts', () => {
    const subs = [sub('emb-3', 3, 'text'), sub('emb-4', 4, 'text'), sub('ext-0', 0, 'text', true)]
    expect(avTextIndex(subs, 'ext-0', av(1, 2))).toBeNull()
    expect(avTextIndex(subs, 'emb-4', av(1))).toBeNull()
    expect(avTextIndex([sub('emb-3', 3, 'image')], 'emb-3', av(1))).toBeNull()
  })
})

describe('avMedia (AVPlay → player UI adapter)', () => {
  function fakePlayer(seekResult: Promise<void> = Promise.resolve()) {
    const cbs: Record<string, (...a: unknown[]) => void> = {}
    let paused = false
    const p = {
      currentTime: () => 42,
      paused: () => paused,
      play: () => { paused = false },
      pause: () => { paused = true },
      seek: vi.fn(() => seekResult),
      onBuffering: (cb: (b: boolean) => void) => { cbs.buffering = cb as (...a: unknown[]) => void },
      onTime: (cb: (s: number) => void) => { cbs.time = cb as (...a: unknown[]) => void },
      onEnded: (cb: () => void) => { cbs.ended = cb },
    }
    return { p: p as unknown as AvPlayer, cbs }
  }

  it('maps AVPlay buffering/time/end and its own play/pause to media events', () => {
    const { p, cbs } = fakePlayer()
    const m = avMedia(p, { pollMs: 60_000 })
    const evs: string[] = []
    const off = m.subscribe((e) => evs.push(e))
    cbs.buffering(true)
    cbs.buffering(false)
    cbs.time(1)
    m.pause()
    expect(m.paused()).toBe(true)
    m.play()
    cbs.ended()
    expect(evs).toEqual(['waiting', 'playing', 'time', 'pause', 'play', 'ended'])
    expect(m.time()).toBe(42)
    expect(m.canVolume).toBe(false)
    off()
  })

  it('reports a failed seek through onSeekError (but not an aborted one)', async () => {
    const errors: string[] = []
    const { p } = fakePlayer(Promise.reject(new AvPlayError('Seek failed: bad')))
    avMedia(p, { onSeekError: (m) => errors.push(m) }).seek(-3)
    expect((p.seek as unknown as ReturnType<typeof vi.fn>).mock.calls[0]).toEqual([0])
    await new Promise((r) => setTimeout(r, 0))
    expect(errors).toEqual(['Seek failed: bad'])

    const { p: p2 } = fakePlayer(Promise.reject(new AvPlayError('closed', true)))
    avMedia(p2, { onSeekError: (m) => errors.push(m) }).seek(5)
    await new Promise((r) => setTimeout(r, 0))
    expect(errors).toHaveLength(1)
  })
})
