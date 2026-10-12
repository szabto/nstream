import { describe, it, expect } from 'vitest'
import { buildFfmpegArgs, outputSize, videoBitrateKbps } from '../../src/transcode/ffmpegArgs.ts'
import type { MediaInfo } from '../../src/transcode/probe.ts'

const info = (codec: string, w: number, h: number, hdr = false): MediaInfo => ({
  duration: 600, container: 'matroska', bitRate: null, startTime: 0,
  video: { codec, width: w, height: h, hdr, bitDepth: hdr ? 10 : 8, dvProfile: null, dvCompatId: null, pixFmt: hdr ? 'yuv420p10le' : 'yuv420p' }, audio: [], subtitles: [],
})
const job = (over: Partial<Parameters<typeof buildFfmpegArgs>[0]> = {}) => ({
  input: 'http://127.0.0.1:8080/internal/file/s1', info: info('h264', 1920, 1080), startSegment: 0, audioIndex: 0,
  burnSubtitleIndex: null, textSubtitleIndexes: [], outDir: '/tmp/run', maxHeight: 2160, ...over,
})

const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1]

describe('outputSize / bitrate', () => {
  it('keeps source size under the cap, scales down with even width', () => {
    expect(outputSize(1920, 1080, 2160)).toEqual({ width: 1920, height: 1080 })
    expect(outputSize(3840, 1608, 1080)).toEqual({ width: 2580, height: 1080 })
    expect(outputSize(1281, 721, 2160)).toEqual({ width: 1282, height: 722 })
  })
  it('bitrate tiers', () => {
    expect(videoBitrateKbps(2160)).toBe(20000)
    expect(videoBitrateKbps(1080)).toBe(8000)
    expect(videoBitrateKbps(720)).toBe(5000)
    expect(videoBitrateKbps(480)).toBe(2500)
  })
})

describe('buildFfmpegArgs', () => {
  it('hardware path from segment 0: no -ss, copyts, scale_vt, AAC stereo, HLS options', () => {
    const a = buildFfmpegArgs(job())
    expect(a).not.toContain('-ss')
    expect(a).toEqual(expect.arrayContaining(['-copyts', '-start_at_zero', '-hwaccel', 'videotoolbox', '-hwaccel_output_format', 'videotoolbox_vld']))
    expect(after(a, '-i')).toBe('http://127.0.0.1:8080/internal/file/s1')
    expect(after(a, '-vf')).toBe('scale_vt=w=1920:h=1080')
    expect(a.join(' ')).toContain('-map 0:v:0')
    expect(a.join(' ')).toContain('-map 0:a:0 -c:a aac -ac 2 -b:a 192k')
    expect(after(a, '-c:v')).toBe('h264_videotoolbox')
    expect(after(a, '-b:v')).toBe('8000k')
    expect(after(a, '-force_key_frames')).toBe('expr:gte(t,(n_forced+0)*6)')
    expect(after(a, '-start_number')).toBe('0')
    expect(after(a, '-hls_time')).toBe('6')
    expect(after(a, '-hls_flags')).toBe('temp_file')
    expect(after(a, '-hls_segment_filename')).toBe('/tmp/run/seg%d.ts')
    expect(a).toEqual(expect.arrayContaining(['-muxdelay', '0', '-muxpreload', '0']))
    expect(a).not.toContain('-color_primaries')
    expect(a).not.toContain('-color_trc')
    expect(a).not.toContain('-colorspace')
  })

  it('restart at segment 7 seeks to 42 s and offsets keyframes', () => {
    const a = buildFfmpegArgs(job({ startSegment: 7 }))
    expect(a.indexOf('-ss')).toBeLessThan(a.indexOf('-i'))
    expect(after(a, '-ss')).toBe('42')
    expect(after(a, '-force_key_frames')).toBe('expr:gte(t,(n_forced+7)*6)')
    expect(after(a, '-start_number')).toBe('7')
  })

  it('HDR source tone-maps to bt709 in scale_vt and caps resolution', () => {
    const a = buildFfmpegArgs(job({ info: info('hevc', 3840, 2160, true), maxHeight: 1080 }))
    expect(after(a, '-vf')).toBe('scale_vt=w=1920:h=1080:color_matrix=bt709:color_primaries=bt709:color_transfer=bt709')
    expect(a).not.toContain('-color_primaries')
    expect(a).not.toContain('-color_trc')
    expect(a).not.toContain('-colorspace')
  })

  it('software-decoded codecs use CPU scale and no hwaccel', () => {
    const a = buildFfmpegArgs(job({ info: info('mpeg4', 720, 400) }))
    expect(a).not.toContain('-hwaccel')
    expect(after(a, '-vf')).toBe('scale=720:400,format=nv12')
  })

  it('burns image subtitles with overlay via filter_complex', () => {
    const a = buildFfmpegArgs(job({ burnSubtitleIndex: 1 }))
    expect(a).not.toContain('-vf')
    expect(after(a, '-filter_complex')).toBe(
      '[0:v:0]scale_vt=w=1920:h=1080,hwdownload,format=nv12[base];[0:s:1]scale=1920:1080[sub];[base][sub]overlay=eof_action=pass[v]',
    )
    expect(a.join(' ')).toContain('-map [v]')
  })

  it('adds a WebVTT side output per text subtitle track', () => {
    const a = buildFfmpegArgs(job({ textSubtitleIndexes: [0, 3] })).join(' ')
    expect(a).toContain('-map 0:s:0 -c:s webvtt -flush_packets 1 -f webvtt /tmp/run/sub0.vtt')
    expect(a).toContain('-map 0:s:3 -c:s webvtt -flush_packets 1 -f webvtt /tmp/run/sub3.vtt')
  })

  it('omits audio mapping when there is no audio', () => {
    expect(buildFfmpegArgs(job({ audioIndex: null })).join(' ')).not.toContain('0:a:')
  })
})
