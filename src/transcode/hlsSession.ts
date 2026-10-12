import { spawn as nodeSpawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { TranscodeError } from '../errors.ts'
import { mergeCues, parseVtt, serializeVtt } from '../shared/vtt.ts'
import { activeEncoder } from './encoders.ts'
import type { EncoderProfile } from './encoders.ts'
import { buildFfmpegArgs, SEGMENT_SECONDS } from './ffmpegArgs.ts'
import type { AudioMode } from './modes.ts'
import { buildPlanPlaylist, buildVodPlaylist, segmentCount } from './playlist.ts'
import type { MediaInfo } from './probe.ts'
import { buildRemuxArgs, segmentAt } from './remuxArgs.ts'
import type { RemuxPlan } from './remuxArgs.ts'
import { decideSegment, prunable, throttle } from './scheduler.ts'
import type { EncoderView } from './scheduler.ts'

export type SpawnFn = (cmd: string, args: string[]) => ChildProcess

export interface HlsSessionOptions {
  input: string
  info: MediaInfo
  audioIndex: number | null
  burnSubtitleIndex: number | null
  dir: string
  maxHeight: number
  /** 'transcode' (default): fixed 6 s segments re-encoded. 'remux': video copied, cut at `remux.plan` keyframes. */
  kind?: 'transcode' | 'remux'
  remux?: { plan: RemuxPlan; audio: AudioMode }
  /** Transcode backend; defaults to the one main.ts detected at startup (`activeEncoder()`). */
  encoder?: EncoderProfile
  spawn?: SpawnFn
  pollMs?: number
  segmentTimeoutMs?: number
}

export interface HlsStatus {
  encoding: boolean
  paused: boolean
  startSegment: number | null
  highestDone: number | null
  segmentsDone: number
  lastError: string | null
}

interface Run {
  start: number
  dir: string
  proc: ChildProcess
  running: boolean
  paused: boolean
  highestDone: number
  /** Segment numbers this run has reported complete (so a pruned one isn't re-added from list.csv). */
  seen: Set<number>
  killedByUs: boolean
  stderr: string
  exited: Promise<void>
}

const SEGMENT_FILE = /^seg(\d+)\.ts$/
const LIST_LINE = /^(seg(\d+)\.ts),/
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export class HlsSession {
  readonly info: MediaInfo
  readonly kind: 'transcode' | 'remux'
  private readonly opts: HlsSessionOptions
  private readonly plan: RemuxPlan | null
  private readonly count: number
  private readonly spawnFn: SpawnFn
  private readonly pollMs: number
  private readonly timeoutMs: number
  private readonly done = new Map<number, string>()
  private readonly runDirs: string[] = []
  private run: Run | null = null
  private lastRequested = 0
  private nextRequestId = 0
  private newestRequestId = 0
  private crashes = 0
  private lastError: string | null = null
  private stopped = false
  private readonly timer: NodeJS.Timeout

  constructor(opts: HlsSessionOptions) {
    this.opts = opts
    this.info = opts.info
    this.kind = opts.kind ?? 'transcode'
    if (this.kind === 'remux' && !opts.remux) throw new TranscodeError('Remux session needs a segment plan')
    this.plan = this.kind === 'remux' ? opts.remux!.plan : null
    this.count = this.plan ? this.plan.starts.length : segmentCount(this.info.duration)
    this.spawnFn = opts.spawn ?? ((cmd, args) => nodeSpawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] }))
    this.pollMs = opts.pollMs ?? 250
    this.timeoutMs = opts.segmentTimeoutMs ?? 90_000
    fs.mkdirSync(opts.dir, { recursive: true })
    this.timer = setInterval(() => this.tick(), this.pollMs)
    this.timer.unref()
  }

  playlist(segmentUrl: (n: number) => string): string {
    return this.plan ? buildPlanPlaylist(this.plan.starts, this.info.duration, segmentUrl) : buildVodPlaylist(this.info.duration, segmentUrl)
  }

  /** The segment whose span contains time t (seconds). */
  segmentAt(t: number): number {
    if (this.plan) return segmentAt(this.plan.starts, t)
    return Math.min(this.count - 1, Math.max(0, Math.floor(t / SEGMENT_SECONDS)))
  }

  prewarm(segment: number): void {
    if (this.stopped) return
    this.newestRequestId = ++this.nextRequestId
    this.lastRequested = segment
    if (!this.done.has(segment) && decideSegment(segment, false, this.view()) === 'restart') this.startRun(segment)
  }

  async getSegment(n: number): Promise<string> {
    if (this.stopped) throw new TranscodeError('Playback session has ended')
    if (!Number.isInteger(n) || n < 0 || n >= this.count) throw new TranscodeError(`Segment ${n} out of range`)
    // "Latest request wins": each call gets an id; only the newest one is allowed to trigger
    // a restart. A stale call (superseded by a newer one) may still be served from a segment
    // that's already done, or keep waiting, but must not fight the newest call over ffmpeg.
    const requestId = ++this.nextRequestId
    this.newestRequestId = requestId
    this.lastRequested = n
    const deadline = Date.now() + this.timeoutMs
    for (;;) {
      if (this.stopped) throw new TranscodeError('Playback session has ended')
      this.tick()
      const action = decideSegment(n, this.done.has(n), this.view())
      if (action === 'serve') return this.done.get(n)!
      if (action === 'restart') {
        if (requestId !== this.newestRequestId) throw new TranscodeError('Segment request superseded')
        if (this.crashes >= 2) throw new TranscodeError(`ffmpeg failed repeatedly: ${this.lastError ?? 'unknown error'}`)
        this.startRun(n)
      }
      if (Date.now() > deadline) throw new TranscodeError(`Timed out waiting for segment ${n}`)
      await sleep(this.pollMs)
    }
  }

  subtitleVtt(index: number): string {
    const lists = this.runDirs.map((dir) => {
      try {
        return parseVtt(fs.readFileSync(path.join(dir, `sub${index}.vtt`), 'utf8'))
      } catch {
        return []
      }
    })
    return serializeVtt(mergeCues(lists))
  }

  status(): HlsStatus {
    const r = this.run
    return {
      encoding: r?.running ?? false,
      paused: r?.paused ?? false,
      startSegment: r?.start ?? null,
      highestDone: r ? r.highestDone : null,
      segmentsDone: this.done.size,
      lastError: this.lastError,
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    clearInterval(this.timer)
    await this.killRun()
    await fs.promises.rm(this.opts.dir, { recursive: true, force: true })
  }

  private view(): EncoderView | null {
    const r = this.run
    return r ? { running: r.running, startSegment: r.start, highestDone: r.highestDone } : null
  }

  private tick(): void {
    if (this.stopped || !this.run) return
    this.scan(this.run)
    this.prune()
    const r = this.run
    if (!r.running) return
    const action = throttle(this.lastRequested, r.highestDone, r.paused)
    if (action === 'pause') {
      r.proc.kill('SIGSTOP')
      r.paused = true
    } else if (action === 'resume') {
      r.proc.kill('SIGCONT')
      r.paused = false
    }
  }

  /**
   * Completed segments of a run. Transcode runs use `-hls_flags temp_file`, so a seg file exists
   * only once complete. The remux segment muxer writes segN.ts in place, so completion is its
   * appearance in the live CSV segment list instead.
   */
  private completed(run: Run): string[] {
    try {
      if (this.kind === 'transcode') return fs.readdirSync(run.dir).filter((f) => SEGMENT_FILE.test(f))
      return fs
        .readFileSync(path.join(run.dir, 'list.csv'), 'utf8')
        .split('\n')
        .flatMap((line) => LIST_LINE.exec(line)?.[1] ?? [])
    } catch {
      return []
    }
  }

  private scan(run: Run): void {
    for (const f of this.completed(run)) {
      const n = Number(SEGMENT_FILE.exec(f)![1])
      if (run.seen.has(n)) continue
      run.seen.add(n)
      if (!this.done.has(n)) {
        this.done.set(n, path.join(run.dir, f))
        this.crashes = 0
      }
      if (n > run.highestDone) run.highestDone = n
    }
  }

  /**
   * Bound disk use: delete finished segments outside the window around the viewer (sub*.vtt stay,
   * they're merged across runs). A later request for a pruned segment restarts ffmpeg there.
   */
  private prune(): void {
    for (const [n, file] of this.done) {
      if (!prunable(n, this.lastRequested)) continue
      this.done.delete(n)
      try {
        fs.rmSync(file, { force: true })
      } catch {
        // best effort; stop() removes the whole directory anyway
      }
    }
  }

  private startRun(segment: number): void {
    void this.killRun()
    const dir = path.join(this.opts.dir, `run-${segment}-${Date.now()}`)
    fs.mkdirSync(dir, { recursive: true })
    const textSubtitleIndexes = this.info.subtitles.filter((s) => !s.external && s.kind === 'text').map((s) => s.index)
    const args = this.plan
      ? buildRemuxArgs({
          input: this.opts.input,
          info: this.info,
          plan: this.plan,
          startSegment: segment,
          audioIndex: this.opts.audioIndex,
          audio: this.opts.remux!.audio,
          textSubtitleIndexes,
          outDir: dir,
        })
      : buildFfmpegArgs({
          input: this.opts.input,
          info: this.info,
          startSegment: segment,
          audioIndex: this.opts.audioIndex,
          burnSubtitleIndex: this.opts.burnSubtitleIndex,
          textSubtitleIndexes,
          outDir: dir,
          maxHeight: this.opts.maxHeight,
          encoder: this.opts.encoder ?? activeEncoder(),
        })
    const proc = this.spawnFn('ffmpeg', args)
    let resolveExit: () => void = () => {}
    const run: Run = {
      start: segment,
      dir,
      proc,
      running: true,
      paused: false,
      highestDone: segment - 1,
      seen: new Set(),
      killedByUs: false,
      stderr: '',
      exited: new Promise((r) => (resolveExit = r)),
    }
    proc.stderr?.on('data', (d: Buffer) => {
      run.stderr = (run.stderr + d.toString()).slice(-4000)
    })
    const onEnd = (failed: boolean) => {
      if (!run.running) return
      run.running = false
      this.scan(run)
      if (failed && !run.killedByUs) {
        this.crashes++
        this.lastError = run.stderr.trim() || 'ffmpeg exited with an error'
      }
      resolveExit()
    }
    proc.on('exit', (code) => onEnd(code !== 0))
    proc.on('error', (err) => {
      run.stderr += String(err)
      onEnd(true)
    })
    this.run = run
    this.runDirs.push(dir)
  }

  private async killRun(): Promise<void> {
    const r = this.run
    if (!r || !r.running) return
    r.killedByUs = true
    if (r.paused) r.proc.kill('SIGCONT')
    r.proc.kill('SIGKILL')
    await Promise.race([r.exited, sleep(2000)])
  }
}
