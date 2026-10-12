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
