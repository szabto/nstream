import type { ClientCaps } from '../../../src/transcode/modes.ts'
import { getAvPlay, tvHdrSupport } from './avplay.ts'

export type { ClientCaps }

/**
 * MSE probe strings. hls.js transmuxes the server's MPEG-TS segments to fragmented MP4, so the
 * MP4 codec strings are what decides whether the browser can play a stream-copied track.
 */
export const MIME = {
  h264: 'video/mp4; codecs="avc1.640028"',
  hevc: 'video/mp4; codecs="hvc1.1.6.L153.B0"',
  hevc10: 'video/mp4; codecs="hvc1.2.4.L153.B0"',
  av1: 'video/mp4; codecs="av01.0.08M.08"',
  aac: 'audio/mp4; codecs="mp4a.40.2"',
  ac3: 'audio/mp4; codecs="ac-3"',
  eac3: 'audio/mp4; codecs="ec-3"',
} as const

/**
 * 2024 Samsung TVs (Tizen 8/9) through AVPlay. Tokens match src/transcode/modes.ts exactly:
 * video = ffprobe codec name (+ bit depth above 8), audio = ffprobe codec names. DTS and TrueHD
 * are deliberately absent — these TVs cannot decode them, so the server converts them to EAC3.
 */
export function tizenCaps(probe: { hdrTv: boolean | null }): ClientCaps {
  return {
    client: 'tizen',
    video: ['h264', 'hevc', 'hevc10', 'av1', 'av110', 'vp9', 'vp910'],
    hdr: probe.hdrTv ?? true,
    audio: ['aac', 'ac3', 'eac3', 'mp3', 'opus', 'flac', 'pcm_s16le', 'pcm_s24le', 'pcm_s16be', 'pcm_s24be'],
    containers: ['mkv', 'mp4', 'ts'],
  }
}

/**
 * A browser plays remux/transcode HLS through hls.js. Its MPEG-TS demuxer handles H.264 and HEVC
 * video and AAC / MP3 / AC-3 audio — not AV1, VP9 or E-AC-3 — so only those are ever advertised,
 * each only when MSE can decode it.
 */
export function browserCaps(probe: { isTypeSupported: ((mime: string) => boolean) | null; hdrDisplay: boolean }): ClientCaps {
  const can = (mime: string): boolean => {
    try {
      return probe.isTypeSupported?.(mime) === true
    } catch {
      return false
    }
  }
  const video = ['h264']
  if (can(MIME.hevc)) video.push('hevc')
  if (can(MIME.hevc10)) video.push('hevc10')
  const audio = ['aac', 'mp3']
  if (can(MIME.ac3)) audio.push('ac3')
  return { client: 'browser', video, hdr: probe.hdrDisplay && video.includes('hevc10'), audio, containers: [] }
}

type MseWindow = Window & {
  MediaSource?: { isTypeSupported?: (m: string) => boolean }
  ManagedMediaSource?: { isTypeSupported?: (m: string) => boolean }
}

let cached: ClientCaps | null = null

/** What this client can play, sent with every session start. Computed once per page load. */
export function detectCaps(): ClientCaps {
  if (cached) return cached
  if (getAvPlay()) {
    cached = tizenCaps({ hdrTv: tvHdrSupport() })
    return cached
  }
  const w = typeof window === 'undefined' ? undefined : (window as MseWindow)
  const mse = w?.MediaSource ?? w?.ManagedMediaSource
  let hdrDisplay = false
  try {
    hdrDisplay = w?.matchMedia?.('(dynamic-range: high)').matches === true
  } catch {
    /* keep false */
  }
  cached = browserCaps({ isTypeSupported: mse?.isTypeSupported ? (m) => mse.isTypeSupported!(m) : null, hdrDisplay })
  return cached
}
