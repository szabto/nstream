import path from 'node:path'
import { SEGMENT_SECONDS } from './ffmpegArgs.ts'
import type { AudioMode } from './modes.ts'
import type { MediaInfo } from './probe.ts'

/**
 * Keyframe-accurate remux plan, on ffmpeg's `-start_at_zero` timeline (raw timestamp minus
 * MediaInfo.startTime). starts[0] is always 0; every later start is a real video keyframe.
 */
export interface RemuxPlan {
  starts: number[]
  /** First video keyframe — the segment muxer measures `-segment_times` from it when segment 0 starts the run. */
  firstKeyframe: number
}

export interface RemuxJob {
  input: string
  info: MediaInfo
  plan: RemuxPlan
  startSegment: number
  audioIndex: number | null
  audio: AudioMode
  textSubtitleIndexes: number[]
  outDir: string
}

/**
 * Keyframes closer than this to a neighbouring keyframe are never used as segment starts: the
 * restart seek (SEEK_NUDGE) and the cut threshold (CUT_EARLY) both need a little slack around
 * the chosen keyframe.
 */
const MIN_KEYFRAME_GAP = 0.2
/** Don't start a segment in the final second (a uselessly tiny tail segment). */
const MIN_TAIL = 1
/**
 * ffmpeg's demuxer seeks `-ss` minus 3/23 s (≈0.1304 s) when the video has B-frames and the
 * container (Matroska) doesn't seek by PTS, which lands on the *previous* keyframe. Seeking a
 * hair past the planned keyframe lands exactly on it either way (verified with ffmpeg 8.1.1).
 */
export const SEEK_NUDGE = 0.135
/**
 * Every remux run adds this constant to all output timestamps. A run from the start of a file
 * with B-frames has negative video DTS (first DTS = -reorder delay, e.g. -0.083 s), which the
 * muxer would fix by shifting that run alone by the delay — so segment 0..k and restarted runs
 * would disagree by ~83 ms. With a fixed offset nothing is ever negative and every segment's PTS
 * is exactly plan start + REMUX_TS_OFFSET in every run (verified with ffmpeg 8.1.1). Players
 * (hls.js, AVPlay) anchor the timeline on the first fragment, so the offset is invisible.
 */
export const REMUX_TS_OFFSET = 2
/** `-segment_times` cut points sit slightly before the keyframe so ms rounding can't skip it. */
const CUT_EARLY = 0.05

export function planSegments(keyframes: number[], duration: number, target: number = SEGMENT_SECONDS): number[] {
  const kf = [...new Set(keyframes)].sort((a, b) => a - b)
  const starts = [0]
  kf.forEach((k, i) => {
    if (k <= 0 || k > duration - MIN_TAIL) return
    if (i > 0 && k - kf[i - 1] < MIN_KEYFRAME_GAP) return
    if (i + 1 < kf.length && kf[i + 1] - k < MIN_KEYFRAME_GAP) return
    if (k >= starts[starts.length - 1] + target - 1e-9) starts.push(k)
  })
  return starts
}

/** Index of the segment whose span contains t. */
export function segmentAt(starts: number[], t: number): number {
  let lo = 0
  let hi = starts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (starts[mid] <= t) lo = mid
    else hi = mid - 1
  }
  return lo
}

/**
 * The segment muxer measures `-segment_times` from the first packet of the video stream of this
 * run (verified empirically: absolute times are ignored even with -copyts, and the output offset
 * cancels out), i.e. from the planned start keyframe — or, for a run from segment 0, from the
 * first keyframe of the file.
 */
export function remuxSegmentTimes(plan: RemuxPlan, startSegment: number, duration: number): string {
  const origin = startSegment === 0 ? plan.firstKeyframe : plan.starts[startSegment]
  const later = plan.starts.slice(startSegment + 1).map((s) => (s - origin - CUT_EARLY).toFixed(3))
  // Without any -segment_times the muxer falls back to its 2 s default: give it a cut past the end.
  return later.length ? later.join(',') : (duration - origin + 3600).toFixed(3)
}

const ANNEXB_BSF: Record<string, string> = { h264: 'h264_mp4toannexb', hevc: 'hevc_mp4toannexb' }
/** Containers that store H.264/HEVC length-prefixed (avcC/hvcC) rather than as an Annex B byte stream. */
const LENGTH_PREFIXED = new Set(['matroska', 'mov'])

export function buildRemuxArgs(job: RemuxJob): string[] {
  const { info, plan, startSegment: S } = job
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y']
  if (S > 0) args.push('-ss', (plan.starts[S] + SEEK_NUDGE).toFixed(6))
  // -noaccurate_seek: keep converted audio from the keyframe on instead of trimming it to -ss
  // (copied audio gets the same via -copypriorss), so the run starts with A/V together.
  args.push('-noaccurate_seek', '-copyts', '-start_at_zero', '-i', job.input)

  args.push('-map', '0:v:0', '-c:v', 'copy')
  const bsf = ANNEXB_BSF[info.video.codec]
  if (bsf && LENGTH_PREFIXED.has(info.container)) args.push('-bsf:v', bsf)

  if (job.audioIndex !== null) {
    args.push('-map', `0:a:${job.audioIndex}`)
    const channels = info.audio.find((a) => a.index === job.audioIndex)?.channels ?? 2
    if (job.audio === 'copy') args.push('-c:a', 'copy', '-copypriorss:a', '1')
    else if (job.audio === 'aac') args.push('-c:a', 'aac', '-ac', '2', '-b:a', '192k')
    else args.push('-c:a', 'eac3', '-ac', String(Math.min(channels, 6)), '-b:a', '640k')
  }

  args.push(
    '-output_ts_offset', String(REMUX_TS_OFFSET),
    '-muxdelay', '0', '-muxpreload', '0',
    '-f', 'segment',
    '-segment_format', 'mpegts',
    '-segment_times', remuxSegmentTimes(plan, S, info.duration),
    '-segment_start_number', String(S),
    '-segment_list', path.join(job.outDir, 'list.csv'),
    '-segment_list_type', 'csv',
    '-segment_list_flags', '+live',
    '-reset_timestamps', '0',
    path.join(job.outDir, 'seg%d.ts'),
  )

  for (const i of job.textSubtitleIndexes) {
    args.push('-map', `0:s:${i}`, '-c:s', 'webvtt', '-flush_packets', '1', '-f', 'webvtt', path.join(job.outDir, `sub${i}.vtt`))
  }
  return args
}
