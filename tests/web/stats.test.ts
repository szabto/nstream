import { describe, it, expect } from 'vitest'
import {
  buildStats, channelLabel, codecLabel, containerLabel, dynamicRangeLabel, encoderLabel, formatBitrate, resolutionLabel, statsVisible,
} from '../../web/src/player/stats.ts'
import type { StatsInput } from '../../web/src/player/stats.ts'
import type { PlaybackStatus, SessionInfo } from '../../web/src/api.ts'

describe('formatters', () => {
  it('formats bitrates', () => {
    expect(formatBitrate(12_345_678)).toBe('12.3 Mbps')
    expect(formatBitrate(640_000)).toBe('640 kbps')
    expect(formatBitrate(null)).toBe('—')
    expect(formatBitrate(0)).toBe('—')
  })
  it('labels channels', () => {
    expect(channelLabel(8)).toBe('7.1')
    expect(channelLabel(6)).toBe('5.1')
    expect(channelLabel(2)).toBe('stereo')
    expect(channelLabel(1)).toBe('mono')
    expect(channelLabel(null)).toBe('—')
  })
  it('labels codecs, containers, encoders', () => {
    expect(codecLabel('h264')).toBe('H.264')
    expect(codecLabel('hevc')).toBe('HEVC')
    expect(codecLabel('eac3')).toBe('E-AC-3')
    expect(codecLabel('truehd')).toBe('TrueHD')
    expect(codecLabel('opus')).toBe('OPUS')
    expect(containerLabel('matroska')).toBe('MKV')
    expect(containerLabel('mov')).toBe('MP4')
    expect(containerLabel('mpegts')).toBe('TS')
    expect(containerLabel('avi')).toBe('AVI')
    expect(encoderLabel('videotoolbox')).toBe('VideoToolbox')
    expect(encoderLabel('nvenc')).toBe('NVENC')
    expect(encoderLabel('cpu')).toBe('CPU (x264)')
  })
  it('labels resolution and dynamic range', () => {
    expect(resolutionLabel(3840, 2160)).toBe('3840×2160 (2160p)')
    expect(resolutionLabel(1920, 800)).toBe('1920×800 (1080p)')
    expect(resolutionLabel(0, 0)).toBe('—')
    expect(dynamicRangeLabel(true, 8)).toBe('Dolby Vision P8')
    expect(dynamicRangeLabel(true, null)).toBe('HDR')
    expect(dynamicRangeLabel(false, null)).toBe('SDR')
  })
})

describe('statsVisible', () => {
  it('always on the TV (follows the controls); browser per the i-key toggle', () => {
    expect(statsVisible(true, false)).toBe(true)
    expect(statsVisible(false, false)).toBe(false)
    expect(statsVisible(false, true)).toBe(true)
  })
})

const session = {
  mode: 'transcode',
  modeReason: 'HDR video on a client without HDR support',
  audioMode: 'aac',
  clientName: 'Samsung TV',
  hlsTimeOffset: 0,
  media: {
    container: 'matroska', videoCodec: 'hevc', width: 3840, height: 2160, bitDepth: 10, hdr: true, dvProfile: null,
    avgBitrate: 20_000_000, sizeBytes: 15e9,
    audio: { codec: 'eac3', profile: null, channels: 6, lang: 'hun' },
    output: { encoder: 'videotoolbox', width: 1920, height: 1080, videoBitrate: 8_000_000, audio: 'aac', audioChannels: 2 },
    fallbackOutput: { encoder: 'videotoolbox', width: 1920, height: 1080, videoBitrate: 8_000_000, audio: 'aac', audioChannels: 2 },
  },
  release: { name: 'Movie.2024.2160p.HUN', seeders: 12, leechers: 3, sizeBytes: 15e9 },
} as unknown as SessionInfo

const status: PlaybackStatus = {
  sessionId: 's', peers: 7, downloadSpeed: 2 * 1024 ** 2, uploadSpeed: 300 * 1024, progress: 0.123, encoding: true, paused: false,
  segmentsDone: 42, lastError: null, encodedAheadSec: 30,
  storage: { mode: 'rolling', memoryBytes: 512 * 1024 ** 2, memoryLimitBytes: 2 * 1024 ** 3, spilledBytes: 0 },
  window: { fromSec: 600, playheadSec: 660, toSec: 720, durationSec: 6000 },
}

const base: StatsInput = {
  title: 'Movie', year: 2024, session, mode: 'transcode', modeReason: session.modeReason, fallback: false,
  engine: 'hls', status, availability: { available: true, bestSeeders: 12, checkedAt: 0 }, subtitle: 'Magyar', bufferAheadSec: 18.4,
}

const rows = (input: StatsInput) => Object.fromEntries(buildStats(input).flatMap((s) => s.rows.map((r) => [`${s.title}/${r.label}`, r.value])))

describe('buildStats', () => {
  it('assembles every section', () => {
    expect(buildStats(base).map((s) => s.title)).toEqual(['Movie', 'Playback', 'Video', 'Audio', 'Torrent', 'Session'])
    expect(rows(base)).toEqual({
      'Movie/Title': 'Movie (2024)',
      'Movie/Release': 'Movie.2024.2160p.HUN',
      'Playback/Mode': 'Transcoded — HDR video on a client without HDR support',
      'Playback/Engine': 'hls.js',
      'Playback/Device': 'Samsung TV',
      'Video/Source': 'HEVC 10-bit · 3840×2160 (2160p) · HDR · MKV',
      'Video/Source bitrate': '20.0 Mbps avg',
      'Video/Output': 'VideoToolbox H.264 · 1920×1080 (1080p) · 8.0 Mbps',
      'Audio/Source': 'E-AC-3 5.1 · HUN',
      'Audio/Output': 'AAC stereo',
      'Audio/Subtitle': 'Magyar',
      'Torrent/nCore': '12 seeders · 3 leechers',
      'Torrent/Availability': 'Available (best 12 seeders)',
      'Torrent/Peers': '7',
      'Torrent/Speed': '↓ 2.0 MB/s · ↑ 300 KB/s',
      'Torrent/File': '12.3%',
      'Torrent/Buffer ahead': '18 s',
      'Torrent/Window': '10:00 – 12:00',
      'Torrent/Memory': '512 MB / 2.0 GB',
      'Session/Segments ready': '42 (30 s encoded ahead)',
      'Session/Encoder': 'running',
      'Session/Last error': '—',
    })
  })

  it('direct play: original output, no rolling rows in full mode; unknowns are "—"', () => {
    const direct = {
      ...session, mode: 'direct', audioMode: 'copy',
      media: { ...session.media, output: { encoder: null, width: 3840, height: 2160, videoBitrate: null, audio: 'copy', audioChannels: 6 } },
      release: null,
    } as unknown as SessionInfo
    const r = rows({
      ...base, session: direct, mode: 'direct', modeReason: 'Original file', engine: 'avplay', year: null, availability: null,
      subtitle: null, bufferAheadSec: null,
      status: { ...status, encoding: false, encodedAheadSec: null, storage: { ...status.storage, mode: 'full' }, window: null, lastError: 'boom' },
    })
    expect(r['Movie/Title']).toBe('Movie')
    expect(r['Movie/Release']).toBe('—')
    expect(r['Playback/Engine']).toBe('AVPlay (native)')
    expect(r['Video/Output']).toBe('Original')
    expect(r['Audio/Output']).toBe('Copy (E-AC-3 5.1)')
    expect(r['Audio/Subtitle']).toBe('Off')
    expect(r['Torrent/nCore']).toBe('—')
    expect(r['Torrent/Availability']).toBe('—')
    expect(r['Torrent/Buffer ahead']).toBe('—')
    expect(r['Torrent/Window']).toBeUndefined()
    expect(r['Torrent/Memory']).toBeUndefined()
    expect(r['Session/Segments ready']).toBe('42')
    expect(r['Session/Encoder']).toBe('idle')
    expect(r['Session/Last error']).toBe('boom')
  })

  it('AVPlay fallback shows the HLS output', () => {
    const direct = { ...session, mode: 'direct', media: { ...session.media, output: { ...session.media.output, encoder: null } } } as unknown as SessionInfo
    expect(rows({ ...base, session: direct, mode: 'transcode', fallback: true, engine: 'avplay' })['Video/Output']).toMatch(/^VideoToolbox/)
  })

  it('no session / status yet: still renders with dashes', () => {
    const r = rows({ ...base, session: null, status: null })
    expect(r['Video/Source']).toBe('—')
    expect(r['Torrent/Peers']).toBe('—')
    expect(r['Session/Encoder']).toBe('—')
  })
})
