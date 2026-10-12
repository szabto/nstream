import { describe, it, expect } from 'vitest'
import { encodedAheadSec, mediaSummary, outputSummary, releaseSummary } from '../../src/playback/summary.ts'
import type { MediaInfo } from '../../src/transcode/probe.ts'
import type { Release } from '../../src/ncore/types.ts'

const info: MediaInfo = {
  duration: 6000,
  container: 'matroska',
  bitRate: 12_000_000,
  startTime: 0,
  video: { codec: 'hevc', width: 3840, height: 2160, hdr: true, bitDepth: 10, dvProfile: 8, dvCompatId: 1, pixFmt: 'yuv420p10le' },
  audio: [
    { index: 0, lang: 'eng', codec: 'truehd', profile: 'Dolby TrueHD + Dolby Atmos', channels: 8, title: null, isDefault: true },
    { index: 1, lang: 'hun', codec: 'ac3', profile: null, channels: 6, title: null, isDefault: false },
  ],
  subtitles: [],
}

describe('outputSummary', () => {
  it('direct / remux keep the original video; audio follows the audio mode', () => {
    expect(outputSummary({ mode: 'direct', audio: 'copy' }, info, 1, 1080, 'videotoolbox')).toEqual({
      encoder: null, width: 3840, height: 2160, videoBitrate: null, audio: 'copy', audioChannels: 6,
    })
    expect(outputSummary({ mode: 'remux', audio: 'eac3' }, info, 0, 1080, 'nvenc')).toMatchObject({ encoder: null, audio: 'eac3', audioChannels: 6 })
    expect(outputSummary({ mode: 'remux', audio: 'aac' }, info, 0, 1080, 'nvenc')).toMatchObject({ audio: 'aac', audioChannels: 2 })
  })

  it('transcode: encoder, scaled size and target bitrate (bits/s); stereo AAC', () => {
    expect(outputSummary({ mode: 'transcode', audio: 'aac' }, info, 1, 1080, 'nvenc')).toEqual({
      encoder: 'nvenc', width: 1920, height: 1080, videoBitrate: 8_000_000, audio: 'aac', audioChannels: 2,
    })
  })

  it('no audio track: no channels', () => {
    expect(outputSummary({ mode: 'transcode', audio: 'aac' }, info, null, 2160, 'cpu')).toMatchObject({ audioChannels: null, height: 2160 })
  })
})

describe('mediaSummary', () => {
  it('summarizes the source and both outputs; average bitrate from the file size', () => {
    const s = mediaSummary({
      info, audioIndex: 1, videoBytes: 7_500_000_000, maxHeight: 2160, encoder: 'videotoolbox',
      choice: { mode: 'direct', audio: 'copy' }, fallback: { mode: 'transcode', audio: 'aac' },
    })
    expect(s).toMatchObject({
      container: 'matroska', videoCodec: 'hevc', width: 3840, height: 2160, bitDepth: 10, hdr: true, dvProfile: 8,
      avgBitrate: 10_000_000, sizeBytes: 7_500_000_000,
      audio: { codec: 'ac3', profile: null, channels: 6, lang: 'hun' },
      output: { encoder: null, audio: 'copy' },
      fallbackOutput: { encoder: 'videotoolbox', height: 2160, videoBitrate: 20_000_000 },
    })
  })

  it('falls back to the probed bitrate without a file size; null audio for no track', () => {
    const s = mediaSummary({
      info, audioIndex: null, videoBytes: 0, maxHeight: 1080, encoder: 'cpu',
      choice: { mode: 'remux', audio: 'copy' }, fallback: { mode: 'remux', audio: 'copy' },
    })
    expect(s.avgBitrate).toBe(12_000_000)
    expect(s.audio).toBeNull()
  })
})

describe('releaseSummary', () => {
  it('picks name/seeders/leechers/size; null when unknown', () => {
    const r = { name: 'Movie.2024.2160p', seeders: 12, leechers: 3, sizeBytes: 42, torrentId: '1' } as unknown as Release
    expect(releaseSummary(r)).toEqual({ name: 'Movie.2024.2160p', seeders: 12, leechers: 3, sizeBytes: 42 })
    expect(releaseSummary(undefined)).toBeNull()
  })
})

describe('encodedAheadSec', () => {
  it('fixed 6 s segments: end of the highest done segment minus the playhead', () => {
    expect(encodedAheadSec({ highestDone: 9, playhead: 30, starts: null, duration: 6000 })).toBe(30)
    expect(encodedAheadSec({ highestDone: 2, playhead: 30, starts: null, duration: 6000 })).toBe(0)
  })
  it('remux plan: uses the plan, last segment ends at the duration', () => {
    expect(encodedAheadSec({ highestDone: 1, playhead: 2, starts: [0, 5, 11], duration: 20 })).toBe(9)
    expect(encodedAheadSec({ highestDone: 2, playhead: 12, starts: [0, 5, 11], duration: 20 })).toBe(8)
  })
  it('unknown → null', () => {
    expect(encodedAheadSec({ highestDone: null, playhead: 30, starts: null, duration: 6000 })).toBeNull()
    expect(encodedAheadSec({ highestDone: 3, playhead: null, starts: null, duration: 6000 })).toBeNull()
  })
})
