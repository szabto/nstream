import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import { parseProbe } from '../../src/transcode/probe.ts'
import { TranscodeError } from '../../src/errors.ts'

const raw = JSON.parse(fs.readFileSync(new URL('../fixtures/ffprobe-hdr-mkv.json', import.meta.url), 'utf8'))

describe('parseProbe', () => {
  it('extracts duration, video, audio and subtitle tracks with type-relative indexes', () => {
    const info = parseProbe(raw)
    expect(info.duration).toBeCloseTo(8160.512)
    expect(info.video).toEqual({ codec: 'hevc', width: 3840, height: 1608, hdr: true, bitDepth: 10, dvProfile: null, dvCompatId: null, pixFmt: 'yuv420p10le' })
    expect(info.container).toBe('matroska')
    expect(info.bitRate).toBeNull()
    expect(info.startTime).toBe(0)
    expect(info.audio).toEqual([
      { index: 0, lang: 'hun', codec: 'eac3', profile: null, channels: 6, title: 'Magyar DD+ 5.1', isDefault: true },
      { index: 1, lang: 'eng', codec: 'truehd', profile: null, channels: 8, title: 'English TrueHD Atmos', isDefault: false },
      { index: 2, lang: 'eng', codec: 'ac3', profile: null, channels: 2, title: "Director's Commentary", isDefault: false },
    ])
    expect(info.subtitles).toEqual([
      { id: 'emb-0', index: 0, lang: 'hun', codec: 'subrip', title: 'Forced', forced: true, kind: 'text', external: false },
      { id: 'emb-1', index: 1, lang: 'eng', codec: 'hdmv_pgs_subtitle', title: null, forced: false, kind: 'image', external: false },
      { id: 'emb-3', index: 3, lang: 'hun', codec: 'ass', title: null, forced: false, kind: 'text', external: false },
    ])
  })

  it('detects HDR from transfer characteristics alone', () => {
    const v = { ...raw.streams[0], side_data_list: [], color_transfer: 'arib-std-b67' }
    expect(parseProbe({ ...raw, streams: [v] }).video.hdr).toBe(true)
    expect(parseProbe({ ...raw, streams: [{ ...v, color_transfer: 'bt709' }] }).video.hdr).toBe(false)
  })

  it('reads Dolby Vision profile and base-layer compatibility id from the DOVI record', () => {
    const v = {
      ...raw.streams[0],
      side_data_list: [{ side_data_type: 'DOVI configuration record', dv_profile: 8, dv_level: 6, dv_bl_signal_compatibility_id: 1 }],
    }
    expect(parseProbe({ ...raw, streams: [v] }).video).toMatchObject({ hdr: true, dvProfile: 8, dvCompatId: 1 })
    const p5 = { ...v, color_transfer: undefined, side_data_list: [{ side_data_type: 'DOVI configuration record', dv_profile: 5, dv_bl_signal_compatibility_id: 0 }] }
    expect(parseProbe({ ...raw, streams: [p5] }).video).toMatchObject({ hdr: true, dvProfile: 5, dvCompatId: 0 })
  })

  it('derives bit depth from bits_per_raw_sample or the pixel format', () => {
    const v = raw.streams[0]
    expect(parseProbe({ ...raw, streams: [{ ...v, pix_fmt: 'yuv420p' }] }).video.bitDepth).toBe(8)
    expect(parseProbe({ ...raw, streams: [{ ...v, pix_fmt: 'yuv420p12le' }] }).video.bitDepth).toBe(12)
    expect(parseProbe({ ...raw, streams: [{ ...v, pix_fmt: 'yuv420p', bits_per_raw_sample: '10' }] }).video.bitDepth).toBe(10)
    expect(parseProbe({ ...raw, streams: [{ ...v, pix_fmt: undefined }] }).video.bitDepth).toBe(8)
    expect(parseProbe({ ...raw, streams: [{ ...v, pix_fmt: 'yuv422p' }] }).video.pixFmt).toBe('yuv422p')
    expect(parseProbe({ ...raw, streams: [{ ...v, pix_fmt: undefined }] }).video.pixFmt).toBeNull()
  })

  it('reports container (first format_name token), overall bit rate, start time and audio profile', () => {
    const a = { ...raw.streams[1], profile: 'Dolby Digital Plus + Dolby Atmos' }
    const info = parseProbe({ streams: [raw.streams[0], a], format: { duration: '10', format_name: 'mov,mp4,m4a,3gp,3g2,mj2', bit_rate: '24000000', start_time: '0.042000' } })
    expect(info.container).toBe('mov')
    expect(info.bitRate).toBe(24_000_000)
    expect(info.startTime).toBeCloseTo(0.042)
    expect(info.audio[0].profile).toBe('Dolby Digital Plus + Dolby Atmos')
    expect(parseProbe({ streams: [raw.streams[0]], format: { duration: '10' } }).container).toBe('unknown')
  })

  it('falls back to the MKV DURATION tag', () => {
    const v = { ...raw.streams[0], tags: { DURATION: '01:02:03.500000000' } }
    expect(parseProbe({ streams: [v], format: {} }).duration).toBeCloseTo(3723.5)
  })

  it('throws TranscodeError without a video stream or duration', () => {
    expect(() => parseProbe({ streams: [], format: { duration: '10' } })).toThrow(TranscodeError)
    expect(() => parseProbe({ streams: [raw.streams[0]], format: {} })).toThrow(TranscodeError)
  })
})
