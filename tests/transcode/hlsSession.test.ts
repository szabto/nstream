import { describe, it, expect, beforeAll } from 'vitest'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { HlsSession } from '../../src/transcode/hlsSession.ts'
import { probe } from '../../src/transcode/probe.ts'
import type { MediaInfo } from '../../src/transcode/probe.ts'
import { TranscodeError } from '../../src/errors.ts'
import { hasFfmpeg, makeFixtureMkv, startTime } from '../helpers/media.ts'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ns-hls-'))
const fakeInfo: MediaInfo = { duration: 60, video: { codec: 'h264', width: 1280, height: 720, hdr: false }, audio: [], subtitles: [] }

describe.skipIf(!hasFfmpeg)('HlsSession with real ffmpeg', () => {
  let input: string
  let info: MediaInfo
  beforeAll(async () => {
    input = makeFixtureMkv()
    info = await probe(input)
  }, 60_000)

  const session = (dir = tmp()) => new HlsSession({ input, info, audioIndex: 1, burnSubtitleIndex: null, dir, maxHeight: 2160, pollMs: 100 })

  it('serves segment 0 starting at PTS 0', async () => {
    const s = session()
    const file = await s.getSegment(0)
    expect(fs.existsSync(file)).toBe(true)
    expect(startTime(file)).toBeLessThan(0.1)
    await s.stop()
  })

  it('a first request for segment 3 starts encoding there with PTS 18', async () => {
    const s = session()
    const file = await s.getSegment(3)
    expect(startTime(file)).toBeGreaterThan(17.9)
    expect(startTime(file)).toBeLessThan(18.1)
    expect(s.status().startSegment).toBe(3)
    await s.stop()
  })

  it('seeking backwards restarts and keeps earlier runs servable', async () => {
    const s = session()
    const later = await s.getSegment(4)
    const first = await s.getSegment(0)
    expect(path.dirname(later)).not.toBe(path.dirname(first))
    expect(fs.existsSync(later)).toBe(true)
    expect(await s.getSegment(4)).toBe(later)
    await s.stop()
  })

  it('exposes embedded text subtitles as merged WebVTT', async () => {
    const s = session()
    // Start from 0 so the cue (1–30 s) begins inside the encoded range; the run then encodes to the end.
    await s.getSegment(0)
    for (let i = 0; i < 100 && s.status().encoding; i++) await new Promise((r) => setTimeout(r, 100))
    expect(s.subtitleVtt(0)).toContain('Hello subtitle')
    await s.stop()
  })

  it('playlist covers the whole duration', () => {
    const s = session()
    const pl = s.playlist((n) => `seg/${n}.ts`)
    expect(pl.match(/#EXTINF/g)).toHaveLength(5)
    void s.stop()
  })

  it('rejects out-of-range segments', async () => {
    const s = session()
    await expect(s.getSegment(99)).rejects.toBeInstanceOf(TranscodeError)
    await s.stop()
  })
})

describe('HlsSession process control (fake ffmpeg)', () => {
  it('times out when no segment appears', async () => {
    const s = new HlsSession({ input: 'x', info: fakeInfo, audioIndex: null, burnSubtitleIndex: null, dir: tmp(), maxHeight: 1080, pollMs: 20, segmentTimeoutMs: 200, spawn: () => spawn('sleep', ['30']) })
    await expect(s.getSegment(0)).rejects.toThrow(/Timed out/)
    await s.stop()
  })

  it('stop kills ffmpeg and removes the directory', async () => {
    const dir = tmp()
    let proc: ChildProcess | undefined
    const s = new HlsSession({ input: 'x', info: fakeInfo, audioIndex: null, burnSubtitleIndex: null, dir, maxHeight: 1080, pollMs: 20, spawn: () => (proc = spawn('sleep', ['30'])) })
    s.prewarm(0)
    expect(s.status().encoding).toBe(true)
    await s.stop()
    expect(proc!.signalCode).toBe('SIGKILL')
    expect(fs.existsSync(dir)).toBe(false)
    await expect(s.getSegment(0)).rejects.toBeInstanceOf(TranscodeError)
  })

  it('gives up after ffmpeg fails twice', async () => {
    const s = new HlsSession({ input: 'x', info: fakeInfo, audioIndex: null, burnSubtitleIndex: null, dir: tmp(), maxHeight: 1080, pollMs: 20, spawn: () => spawn('sh', ['-c', 'echo boom >&2; exit 1']) })
    await expect(s.getSegment(0)).rejects.toThrow(/failed repeatedly.*boom/s)
    await s.stop()
  })

  it('pauses the encoder when far ahead and resumes when the viewer catches up', async () => {
    const dir = tmp()
    let runDir = ''
    const signals: string[] = []
    const s = new HlsSession({
      input: 'x', info: { ...fakeInfo, duration: 600 }, audioIndex: null, burnSubtitleIndex: null, dir, maxHeight: 1080, pollMs: 20,
      spawn: (_cmd, args) => {
        runDir = path.dirname(args[args.indexOf('-hls_segment_filename') + 1])
        const p = spawn('sleep', ['30'])
        const kill = p.kill.bind(p)
        p.kill = (sig?: NodeJS.Signals | number) => { signals.push(String(sig)); return kill(sig) }
        return p
      },
    })
    s.prewarm(0)
    for (let n = 0; n <= 25; n++) fs.writeFileSync(path.join(runDir, `seg${n}.ts`), '')
    await new Promise((r) => setTimeout(r, 100))
    expect(s.status().paused).toBe(true)
    expect(signals).toContain('SIGSTOP')
    await s.getSegment(20)
    expect(s.status().paused).toBe(false)
    expect(signals).toContain('SIGCONT')
    await s.stop()
  })

  it('a newer concurrent request supersedes an older one instead of restarting against it', async () => {
    let spawnCount = 0
    const s = new HlsSession({
      input: 'x', info: { ...fakeInfo, duration: 600 }, audioIndex: null, burnSubtitleIndex: null, dir: tmp(), maxHeight: 1080, pollMs: 20,
      spawn: (_cmd, args) => {
        spawnCount++
        const outDir = path.dirname(args[args.indexOf('-hls_segment_filename') + 1])
        const start = Number(args[args.indexOf('-start_number') + 1])
        const p = spawn('sleep', ['30'])
        setTimeout(() => {
          try { fs.writeFileSync(path.join(outDir, `seg${start}.ts`), '') } catch {}
        }, 30)
        return p
      },
    })
    const p0 = s.getSegment(0)
    const p50 = s.getSegment(50)
    await expect(p0).rejects.toThrow(/superseded/)
    await expect(p50).resolves.toMatch(/seg50\.ts$/)
    expect(spawnCount).toBeLessThanOrEqual(3)
    await s.stop()
  })

  it('an older request for an already-done segment still resolves after a newer request arrives', async () => {
    let runDir = ''
    const s = new HlsSession({
      input: 'x', info: fakeInfo, audioIndex: null, burnSubtitleIndex: null, dir: tmp(), maxHeight: 1080, pollMs: 20,
      spawn: (_cmd, args) => {
        runDir = path.dirname(args[args.indexOf('-hls_segment_filename') + 1])
        return spawn('sleep', ['30'])
      },
    })
    const p0 = s.getSegment(0)
    await new Promise((r) => setTimeout(r, 30))
    fs.writeFileSync(path.join(runDir, 'seg0.ts'), '')
    const p9 = s.getSegment(9)
    const file = await p0
    expect(fs.existsSync(file)).toBe(true)
    await s.stop()
    await p9.catch(() => {})
  })
})
