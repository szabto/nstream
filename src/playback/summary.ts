import type { Release } from '../ncore/types.ts'
import type { Encoder } from '../transcode/encoders.ts'
import { outputSize, SEGMENT_SECONDS, videoBitrateKbps } from '../transcode/ffmpegArgs.ts'
import type { AudioMode, PlaybackChoice } from '../transcode/modes.ts'
import type { MediaInfo } from '../transcode/probe.ts'

/** What the viewer actually receives in one playback mode (player stats panel). */
export interface OutputSummary {
  /** Video encoder backend when transcoding; null = the original video stream (direct / remux). */
  encoder: Encoder | null
  width: number
  height: number
  /** Target video bitrate (bits/s) when transcoding; null for the original stream. */
  videoBitrate: number | null
  audio: AudioMode
  /** Output audio channels; null without an audio track. */
  audioChannels: number | null
}

/** Source file + chosen output, for the player's stats panel. */
export interface MediaSummary {
  container: string
  videoCodec: string
  width: number
  height: number
  bitDepth: number
  hdr: boolean
  dvProfile: number | null
  /** Average source bitrate (bits/s): file size ÷ duration (probe's format bitrate as fallback). */
  avgBitrate: number | null
  sizeBytes: number
  /** The chosen source audio track; null when none plays. */
  audio: { codec: string; profile: string | null; channels: number; lang: string | null } | null
  output: OutputSummary
  /** What the session's HLS playlist delivers (differs from `output` only in direct mode — the fallback). */
  fallbackOutput: OutputSummary
}

export interface ReleaseSummary {
  name: string
  seeders: number
  leechers: number
  sizeBytes: number
}

type Choice = Pick<PlaybackChoice, 'mode' | 'audio'>

export function outputSummary(choice: Choice, info: MediaInfo, audioIndex: number | null, maxHeight: number, encoder: Encoder): OutputSummary {
  const track = audioIndex === null ? undefined : info.audio.find((a) => a.index === audioIndex)
  // Mirrors ffmpegArgs / remuxArgs: AAC is downmixed to stereo, EAC3 to at most 5.1.
  const audioChannels = !track ? null : choice.audio === 'aac' ? 2 : choice.audio === 'eac3' ? Math.min(track.channels, 6) : track.channels
  if (choice.mode !== 'transcode') {
    return { encoder: null, width: info.video.width, height: info.video.height, videoBitrate: null, audio: choice.audio, audioChannels }
  }
  const size = outputSize(info.video.width, info.video.height, maxHeight)
  return { encoder, ...size, videoBitrate: videoBitrateKbps(size.height) * 1000, audio: choice.audio, audioChannels }
}

export function mediaSummary(o: {
  info: MediaInfo
  audioIndex: number | null
  videoBytes: number
  maxHeight: number
  encoder: Encoder
  choice: Choice
  fallback: Choice
}): MediaSummary {
  const { info } = o
  const track = o.audioIndex === null ? undefined : info.audio.find((a) => a.index === o.audioIndex)
  const avgBitrate = o.videoBytes > 0 && info.duration > 0 ? Math.round((o.videoBytes * 8) / info.duration) : info.bitRate
  return {
    container: info.container,
    videoCodec: info.video.codec,
    width: info.video.width,
    height: info.video.height,
    bitDepth: info.video.bitDepth,
    hdr: info.video.hdr,
    dvProfile: info.video.dvProfile,
    avgBitrate,
    sizeBytes: o.videoBytes,
    audio: track ? { codec: track.codec, profile: track.profile, channels: track.channels, lang: track.lang } : null,
    output: outputSummary(o.choice, info, o.audioIndex, o.maxHeight, o.encoder),
    fallbackOutput: outputSummary(o.fallback, info, o.audioIndex, o.maxHeight, o.encoder),
  }
}

export function releaseSummary(r: Release | null | undefined): ReleaseSummary | null {
  return r ? { name: r.name, seeders: r.seeders, leechers: r.leechers, sizeBytes: r.sizeBytes } : null
}

/**
 * Seconds of finished HLS segments ahead of the playhead (0 when the encoder is behind it), or
 * null when unknown. `starts`: a remux plan's segment start times; null = fixed SEGMENT_SECONDS.
 */
export function encodedAheadSec(o: { highestDone: number | null; playhead: number | null; starts: number[] | null; duration: number }): number | null {
  if (o.highestDone === null || o.playhead === null) return null
  const n = o.highestDone
  const end = o.starts ? (o.starts[n + 1] ?? o.duration) : Math.min((n + 1) * SEGMENT_SECONDS, o.duration)
  return Math.max(0, end - o.playhead)
}
