import type { MediaInfo, VideoInfo } from './probe.ts'

/**
 * What the client can decode. `video` tokens are the ffprobe codec name for 8-bit streams and
 * `<codec><bitDepth>` above 8 bits (e.g. 'h264', 'hevc', 'hevc10', 'av1', 'av110', 'vp9');
 * 'h264' covers 8-bit 4:2:0 only.
 * `audio` tokens are ffprobe codec names ('aac', 'ac3', 'eac3', 'opus', 'mp3', 'dts', …).
 * `containers` lists what the client can direct-play ('mkv', 'mp4', 'ts'); browsers send [].
 */
export interface ClientCaps {
  client: 'tizen' | 'browser'
  video: string[]
  hdr: boolean
  audio: string[]
  containers: string[]
}

export type PlaybackMode = 'direct' | 'remux' | 'transcode'
export type AudioMode = 'copy' | 'aac' | 'eac3'

export interface PlaybackChoice {
  mode: PlaybackMode
  audio: AudioMode
  reason: string
}

export interface ChooseOptions {
  audioIndex: number | null
  burnImageSub: boolean
  forceTranscode: boolean
  hasKeyframes: boolean
}

/** Used when a client sends no capabilities (the pre-Task-22 web player). */
export const BROWSER_DEFAULT_CAPS: ClientCaps = { client: 'browser', video: ['h264'], hdr: false, audio: ['aac', 'mp3'], containers: [] }

/** Audio codecs that can be stream-copied into MPEG-TS segments and played back by hls.js / AVPlay. */
const TS_COPYABLE_AUDIO = new Set(['aac', 'ac3', 'eac3', 'mp3', 'dts'])

/** Video codecs that remux into MPEG-TS segments (and that hls.js / AVPlay play from TS); not AV1 / VP9. */
const TS_COPYABLE_VIDEO = new Set(['h264', 'hevc'])

/** ffprobe format_name first token → client container token. */
const CONTAINER_TOKEN: Record<string, string> = { matroska: 'mkv', mov: 'mp4', mpegts: 'ts' }

/** 8-bit H.264 pixel formats every H.264 decoder handles (High profile 4:2:0). */
const H264_420 = new Set(['yuv420p', 'yuvj420p'])

export function videoCapToken(v: Pick<VideoInfo, 'codec' | 'bitDepth' | 'pixFmt'>): string {
  if (v.bitDepth > 8) return `${v.codec}${v.bitDepth}`
  // 'h264' means 8-bit 4:2:0 only: High 4:2:2 / 4:4:4 (and unknown formats) get a token no client
  // advertises, so they transcode rather than fail in the browser's / TV's decoder.
  if (v.codec === 'h264' && !H264_420.has(v.pixFmt ?? '')) return `h264-${v.pixFmt ?? 'unknown'}`
  return v.codec
}

/** Whether showing this video correctly needs an HDR display: DV with an SDR base layer (8.2) does not. */
function needsHdr(v: VideoInfo): boolean {
  return v.hdr && v.dvCompatId !== 2
}

function videoBlocker(v: VideoInfo, caps: ClientCaps): string | null {
  // Samsung TVs have no Dolby Vision decoder; profile 5 has no HDR10/SDR base layer to fall back to.
  if (v.dvProfile === 5 || v.dvCompatId === 0) return 'Dolby Vision profile 5 has no HDR10/SDR base layer'
  const token = videoCapToken(v)
  if (!caps.video.includes(token)) {
    const detail = v.bitDepth > 8 ? ` ${v.bitDepth}-bit` : token !== v.codec ? ` (${v.pixFmt ?? 'unknown pixel format'})` : ''
    return `Video ${v.codec}${detail} is not supported by this client`
  }
  if (needsHdr(v) && !caps.hdr) return 'HDR video on a client without HDR support'
  return null
}

export function choosePlayback(info: MediaInfo, caps: ClientCaps, opts: ChooseOptions): PlaybackChoice {
  const transcode = (reason: string): PlaybackChoice => ({ mode: 'transcode', audio: 'aac', reason })
  if (opts.forceTranscode) return transcode('Transcode forced by the user')
  if (opts.burnImageSub) return transcode('Image subtitles are burned into the video')
  const blocker = videoBlocker(info.video, caps)
  if (blocker) return transcode(blocker)

  const track = opts.audioIndex === null ? undefined : info.audio.find((a) => a.index === opts.audioIndex)
  const audioOk = !track || caps.audio.includes(track.codec)
  const container = CONTAINER_TOKEN[info.container] ?? info.container

  if (caps.client === 'tizen' && caps.containers.includes(container) && audioOk) {
    return { mode: 'direct', audio: 'copy', reason: 'Original file' }
  }
  if (!TS_COPYABLE_VIDEO.has(info.video.codec)) return transcode(`Video ${info.video.codec} cannot be repackaged into MPEG-TS segments`)
  if (!opts.hasKeyframes) return transcode('No usable keyframe index for remuxing')
  if (!track || (audioOk && TS_COPYABLE_AUDIO.has(track.codec))) {
    return { mode: 'remux', audio: 'copy', reason: 'Original video and audio, repackaged' }
  }
  const audio: AudioMode = caps.client === 'tizen' ? 'eac3' : 'aac'
  return { mode: 'remux', audio, reason: `Original video; audio ${track.codec} converted to ${audio === 'eac3' ? 'EAC3' : 'AAC'}` }
}
