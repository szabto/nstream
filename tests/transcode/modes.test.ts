import { describe, it, expect } from 'vitest'
import { BROWSER_DEFAULT_CAPS, choosePlayback, videoCapToken } from '../../src/transcode/modes.ts'
import type { ClientCaps, PlaybackChoice } from '../../src/transcode/modes.ts'
import type { MediaInfo, VideoInfo } from '../../src/transcode/probe.ts'

const TIZEN: ClientCaps = {
  client: 'tizen',
  video: ['h264', 'hevc', 'hevc10', 'av1', 'vp9'],
  hdr: true,
  audio: ['aac', 'ac3', 'eac3', 'mp3'],
  containers: ['mkv', 'mp4', 'ts'],
}
const TIZEN_SDR: ClientCaps = { ...TIZEN, hdr: false }
const TIZEN_8BIT: ClientCaps = { ...TIZEN, video: ['h264', 'hevc'] }
const TIZEN_DTS: ClientCaps = { ...TIZEN, audio: [...TIZEN.audio, 'dts'] }
const BROWSER = BROWSER_DEFAULT_CAPS
const BROWSER_OPUS: ClientCaps = { ...BROWSER, audio: ['aac', 'mp3', 'opus'] }

const H264: Partial<VideoInfo> = {}
const H264_10: Partial<VideoInfo> = { bitDepth: 10, pixFmt: 'yuv420p10le' }
const H264_J420: Partial<VideoInfo> = { pixFmt: 'yuvj420p' }
const H264_422: Partial<VideoInfo> = { pixFmt: 'yuv422p' }
const H264_444: Partial<VideoInfo> = { pixFmt: 'yuv444p' }
const H264_NOFMT: Partial<VideoInfo> = { pixFmt: null }
const HEVC10_HDR: Partial<VideoInfo> = { codec: 'hevc', bitDepth: 10, hdr: true }
const HEVC8: Partial<VideoInfo> = { codec: 'hevc' }
const DV5: Partial<VideoInfo> = { codec: 'hevc', bitDepth: 10, hdr: true, dvProfile: 5, dvCompatId: 0 }
const DV81: Partial<VideoInfo> = { codec: 'hevc', bitDepth: 10, hdr: true, dvProfile: 8, dvCompatId: 1 }
const DV82: Partial<VideoInfo> = { codec: 'hevc', bitDepth: 10, hdr: true, dvProfile: 8, dvCompatId: 2 }
const DV7: Partial<VideoInfo> = { codec: 'hevc', bitDepth: 10, hdr: true, dvProfile: 7, dvCompatId: 6 }
const VC1: Partial<VideoInfo> = { codec: 'vc1' }
const AV1: Partial<VideoInfo> = { codec: 'av1' }
const VP9: Partial<VideoInfo> = { codec: 'vp9' }

function media(video: Partial<VideoInfo>, audioCodec: string | null, container = 'matroska'): MediaInfo {
  return {
    duration: 600,
    container,
    bitRate: null,
    startTime: 0,
    video: { codec: 'h264', width: 1920, height: 1080, hdr: false, bitDepth: 8, dvProfile: null, dvCompatId: null, pixFmt: 'yuv420p', ...video },
    audio: audioCodec ? [{ index: 0, lang: 'eng', codec: audioCodec, profile: null, channels: 6, title: null, isDefault: true }] : [],
    subtitles: [],
  }
}

type Row = [
  name: string,
  video: Partial<VideoInfo>,
  audio: string | null,
  container: string,
  caps: ClientCaps,
  opts: { burn?: boolean; force?: boolean; keyframes?: boolean },
  expected: Pick<PlaybackChoice, 'mode' | 'audio'>,
]

const table: Row[] = [
  // forced / burned subtitles always transcode
  ['force transcode wins over direct', HEVC10_HDR, 'eac3', 'matroska', TIZEN, { force: true }, { mode: 'transcode', audio: 'aac' }],
  ['burned image subtitle wins over remux', H264, 'aac', 'matroska', BROWSER, { burn: true }, { mode: 'transcode', audio: 'aac' }],
  // video capability
  ['browser cannot decode HEVC', HEVC8, 'aac', 'matroska', BROWSER, {}, { mode: 'transcode', audio: 'aac' }],
  ['browser cannot decode 10-bit H.264', H264_10, 'aac', 'matroska', BROWSER, {}, { mode: 'transcode', audio: 'aac' }],
  ['browser H.264 4:2:0 full-range (yuvj420p) → remux', H264_J420, 'aac', 'matroska', BROWSER, {}, { mode: 'remux', audio: 'copy' }],
  ['browser cannot decode 4:2:2 H.264', H264_422, 'aac', 'matroska', BROWSER, {}, { mode: 'transcode', audio: 'aac' }],
  ['browser cannot decode 4:4:4 H.264', H264_444, 'aac', 'matroska', BROWSER, {}, { mode: 'transcode', audio: 'aac' }],
  ['tizen 4:2:2 H.264 transcodes too', H264_422, 'eac3', 'matroska', TIZEN, {}, { mode: 'transcode', audio: 'aac' }],
  ['H.264 with unknown pixel format is not assumed decodable', H264_NOFMT, 'aac', 'matroska', BROWSER, {}, { mode: 'transcode', audio: 'aac' }],
  ['unknown codec (VC-1) transcodes', VC1, 'ac3', 'matroska', TIZEN, {}, { mode: 'transcode', audio: 'aac' }],
  ['10-bit HEVC needs hevc10', HEVC10_HDR, 'eac3', 'matroska', TIZEN_8BIT, {}, { mode: 'transcode', audio: 'aac' }],
  ['HDR on an SDR-only client transcodes (tone-mapped)', HEVC10_HDR, 'eac3', 'matroska', TIZEN_SDR, {}, { mode: 'transcode', audio: 'aac' }],
  // Dolby Vision
  ['DV profile 5 is never direct', DV5, 'eac3', 'matroska', TIZEN, {}, { mode: 'transcode', audio: 'aac' }],
  ['DV profile 5 is never remuxed either', DV5, 'truehd', 'matroska', TIZEN, {}, { mode: 'transcode', audio: 'aac' }],
  ['DV 8.1 plays as HDR10', DV81, 'eac3', 'matroska', TIZEN, {}, { mode: 'direct', audio: 'copy' }],
  ['DV 7 plays as HDR10', DV7, 'eac3', 'matroska', TIZEN, {}, { mode: 'direct', audio: 'copy' }],
  ['DV 8.1 on an SDR client transcodes', DV81, 'eac3', 'matroska', TIZEN_SDR, {}, { mode: 'transcode', audio: 'aac' }],
  ['DV 8.2 has an SDR base layer', DV82, 'eac3', 'matroska', TIZEN_SDR, {}, { mode: 'direct', audio: 'copy' }],
  // direct play (Tizen only)
  ['tizen HEVC 10-bit HDR10 MKV + EAC3 → direct', HEVC10_HDR, 'eac3', 'matroska', TIZEN, {}, { mode: 'direct', audio: 'copy' }],
  ['tizen MP4 container → direct', H264, 'aac', 'mov', TIZEN, {}, { mode: 'direct', audio: 'copy' }],
  ['tizen TS container → direct', H264, 'ac3', 'mpegts', TIZEN, {}, { mode: 'direct', audio: 'copy' }],
  ['tizen with no audio track → direct', H264, null, 'matroska', TIZEN, {}, { mode: 'direct', audio: 'copy' }],
  ['tizen DTS when the TV claims DTS → direct', H264, 'dts', 'matroska', TIZEN_DTS, {}, { mode: 'direct', audio: 'copy' }],
  ['tizen direct does not need keyframes', H264, 'eac3', 'matroska', TIZEN, { keyframes: false }, { mode: 'direct', audio: 'copy' }],
  // remux
  ['tizen TrueHD → remux, EAC3', HEVC10_HDR, 'truehd', 'matroska', TIZEN, {}, { mode: 'remux', audio: 'eac3' }],
  ['tizen DTS → remux, EAC3', HEVC10_HDR, 'dts', 'matroska', TIZEN, {}, { mode: 'remux', audio: 'eac3' }],
  ['tizen unsupported container → remux, audio copied', H264, 'ac3', 'avi', TIZEN, {}, { mode: 'remux', audio: 'copy' }],
  ['tizen unsupported container + DTS-capable → remux, DTS copied', H264, 'dts', 'avi', TIZEN_DTS, {}, { mode: 'remux', audio: 'copy' }],
  ['browser H.264 + AC3 → remux, AAC', H264, 'ac3', 'matroska', BROWSER, {}, { mode: 'remux', audio: 'aac' }],
  ['browser H.264 + AAC → remux, copy', H264, 'aac', 'matroska', BROWSER, {}, { mode: 'remux', audio: 'copy' }],
  ['browser H.264 + MP3 → remux, copy', H264, 'mp3', 'matroska', BROWSER, {}, { mode: 'remux', audio: 'copy' }],
  ['browser never direct-plays, even MP4 + AAC', H264, 'aac', 'mov', BROWSER, {}, { mode: 'remux', audio: 'copy' }],
  ['browser with no audio → remux', H264, null, 'matroska', BROWSER, {}, { mode: 'remux', audio: 'copy' }],
  ['opus is not copied into MPEG-TS even if decodable', H264, 'opus', 'matroska', BROWSER_OPUS, {}, { mode: 'remux', audio: 'aac' }],
  // AV1 / VP9 cannot be stream-copied into MPEG-TS segments
  ['tizen AV1 MKV + EAC3 → direct', AV1, 'eac3', 'matroska', TIZEN, {}, { mode: 'direct', audio: 'copy' }],
  ['tizen AV1 + TrueHD → transcode, not remux', AV1, 'truehd', 'matroska', TIZEN, {}, { mode: 'transcode', audio: 'aac' }],
  ['tizen VP9 + DTS → transcode, not remux', VP9, 'dts', 'matroska', TIZEN, {}, { mode: 'transcode', audio: 'aac' }],
  ['tizen AV1 in an unsupported container → transcode', AV1, 'aac', 'avi', TIZEN, {}, { mode: 'transcode', audio: 'aac' }],
  // no keyframe index
  ['tizen TrueHD without keyframes → transcode', HEVC10_HDR, 'truehd', 'matroska', TIZEN, { keyframes: false }, { mode: 'transcode', audio: 'aac' }],
  ['browser without keyframes → transcode', H264, 'ac3', 'matroska', BROWSER, { keyframes: false }, { mode: 'transcode', audio: 'aac' }],
]

describe('choosePlayback', () => {
  it.each(table)('%s', (_name, video, audio, container, caps, opts, expected) => {
    const choice = choosePlayback(media(video, audio, container), caps, {
      audioIndex: audio ? 0 : null,
      burnImageSub: opts.burn ?? false,
      forceTranscode: opts.force ?? false,
      hasKeyframes: opts.keyframes ?? true,
    })
    expect({ mode: choice.mode, audio: choice.audio }).toEqual(expected)
    expect(choice.reason.length).toBeGreaterThan(0)
  })

  it('explains why it transcodes', () => {
    const opts = { audioIndex: 0, burnImageSub: false, forceTranscode: false, hasKeyframes: true }
    expect(choosePlayback(media(DV5, 'eac3'), TIZEN, opts).reason).toMatch(/Dolby Vision profile 5/)
    expect(choosePlayback(media(HEVC8, 'aac'), BROWSER, opts).reason).toMatch(/hevc/)
    expect(choosePlayback(media(H264_422, 'aac'), BROWSER, opts).reason).toMatch(/h264 \(yuv422p\)/)
    expect(choosePlayback(media(HEVC10_HDR, 'eac3'), TIZEN_SDR, opts).reason).toMatch(/HDR/)
    expect(choosePlayback(media(H264, 'ac3'), BROWSER, { ...opts, hasKeyframes: false }).reason).toMatch(/keyframe/i)
    expect(choosePlayback(media(H264, 'ac3'), BROWSER, { ...opts, forceTranscode: true }).reason).toMatch(/forced/i)
    expect(choosePlayback(media(H264, 'ac3'), BROWSER, opts).reason).toMatch(/AAC/)
    expect(choosePlayback(media(AV1, 'truehd'), TIZEN, opts).reason).toMatch(/av1.*MPEG-TS/i)
  })

  it('a non-existent audio index behaves like no audio', () => {
    const c = choosePlayback(media(H264, 'ac3'), BROWSER, { audioIndex: 7, burnImageSub: false, forceTranscode: false, hasKeyframes: true })
    expect(c).toMatchObject({ mode: 'remux', audio: 'copy' })
  })
})

describe('videoCapToken', () => {
  it('appends the bit depth above 8 bits', () => {
    expect(videoCapToken({ codec: 'h264', bitDepth: 8, pixFmt: 'yuv420p' })).toBe('h264')
    expect(videoCapToken({ codec: 'h264', bitDepth: 8, pixFmt: 'yuvj420p' })).toBe('h264')
    expect(videoCapToken({ codec: 'h264', bitDepth: 10, pixFmt: 'yuv420p10le' })).toBe('h26410')
    expect(videoCapToken({ codec: 'hevc', bitDepth: 10, pixFmt: 'yuv420p10le' })).toBe('hevc10')
    expect(videoCapToken({ codec: 'av1', bitDepth: 10, pixFmt: 'yuv420p10le' })).toBe('av110')
  })

  it('8-bit H.264 that is not 4:2:0 gets a token no client advertises', () => {
    expect(videoCapToken({ codec: 'h264', bitDepth: 8, pixFmt: 'yuv422p' })).toBe('h264-yuv422p')
    expect(videoCapToken({ codec: 'h264', bitDepth: 8, pixFmt: 'yuv444p' })).toBe('h264-yuv444p')
    expect(videoCapToken({ codec: 'h264', bitDepth: 8, pixFmt: null })).toBe('h264-unknown')
  })
})
