import { describe, it, expect } from 'vitest'
import { buildRemuxArgs, planSegments, REMUX_TS_OFFSET, remuxSegmentTimes, segmentAt, SEEK_NUDGE } from '../../src/transcode/remuxArgs.ts'
import type { RemuxJob } from '../../src/transcode/remuxArgs.ts'
import type { MediaInfo } from '../../src/transcode/probe.ts'

const every = (step: number, until: number) => Array.from({ length: Math.ceil(until / step) }, (_, i) => +(i * step).toFixed(3))

describe('planSegments', () => {
  it('regular 2 s GOPs → 6 s segments, last one to the end', () => {
    expect(planSegments(every(2, 40), 40)).toEqual([0, 6, 12, 18, 24, 30, 36])
  })
  it('2.5 s GOPs → first keyframe at or after previous start + target', () => {
    expect(planSegments(every(2.5, 40), 40)).toEqual([0, 7.5, 15, 22.5, 30, 37.5])
  })
  it('irregular keyframes', () => {
    expect(planSegments([0, 1, 4.9, 6.2, 7, 13, 14], 20)).toEqual([0, 6.2, 13])
  })
  it('honours a custom target', () => {
    expect(planSegments(every(2, 20), 20, 4)).toEqual([0, 4, 8, 12, 16])
  })
  it('the first segment always starts at 0, even when the first keyframe is later', () => {
    expect(planSegments([0.083, 6.09, 12.1], 15)).toEqual([0, 6.09, 12.1])
  })
  it('skips keyframes that sit within 0.2 s of another keyframe (seek/cut ambiguity)', () => {
    expect(planSegments([0, 6, 6.1, 9, 12.05, 12.1, 18], 25)).toEqual([0, 9, 18])
  })
  it('never starts a segment in the last second', () => {
    expect(planSegments([0, 6, 12, 39.5], 40)).toEqual([0, 6, 12])
  })
  it('sorts and de-duplicates its input; no keyframes → one segment', () => {
    expect(planSegments([12, 0, 6, 6], 20)).toEqual([0, 6, 12])
    expect(planSegments([], 20)).toEqual([0])
  })
})

describe('segmentAt', () => {
  const starts = [0, 6.2, 13]
  it('returns the segment containing t', () => {
    expect(segmentAt(starts, 0)).toBe(0)
    expect(segmentAt(starts, 6.19)).toBe(0)
    expect(segmentAt(starts, 6.2)).toBe(1)
    expect(segmentAt(starts, 12.99)).toBe(1)
    expect(segmentAt(starts, 500)).toBe(2)
    expect(segmentAt(starts, -1)).toBe(0)
  })
})

const info = (codec = 'h264', container = 'matroska'): MediaInfo => ({
  duration: 40, container, bitRate: null, startTime: 0,
  video: { codec, width: 1920, height: 1080, hdr: false, bitDepth: 8, dvProfile: null, dvCompatId: null, pixFmt: 'yuv420p' },
  audio: [
    { index: 0, lang: 'eng', codec: 'truehd', profile: null, channels: 8, title: null, isDefault: true },
    { index: 1, lang: 'hun', codec: 'ac3', profile: null, channels: 6, title: null, isDefault: false },
  ],
  subtitles: [],
})
const job = (over: Partial<RemuxJob> = {}): RemuxJob => ({
  input: 'http://127.0.0.1:8080/internal/file/s1', info: info(), plan: { starts: [0, 6, 12, 18, 24, 30, 36], firstKeyframe: 0 },
  startSegment: 0, audioIndex: 1, audio: 'copy', textSubtitleIndexes: [], outDir: '/tmp/run', ...over,
})
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1]

describe('remuxSegmentTimes', () => {
  it('lists later starts relative to the run origin, nudged 50 ms early', () => {
    expect(remuxSegmentTimes({ starts: [0, 6, 12, 18], firstKeyframe: 0 }, 0, 20)).toBe('5.950,11.950,17.950')
    expect(remuxSegmentTimes({ starts: [0, 6, 12, 18], firstKeyframe: 0 }, 2, 20)).toBe('5.950')
  })
  it('measures segment 0 from the first video keyframe', () => {
    expect(remuxSegmentTimes({ starts: [0, 6.09, 12.1], firstKeyframe: 0.083 }, 0, 15)).toBe('5.957,11.967')
  })
  it('the last segment gets a cut point past the end so the muxer never splits it', () => {
    expect(remuxSegmentTimes({ starts: [0, 6, 12, 18], firstKeyframe: 0 }, 3, 20)).toBe('3602.000')
  })
})

describe('buildRemuxArgs', () => {
  it('segment 0: no seek, video copied with annex-b bsf, audio copied, segment muxer options', () => {
    const a = buildRemuxArgs(job())
    expect(a).not.toContain('-ss')
    expect(a).toEqual(expect.arrayContaining(['-noaccurate_seek', '-copyts', '-start_at_zero', '-nostdin']))
    expect(after(a, '-i')).toBe('http://127.0.0.1:8080/internal/file/s1')
    expect(after(a, '-c:v')).toBe('copy')
    expect(after(a, '-bsf:v')).toBe('h264_mp4toannexb')
    expect(a.join(' ')).toContain('-map 0:v:0')
    expect(a.join(' ')).toContain('-map 0:a:1 -c:a copy -copypriorss:a 1')
    expect(after(a, '-f')).toBe('segment')
    expect(after(a, '-segment_format')).toBe('mpegts')
    expect(after(a, '-segment_times')).toBe('5.950,11.950,17.950,23.950,29.950,35.950')
    expect(after(a, '-segment_start_number')).toBe('0')
    expect(after(a, '-segment_list')).toBe('/tmp/run/list.csv')
    expect(after(a, '-segment_list_type')).toBe('csv')
    expect(after(a, '-segment_list_flags')).toBe('+live')
    expect(after(a, '-reset_timestamps')).toBe('0')
    expect(after(a, '-muxdelay')).toBe('0')
    // Constant output offset: keeps B-frame DTS of a run from 0 non-negative, so the muxer never
    // shifts that run differently from restarted ones.
    expect(REMUX_TS_OFFSET).toBe(2)
    expect(after(a, '-output_ts_offset')).toBe('2')
    expect(a.indexOf('-output_ts_offset')).toBeLessThan(a.indexOf('-f'))
    expect(a.at(-1)).toBe('/tmp/run/seg%d.ts')
  })

  it('restart at segment 3 seeks just past the planned keyframe (beats the B-frame dts heuristic)', () => {
    const a = buildRemuxArgs(job({ startSegment: 3 }))
    expect(Number(after(a, '-ss'))).toBeCloseTo(18 + SEEK_NUDGE, 6)
    expect(a.indexOf('-ss')).toBeLessThan(a.indexOf('-i'))
    expect(after(a, '-segment_times')).toBe('5.950,11.950,17.950')
    expect(after(a, '-segment_start_number')).toBe('3')
  })

  it('HEVC gets hevc_mp4toannexb; MPEG-TS input needs no bitstream filter', () => {
    expect(after(buildRemuxArgs(job({ info: info('hevc') })), '-bsf:v')).toBe('hevc_mp4toannexb')
    expect(after(buildRemuxArgs(job({ info: info('hevc', 'mov') })), '-bsf:v')).toBe('hevc_mp4toannexb')
    expect(buildRemuxArgs(job({ info: info('h264', 'mpegts') }))).not.toContain('-bsf:v')
  })

  it('audio conversion: AAC stereo for browsers, EAC3 ≤5.1 for Tizen', () => {
    expect(buildRemuxArgs(job({ audio: 'aac' })).join(' ')).toContain('-map 0:a:1 -c:a aac -ac 2 -b:a 192k')
    expect(buildRemuxArgs(job({ audio: 'eac3', audioIndex: 0 })).join(' ')).toContain('-map 0:a:0 -c:a eac3 -ac 6 -b:a 640k')
    const stereo = info()
    stereo.audio[1].channels = 2
    expect(buildRemuxArgs(job({ info: stereo, audio: 'eac3' })).join(' ')).toContain('-c:a eac3 -ac 2 -b:a 640k')
  })

  it('no audio track → no audio mapping', () => {
    const a = buildRemuxArgs(job({ audioIndex: null }))
    expect(a.join(' ')).not.toContain('0:a:')
    expect(a).not.toContain('-c:a')
  })

  it('embedded text subtitles become WebVTT side outputs', () => {
    const a = buildRemuxArgs(job({ textSubtitleIndexes: [0, 2] }))
    const s = a.join(' ')
    expect(s).toContain('-map 0:s:0 -c:s webvtt -flush_packets 1 -f webvtt /tmp/run/sub0.vtt')
    expect(s).toContain('-map 0:s:2 -c:s webvtt -flush_packets 1 -f webvtt /tmp/run/sub2.vtt')
    expect(a.indexOf('/tmp/run/seg%d.ts')).toBeLessThan(a.indexOf('/tmp/run/sub0.vtt'))
  })
})
