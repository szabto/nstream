import { describe, it, expect } from 'vitest'
import { langMatches, pickAudio } from '../../src/transcode/tracks.ts'
import type { AudioTrack } from '../../src/transcode/probe.ts'

const t = (index: number, lang: string | null, isDefault = false, title: string | null = null): AudioTrack =>
  ({ index, lang, codec: 'ac3', profile: null, channels: 6, title, isDefault })

describe('tracks', () => {
  it('langMatches understands ISO 639-1/2 and names', () => {
    expect(langMatches('hun', 'hu')).toBe(true)
    expect(langMatches('HU', 'hu')).toBe(true)
    expect(langMatches('eng', 'hu')).toBe(false)
    expect(langMatches('english', 'en')).toBe(true)
    expect(langMatches(null, 'en')).toBe(false)
  })

  it('pickAudio prefers the language, skipping commentary', () => {
    expect(pickAudio([t(0, 'eng', true, 'Commentary'), t(1, 'eng'), t(2, 'hun')], 'en')).toBe(1)
    expect(pickAudio([t(0, 'eng', true), t(1, 'hun')], 'hu')).toBe(1)
  })

  it('falls back to default, then first, then null', () => {
    expect(pickAudio([t(0, 'ger'), t(1, 'fre', true)], 'hu')).toBe(1)
    expect(pickAudio([t(0, 'ger'), t(1, 'fre')], 'hu')).toBe(0)
    expect(pickAudio([], 'hu')).toBeNull()
  })
})
