import path from 'node:path'
import type { EncoderProfile } from './encoders.ts'
import { VIDEOTOOLBOX_PROFILE } from './encoders.ts'
import type { MediaInfo, VideoInfo } from './probe.ts'

export const SEGMENT_SECONDS = 6

/** Codecs Apple VideoToolbox can decode in hardware; others take the CPU path. */
const VT_DECODABLE = new Set(['h264', 'hevc', 'vp9', 'av1', 'mpeg2video', 'prores'])

/**
 * What NVDEC on the NAS's Quadro P1000 (Pascal GP107) decodes: no AV1; H.264 8-bit 4:2:0 only
 * (no Hi10P / 4:2:2); HEVC 4:2:0 8/10/12-bit; VP9. Anything else is decoded on the CPU and still
 * encoded with NVENC.
 */
function nvdecDecodable(v: VideoInfo): boolean {
  const fmt = v.pixFmt ?? ''
  if (v.codec === 'h264') return v.bitDepth <= 8 && (fmt === 'yuv420p' || fmt === 'yuvj420p')
  if (v.codec === 'hevc' || v.codec === 'vp9') return fmt === '' || fmt.startsWith('yuv420p')
  return v.codec === 'mpeg2video' || v.codec === 'vc1'
}

/** HDR→SDR on the CPU (zscale + tonemap), as Jellyfin does without a GPU tone-mapper. */
const CPU_TONEMAP = 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv'
const CUDA_TONEMAP = 'tonemap_cuda=format=nv12:p=bt709:t=bt709:m=bt709:tonemap=bt2390:peak=100:desat=0'

export interface TranscodeJob {
  input: string
  info: MediaInfo
  startSegment: number
  audioIndex: number | null
  burnSubtitleIndex: number | null
  textSubtitleIndexes: number[]
  outDir: string
  maxHeight: number
  /** Defaults to VideoToolbox (the Mac); main.ts sets the detected backend on HlsSession. */
  encoder?: EncoderProfile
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

interface VideoPipeline {
  /** Input options placed before `-i` (hardware decode). */
  hwaccel: string[]
  /** Filter chain for `-vf`. */
  vf: string
  /** Same chain ending in system-memory nv12/yuv420p frames, ready for `overlay`. */
  overlayBase: string
  codec: string[]
}

function nvencPipeline(v: VideoInfo, width: number, height: number, p: EncoderProfile): VideoPipeline {
  // A forced keyframe is only flagged as a key packet (and so starts an HLS segment) when it's an IDR.
  const codec = ['-c:v', 'h264_nvenc', '-preset', 'p4', '-tune', 'll', '-rc', 'vbr', '-forced-idr', '1']
  const cpuTonemap = v.hdr && p.zscale ? `,${CPU_TONEMAP}` : ''
  if (!nvdecDecodable(v)) {
    const vf = `scale=${width}:${height}${cpuTonemap},format=nv12`
    return { hwaccel: [], vf, overlayBase: vf, codec }
  }
  const hwaccel = ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda']
  const scale = `scale_cuda=w=${width}:h=${height}`
  if (v.hdr && p.cudaTonemap) {
    const vf = `${scale},${CUDA_TONEMAP}`
    return { hwaccel, vf, overlayBase: `${vf},hwdownload,format=nv12`, codec }
  }
  if (v.hdr && p.zscale) {
    const vf = `${scale},hwdownload,format=p010le${cpuTonemap},format=nv12`
    return { hwaccel, vf, overlayBase: vf, codec }
  }
  const vf = `${scale}:format=nv12`
  return { hwaccel, vf, overlayBase: `${vf},hwdownload,format=nv12`, codec }
}

function cpuPipeline(v: VideoInfo, width: number, height: number, p: EncoderProfile): VideoPipeline {
  const tonemap = v.hdr && p.zscale ? `,${CPU_TONEMAP}` : ''
  const vf = `scale=${width}:${height}${tonemap},format=yuv420p`
  return { hwaccel: [], vf, overlayBase: vf, codec: ['-c:v', 'libx264', '-preset', 'veryfast'] }
}

function videotoolboxPipeline(v: VideoInfo, width: number, height: number): VideoPipeline {
  const hw = VT_DECODABLE.has(v.codec)
  const tonemap = v.hdr ? ':color_matrix=bt709:color_primaries=bt709:color_transfer=bt709' : ''
  const vf = hw ? `scale_vt=w=${width}:h=${height}${tonemap}` : `scale=${width}:${height},format=nv12`
  return {
    hwaccel: hw ? ['-hwaccel', 'videotoolbox', '-hwaccel_output_format', 'videotoolbox_vld'] : [],
    vf,
    overlayBase: hw ? `${vf},hwdownload,format=nv12` : vf,
    codec: ['-c:v', 'h264_videotoolbox'],
  }
}

export function buildFfmpegArgs(job: TranscodeJob): string[] {
  const { info, startSegment: S } = job
  const { width, height } = outputSize(info.video.width, info.video.height, job.maxHeight)
  const profile = job.encoder ?? VIDEOTOOLBOX_PROFILE
  const pipe =
    profile.encoder === 'nvenc'
      ? nvencPipeline(info.video, width, height, profile)
      : profile.encoder === 'cpu'
        ? cpuPipeline(info.video, width, height, profile)
        : videotoolboxPipeline(info.video, width, height)
  const kbps = videoBitrateKbps(height)

  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y']
  if (S > 0) args.push('-ss', String(S * SEGMENT_SECONDS))
  args.push('-copyts', '-start_at_zero')
  args.push(...pipe.hwaccel)
  args.push('-i', job.input)

  if (job.burnSubtitleIndex !== null) {
    args.push(
      '-filter_complex',
      `[0:v:0]${pipe.overlayBase}[base];[0:s:${job.burnSubtitleIndex}]scale=${width}:${height}[sub];[base][sub]overlay=eof_action=pass[v]`,
      '-map',
      '[v]',
    )
  } else {
    args.push('-map', '0:v:0', '-vf', pipe.vf)
  }

  args.push(
    ...pipe.codec,
    '-profile:v', 'high',
    '-b:v', `${kbps}k`,
    '-maxrate', `${Math.round(kbps * 1.5)}k`,
    '-bufsize', `${kbps * 2}k`,
    '-force_key_frames', `expr:gte(t,(n_forced+${S})*${SEGMENT_SECONDS})`,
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
