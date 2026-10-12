import path from 'node:path'
import type { MediaInfo } from './probe.ts'

export const SEGMENT_SECONDS = 6

/** Codecs Apple VideoToolbox can decode in hardware; others take the CPU path. */
const VT_DECODABLE = new Set(['h264', 'hevc', 'vp9', 'av1', 'mpeg2video', 'prores'])

export interface TranscodeJob {
  input: string
  info: MediaInfo
  startSegment: number
  audioIndex: number | null
  burnSubtitleIndex: number | null
  textSubtitleIndexes: number[]
  outDir: string
  maxHeight: number
}

const even = (n: number): number => Math.round(n / 2) * 2

export function outputSize(width: number, height: number, maxHeight: number): { width: number; height: number } {
  if (height <= maxHeight) return { width: even(width), height: even(height) }
  return { width: even((width * maxHeight) / height), height: even(maxHeight) }
}

export function videoBitrateKbps(height: number): number {
  if (height >= 1500) return 20000
  if (height >= 1000) return 8000
  if (height >= 700) return 5000
  return 2500
}

export function buildFfmpegArgs(job: TranscodeJob): string[] {
  const { info, startSegment: S } = job
  const { width, height } = outputSize(info.video.width, info.video.height, job.maxHeight)
  const hw = VT_DECODABLE.has(info.video.codec)
  const kbps = videoBitrateKbps(height)

  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y']
  if (S > 0) args.push('-ss', String(S * SEGMENT_SECONDS))
  args.push('-copyts', '-start_at_zero')
  if (hw) args.push('-hwaccel', 'videotoolbox', '-hwaccel_output_format', 'videotoolbox_vld')
  args.push('-i', job.input)

  const tonemap = info.video.hdr ? ':color_matrix=bt709:color_primaries=bt709:color_transfer=bt709' : ''
  const scale = hw ? `scale_vt=w=${width}:h=${height}${tonemap}` : `scale=${width}:${height},format=nv12`

  if (job.burnSubtitleIndex !== null) {
    const base = hw ? `${scale},hwdownload,format=nv12` : scale
    args.push(
      '-filter_complex',
      `[0:v:0]${base}[base];[0:s:${job.burnSubtitleIndex}]scale=${width}:${height}[sub];[base][sub]overlay=eof_action=pass[v]`,
      '-map',
      '[v]',
    )
  } else {
    args.push('-map', '0:v:0', '-vf', scale)
  }

  args.push(
    '-c:v', 'h264_videotoolbox',
    '-profile:v', 'high',
    '-b:v', `${kbps}k`,
    '-maxrate', `${Math.round(kbps * 1.5)}k`,
    '-bufsize', `${kbps * 2}k`,
    '-force_key_frames', `expr:gte(t,(n_forced+${S})*${SEGMENT_SECONDS})`,
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
  )

  if (job.audioIndex !== null) args.push('-map', `0:a:${job.audioIndex}`, '-c:a', 'aac', '-ac', '2', '-b:a', '192k')

  args.push(
    '-muxdelay', '0', '-muxpreload', '0',
    '-f', 'hls',
    '-hls_time', String(SEGMENT_SECONDS),
    '-hls_list_size', '0',
    '-hls_playlist_type', 'event',
    '-hls_flags', 'temp_file',
    '-start_number', String(S),
    '-hls_segment_filename', path.join(job.outDir, 'seg%d.ts'),
    path.join(job.outDir, 'index.m3u8'),
  )

  for (const i of job.textSubtitleIndexes) {
    args.push('-map', `0:s:${i}`, '-c:s', 'webvtt', '-flush_packets', '1', '-f', 'webvtt', path.join(job.outDir, `sub${i}.vtt`))
  }
  return args
}
