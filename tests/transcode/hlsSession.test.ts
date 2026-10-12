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
import { firstVideoPts, hasFfmpeg, makeFixtureMkv, makeKeyframeMkv, startTime } from '../helpers/media.ts'
import { readMkvKeyframes } from '../../src/transcode/mkvCues.ts'
import { planSegments, REMUX_TS_OFFSET } from '../../src/transcode/remuxArgs.ts'
import type { RemuxPlan } from '../../src/transcode/remuxArgs.ts'
import type { AudioMode } from '../../src/transcode/modes.ts'
import { execFileSync } from 'node:child_process'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ns-hls-'))
const fakeInfo: MediaInfo = {
  duration: 60, container: 'matroska', bitRate: null, startTime: 0,
  video: { codec: 'h264', width: 1280, height: 720, hdr: false, bitDepth: 8, dvProfile: null, dvCompatId: null, pixFmt: 'yuv420p' }, audio: [], subtitles: [],
}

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

  it('deletes segments far behind the viewer and restarts when a pruned segment is requested again', async () => {
    const dir = tmp()
    const runDirs: string[] = []
    const s = new HlsSession({
      input: 'x', info: { ...fakeInfo, duration: 600 }, audioIndex: null, burnSubtitleIndex: null, dir, maxHeight: 1080, pollMs: 20,
      spawn: (_cmd, args) => {
        const outDir = path.dirname(args[args.indexOf('-hls_segment_filename') + 1])
        const start = Number(args[args.indexOf('-start_number') + 1])
        runDirs.push(outDir)
        setTimeout(() => { try { fs.writeFileSync(path.join(outDir, `seg${start}.ts`), '') } catch {} }, 30)
        return spawn('sleep', ['30'])
      },
    })
    s.prewarm(0)
    const first = runDirs[0]
    fs.writeFileSync(path.join(first, 'sub0.vtt'), 'WEBVTT\n')
    for (let n = 0; n <= 55; n++) fs.writeFileSync(path.join(first, `seg${n}.ts`), '')
    expect(await s.getSegment(55)).toBe(path.join(first, 'seg55.ts'))
    for (let n = 0; n <= 4; n++) expect(fs.existsSync(path.join(first, `seg${n}.ts`))).toBe(false)
    expect(fs.existsSync(path.join(first, 'seg5.ts'))).toBe(true)
    expect(fs.existsSync(path.join(first, 'sub0.vtt'))).toBe(true)
    expect(s.status().segmentsDone).toBe(51)
    const again = await s.getSegment(2)
    expect(runDirs).toHaveLength(2)
    expect(again).toBe(path.join(runDirs[1], 'seg2.ts'))
    expect(s.status().startSegment).toBe(2)
    await s.stop()
  })

  it('drops segments of an older run far ahead after seeking back', async () => {
    const runDirs: string[] = []
    const s = new HlsSession({
      input: 'x', info: { ...fakeInfo, duration: 1200 }, audioIndex: null, burnSubtitleIndex: null, dir: tmp(), maxHeight: 1080, pollMs: 20,
      spawn: (_cmd, args) => {
        const outDir = path.dirname(args[args.indexOf('-hls_segment_filename') + 1])
        const start = Number(args[args.indexOf('-start_number') + 1])
        runDirs.push(outDir)
        setTimeout(() => { try { fs.writeFileSync(path.join(outDir, `seg${start}.ts`), '') } catch {} }, 30)
        return spawn('sleep', ['30'])
      },
    })
    await s.getSegment(150)
    await s.getSegment(0)
    expect(fs.existsSync(path.join(runDirs[0], 'seg150.ts'))).toBe(false)
    expect(s.status().segmentsDone).toBe(1)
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

async function remuxPlanFor(file: string, info: MediaInfo): Promise<RemuxPlan> {
  const buf = fs.readFileSync(file)
  const kf = await readMkvKeyframes(async (o, l) => buf.subarray(o, o + l), buf.length)
  expect(kf).not.toBeNull()
  const keyframes = kf!.map((t) => t - info.startTime)
  return { starts: planSegments(keyframes, info.duration), firstKeyframe: keyframes[0] }
}

const waitIdle = async (s: HlsSession) => {
  for (let i = 0; i < 200 && s.status().encoding; i++) await new Promise((r) => setTimeout(r, 50))
}

describe.skipIf(!hasFfmpeg)('HlsSession remux with real ffmpeg', () => {
  const cases: { name: string; make: () => string; audio: AudioMode }[] = [
    { name: 'H.264 (B-frames) + AC3 → AAC', make: () => makeKeyframeMkv({ seconds: 40, gop: 55, withSubtitle: true }), audio: 'aac' },
    { name: 'HEVC 10-bit + EAC3 copied', make: () => makeKeyframeMkv({ seconds: 40, gop: 60, video: 'hevc10', audio: 'eac3' }), audio: 'copy' },
  ]

  for (const c of cases) {
    describe(c.name, () => {
      let input: string
      let info: MediaInfo
      let plan: RemuxPlan
      beforeAll(async () => {
        input = c.make()
        info = await probe(input)
        plan = await remuxPlanFor(input, info)
      }, 120_000)

      const session = () => new HlsSession({
        input, info, audioIndex: 0, burnSubtitleIndex: null, dir: tmp(), maxHeight: 2160, pollMs: 50,
        kind: 'remux', remux: { plan, audio: c.audio },
      })

      it('plans keyframe-aligned segments and a matching playlist', () => {
        expect(plan.starts.length).toBeGreaterThanOrEqual(5)
        // Off the 6 s transcode grid, so a transcoding session could not pass the cut checks below.
        expect(plan.starts.slice(1).some((t) => Math.abs(t / 6 - Math.round(t / 6)) > 0.01)).toBe(true)
        const s = session()
        const pl = s.playlist((n) => `seg/${n}.ts`)
        expect(pl.match(/#EXTINF/g)).toHaveLength(plan.starts.length)
        expect(s.segmentAt(plan.starts[2] + 0.01)).toBe(2)
        void s.stop()
      })

      it('serves segment 0 from the first keyframe and cuts every segment at the planned keyframe', async () => {
        const s = session()
        const first = await s.getSegment(0)
        expect(plan.firstKeyframe).toBeLessThan(0.2)
        expect(Math.abs(firstVideoPts(first) - REMUX_TS_OFFSET - plan.firstKeyframe)).toBeLessThan(0.05)
        await waitIdle(s)
        for (let n = 1; n < plan.starts.length; n++) {
          const f = await s.getSegment(n)
          expect(Math.abs(firstVideoPts(f) - REMUX_TS_OFFSET - plan.starts[n])).toBeLessThan(0.05)
        }
        expect(s.status().startSegment).toBe(0)
        await s.stop()
      })

      it('a restarted run at segment N starts at the planned keyframe; its later cuts match the plan', async () => {
        const s = session()
        const N = 3
        const f = await s.getSegment(N)
        expect(s.status().startSegment).toBe(N)
        expect(Math.abs(firstVideoPts(f) - REMUX_TS_OFFSET - plan.starts[N])).toBeLessThan(0.05)
        await waitIdle(s)
        for (let n = N + 1; n < plan.starts.length; n++) {
          const g = await s.getSegment(n)
          expect(path.dirname(g)).toBe(path.dirname(f))
          expect(Math.abs(firstVideoPts(g) - REMUX_TS_OFFSET - plan.starts[n])).toBeLessThan(0.05)
        }
        // Seeking back restarts at 0; segments from both runs decode back to back.
        const zero = await s.getSegment(0)
        expect(path.dirname(zero)).not.toBe(path.dirname(f))
        await waitIdle(s)
        const files = []
        for (let n = 0; n < plan.starts.length; n++) files.push(await s.getSegment(n))
        const out = execFileSync('ffmpeg', ['-v', 'error', '-i', `concat:${files.join('|')}`, '-f', 'null', '-'], { encoding: 'utf8' })
        expect(out).toBe('')
        await s.stop()
      })

      it('segments are MPEG-TS with the original video codec and the chosen audio codec', async () => {
        const s = session()
        const f = await s.getSegment(1)
        const streams = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,codec_type', '-show_entries', 'format=format_name', '-of', 'json', f], { encoding: 'utf8' })
        const j = JSON.parse(streams)
        expect(j.format.format_name).toBe('mpegts')
        expect(j.streams.find((x: { codec_type: string }) => x.codec_type === 'video').codec_name).toBe(info.video.codec)
        expect(j.streams.find((x: { codec_type: string }) => x.codec_type === 'audio').codec_name).toBe(c.audio === 'copy' ? info.audio[0].codec : c.audio)
        await s.stop()
      })
    })
  }

  it('exposes embedded text subtitles from remux runs', async () => {
    const input = makeKeyframeMkv({ seconds: 12, gop: 48, withSubtitle: true })
    const info = await probe(input)
    const plan = await remuxPlanFor(input, info)
    const s = new HlsSession({ input, info, audioIndex: 0, burnSubtitleIndex: null, dir: tmp(), maxHeight: 2160, pollMs: 50, kind: 'remux', remux: { plan, audio: 'aac' } })
    await s.getSegment(0)
    await waitIdle(s)
    expect(s.subtitleVtt(0)).toContain('Hello subtitle')
    await s.stop()
  })
})

describe('HlsSession remux process control (fake ffmpeg)', () => {
  const plan: RemuxPlan = { starts: [0, 6, 12, 18, 24, 30, 36, 42, 48, 54], firstKeyframe: 0 }

  it('a segment counts as done only once it is listed in list.csv', async () => {
    let runDir = ''
    let args: string[] = []
    const s = new HlsSession({
      input: 'x', info: fakeInfo, audioIndex: null, burnSubtitleIndex: null, dir: tmp(), maxHeight: 1080, pollMs: 20,
      kind: 'remux', remux: { plan, audio: 'copy' },
      spawn: (_cmd, a) => {
        args = a
        runDir = path.dirname(a[a.indexOf('-segment_list') + 1])
        return spawn('sleep', ['30'])
      },
    })
    const p = s.getSegment(2)
    await new Promise((r) => setTimeout(r, 40))
    expect(args[args.indexOf('-segment_start_number') + 1]).toBe('2')
    fs.writeFileSync(path.join(runDir, 'seg2.ts'), 'partial')
    await new Promise((r) => setTimeout(r, 60))
    expect(s.status().segmentsDone).toBe(0)
    fs.writeFileSync(path.join(runDir, 'list.csv'), 'seg2.ts,0.000000,17.999000\n')
    expect(await p).toBe(path.join(runDir, 'seg2.ts'))
    expect(s.status()).toMatchObject({ segmentsDone: 1, highestDone: 2, startSegment: 2 })
    await s.stop()
  })

  it('a pruned remux segment still listed in list.csv is not counted as done again', async () => {
    let runDir = ''
    const starts = Array.from({ length: 100 }, (_, i) => i * 6)
    const s = new HlsSession({
      input: 'x', info: { ...fakeInfo, duration: 600 }, audioIndex: null, burnSubtitleIndex: null, dir: tmp(), maxHeight: 1080, pollMs: 20,
      kind: 'remux', remux: { plan: { starts, firstKeyframe: 0 }, audio: 'copy' },
      spawn: (_cmd, a) => {
        runDir = path.dirname(a[a.indexOf('-segment_list') + 1])
        return spawn('sleep', ['30'])
      },
    })
    s.prewarm(0)
    let csv = ''
    for (let n = 0; n <= 55; n++) {
      fs.writeFileSync(path.join(runDir, `seg${n}.ts`), '')
      csv += `seg${n}.ts,${n * 6}.000000,${n * 6 + 6}.000000\n`
    }
    fs.writeFileSync(path.join(runDir, 'list.csv'), csv)
    await s.getSegment(55)
    await new Promise((r) => setTimeout(r, 80))
    expect(fs.existsSync(path.join(runDir, 'seg0.ts'))).toBe(false)
    expect(s.status().segmentsDone).toBe(51)
    await s.stop()
  })

  it('uses the plan for segment count, playlist and segmentAt', async () => {
    const s = new HlsSession({ input: 'x', info: fakeInfo, audioIndex: null, burnSubtitleIndex: null, dir: tmp(), maxHeight: 1080, kind: 'remux', remux: { plan: { starts: [0, 7.5, 15], firstKeyframe: 0 }, audio: 'copy' }, spawn: () => spawn('sleep', ['30']) })
    expect(s.playlist((n) => `${n}.ts`)).toContain('#EXTINF:45.000,\n2.ts')
    expect(s.segmentAt(14.9)).toBe(1)
    await expect(s.getSegment(3)).rejects.toThrow(/out of range/)
    await s.stop()
  })

  it('transcode sessions map time to 6 s segments', async () => {
    const s = new HlsSession({ input: 'x', info: fakeInfo, audioIndex: null, burnSubtitleIndex: null, dir: tmp(), maxHeight: 1080, spawn: () => spawn('sleep', ['30']) })
    expect(s.kind).toBe('transcode')
    expect(s.segmentAt(13)).toBe(2)
    expect(s.segmentAt(1e6)).toBe(9)
    await s.stop()
  })
})
