import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

/** 30 s 720p H.264 MKV, two audio tracks (hun 440 Hz, eng 880 Hz), one SRT subtitle (hun) shown 1–30 s. */
export function makeFixtureMkv(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-media-'))
  const srt = path.join(dir, 's.srt')
  fs.writeFileSync(srt, '1\n00:00:01,000 --> 00:00:30,000\nHello subtitle\n')
  const out = path.join(dir, 'fixture.mkv')
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=24',
    '-f', 'lavfi', '-i', 'sine=f=440',
    '-f', 'lavfi', '-i', 'sine=f=880',
    '-i', srt,
    '-t', '30',
    '-map', '0:v', '-map', '1:a', '-map', '2:a', '-map', '3:s',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'ac3', '-c:s', 'srt',
    '-metadata:s:a:0', 'language=hun', '-metadata:s:a:1', 'language=eng', '-metadata:s:s:0', 'language=hun',
    out,
  ])
  return out
}

export function startTime(file: string): number {
  const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=start_time', '-of', 'csv=p=0', file]).toString()
  return Number(out.trim())
}

export interface KeyframeMkvOptions {
  seconds?: number
  /** GOP length in frames (24 fps). */
  gop?: number
  /** 'hevc10' = 10-bit HEVC via VideoToolbox. */
  video?: 'h264' | 'hevc10'
  audio?: 'ac3' | 'aac' | 'eac3'
  /** Put the audio track first so the video is Matroska track number 2. */
  audioFirst?: boolean
  /** Write to a pipe (non-seekable output) so the muxer can't add a Cues index. */
  noCues?: boolean
  withSubtitle?: boolean
}

/** Small MKV with a fixed GOP (and B-frames for H.264) for keyframe-index and remux tests. */
export function makeKeyframeMkv(opts: KeyframeMkvOptions = {}): string {
  const { seconds = 10, gop = 48, video = 'h264', audio = 'ac3', audioFirst = false, noCues = false, withSubtitle = false } = opts
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-kf-'))
  const out = path.join(dir, `${video}.mkv`)
  const srt = path.join(dir, 's.srt')
  fs.writeFileSync(srt, '1\n00:00:01,000 --> 00:00:30,000\nHello subtitle\n')
  const vcodec = video === 'h264'
    ? ['-c:v', 'libx264', '-preset', 'fast', '-bf', '3', '-g', String(gop), '-keyint_min', String(gop), '-sc_threshold', '0']
    : ['-vf', 'format=p010le', '-c:v', 'hevc_videotoolbox', '-profile:v', 'main10', '-g', String(gop), '-b:v', '2M']
  const maps = audioFirst ? ['-map', '1:a', '-map', '0:v'] : ['-map', '0:v', '-map', '1:a']
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24',
    '-f', 'lavfi', '-i', 'sine=f=440:sample_rate=48000',
    ...(withSubtitle ? ['-i', srt] : []),
    '-t', String(seconds),
    ...maps, ...(withSubtitle ? ['-map', '2:s', '-c:s', 'srt'] : []),
    ...vcodec, '-c:a', audio, '-ac', '2',
  ]
  if (noCues) {
    const buf = execFileSync('ffmpeg', [...args, '-f', 'matroska', 'pipe:1'], { maxBuffer: 256 * 1024 * 1024 })
    fs.writeFileSync(out, buf)
  } else {
    execFileSync('ffmpeg', [...args, out])
  }
  return out
}

/** Video keyframe PTS (seconds) per ffprobe's packet flags. */
export function probeKeyframes(file: string): number[] {
  const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', file]).toString()
  return out.trim().split('\n').map((l) => l.split(',')).filter((f) => f[1]?.startsWith('K')).map((f) => Number(f[0])).sort((a, b) => a - b)
}

/** First video PTS (seconds) in a media file (lowest PTS among its video packets). */
export function firstVideoPts(file: string): number {
  const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file]).toString()
  return Math.min(...out.trim().split('\n').map((l) => Number(l.split(',')[0])))
}
