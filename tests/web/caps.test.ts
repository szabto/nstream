import { it, expect, describe } from 'vitest'
import { browserCaps, tizenCaps, MIME } from '../../web/src/player/caps.ts'

describe('tizenCaps', () => {
  it('advertises the 2024 Samsung decoders using the server tokens (no DTS/TrueHD)', () => {
    const c = tizenCaps({ hdrTv: null })
    expect(c.client).toBe('tizen')
    expect(c.video).toEqual(expect.arrayContaining(['h264', 'hevc', 'hevc10', 'av1', 'av110', 'vp9']))
    expect(c.audio).toEqual(expect.arrayContaining(['aac', 'ac3', 'eac3', 'mp3', 'opus', 'flac', 'pcm_s16le', 'pcm_s24le']))
    expect(c.audio).not.toContain('dts')
    expect(c.audio).not.toContain('truehd')
    expect(c.containers).toEqual(['mkv', 'mp4', 'ts'])
    expect(c.hdr).toBe(true) // unknown → assume the HDR panel the app targets
  })

  it('takes HDR support from the TV when it reports it', () => {
    expect(tizenCaps({ hdrTv: false }).hdr).toBe(false)
    expect(tizenCaps({ hdrTv: true }).hdr).toBe(true)
  })
})

describe('browserCaps', () => {
  const probe = (supported: string[]) => (mime: string) => supported.includes(mime)

  it('H.264 + AAC + MP3 baseline even when probing is unavailable', () => {
    expect(browserCaps({ isTypeSupported: null, hdrDisplay: false })).toEqual({
      client: 'browser', video: ['h264'], hdr: false, audio: ['aac', 'mp3'], containers: [],
    })
  })

  it('adds HEVC / HEVC 10-bit / AC-3 when MSE supports them; never EAC3 (hls.js cannot demux EC-3 in TS)', () => {
    const c = browserCaps({ isTypeSupported: probe([MIME.h264, MIME.hevc, MIME.hevc10, MIME.aac, MIME.ac3, MIME.eac3]), hdrDisplay: true })
    expect(c.video).toEqual(['h264', 'hevc', 'hevc10'])
    expect(c.audio).toEqual(['aac', 'mp3', 'ac3'])
    expect(c.hdr).toBe(true)
    expect(c.containers).toEqual([])
  })

  it('never advertises AV1/VP9: remux segments are MPEG-TS, which hls.js only demuxes for H.264/HEVC', () => {
    const c = browserCaps({ isTypeSupported: probe([MIME.h264, MIME.av1]), hdrDisplay: false })
    expect(c.video).toEqual(['h264'])
  })

  it('HDR needs both an HDR display and a 10-bit HEVC decoder', () => {
    expect(browserCaps({ isTypeSupported: probe([MIME.h264, MIME.hevc]), hdrDisplay: true }).hdr).toBe(false)
    expect(browserCaps({ isTypeSupported: probe([MIME.h264, MIME.hevc10]), hdrDisplay: false }).hdr).toBe(false)
  })

  it('a throwing probe counts as unsupported', () => {
    const c = browserCaps({ isTypeSupported: () => { throw new Error('nope') }, hdrDisplay: false })
    expect(c.video).toEqual(['h264'])
  })
})
