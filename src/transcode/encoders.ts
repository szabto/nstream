import { spawn } from 'node:child_process'

/**
 * Video encoder backend for the transcode path (remux never encodes video).
 * - videotoolbox: macOS hardware (the original Mac setup).
 * - nvenc: NVIDIA NVENC encode + NVDEC decode + CUDA scaling/tone-mapping (the Docker image on the NAS).
 * - cpu: libx264 + software decode/scale; the always-works fallback.
 */
export type Encoder = 'videotoolbox' | 'nvenc' | 'cpu'

export interface EncoderProfile {
  encoder: Encoder
  /** ffmpeg has `tonemap_cuda` (jellyfin-ffmpeg): HDR→SDR stays on the GPU. */
  cudaTonemap: boolean
  /** ffmpeg has `zscale` + `tonemap`: the CPU HDR→SDR fallback chain. */
  zscale: boolean
}

export const VIDEOTOOLBOX_PROFILE: EncoderProfile = { encoder: 'videotoolbox', cudaTonemap: false, zscale: false }

const ENCODERS: readonly Encoder[] = ['videotoolbox', 'nvenc', 'cpu']

/** Whether `name` appears as a whole word (a list entry) in `ffmpeg -encoders` / `-filters` output. */
function listed(output: string, name: string): boolean {
  return new RegExp(`(^|\\s)${name}(\\s|$)`, 'm').test(output)
}

export function hasFilter(filtersOutput: string, name: string): boolean {
  return listed(filtersOutput, name)
}

/** darwin + h264_videotoolbox → videotoolbox; h264_nvenc → nvenc; anything else → cpu. */
export function detectEncoder(ffmpegEncodersOutput: string, platform: string): Encoder {
  if (platform === 'darwin' && listed(ffmpegEncodersOutput, 'h264_videotoolbox')) return 'videotoolbox'
  if (listed(ffmpegEncodersOutput, 'h264_nvenc')) return 'nvenc'
  return 'cpu'
}

/** `ENCODER` env value → backend, or null for auto-detect (unset / empty / `auto`). */
export function parseEncoderOverride(value: string | undefined): Encoder | null {
  const v = (value ?? '').trim().toLowerCase()
  if (v === '' || v === 'auto') return null
  if ((ENCODERS as readonly string[]).includes(v)) return v as Encoder
  throw new Error(`ENCODER must be one of ${ENCODERS.join(', ')} or auto (got "${value}")`)
}

export type FfmpegRunner = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>

const defaultRunner: FfmpegRunner = (args) =>
  new Promise((resolve) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    proc.stdout.on('data', (d: Buffer) => (stdout += d.toString()))
    proc.stderr.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-4000)))
    proc.on('error', (err) => resolve({ code: -1, stdout, stderr: String(err) }))
    proc.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }))
  })

/** A 0.2 s NVENC encode: proves the driver libraries and a GPU are actually reachable (the encoder is always *listed*). */
const NVENC_TEST = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'lavfi', '-i', 'color=c=black:s=256x144:d=0.2', '-c:v', 'h264_nvenc', '-f', 'null', '-']

export interface EncoderProbe {
  profile: EncoderProfile
  /** Set when the requested/detected hardware backend was unusable and CPU is used instead. */
  warning: string | null
}

export async function probeEncoder(opts: { env: NodeJS.ProcessEnv; platform: string; run?: FfmpegRunner }): Promise<EncoderProbe> {
  const run = opts.run ?? defaultRunner
  const override = parseEncoderOverride(opts.env.ENCODER)
  const filters = await run(['-hide_banner', '-filters'])
  const filterList = filters.code === 0 ? filters.stdout : ''
  const caps = { cudaTonemap: hasFilter(filterList, 'tonemap_cuda'), zscale: hasFilter(filterList, 'zscale') && hasFilter(filterList, 'tonemap') }
  if (override === 'cpu' || override === 'videotoolbox') return { profile: { encoder: override, ...caps }, warning: null }

  let encoder: Encoder = override ?? 'cpu'
  if (!override) {
    const enc = await run(['-hide_banner', '-encoders'])
    if (enc.code !== 0) return { profile: { encoder: 'cpu', ...caps }, warning: `ffmpeg -encoders failed: ${enc.stderr.trim()}` }
    encoder = detectEncoder(enc.stdout, opts.platform)
  }
  if (encoder !== 'nvenc') return { profile: { encoder, ...caps }, warning: null }

  const test = await run(NVENC_TEST)
  if (test.code === 0) return { profile: { encoder: 'nvenc', ...caps }, warning: null }
  // The encoder's own lines ("[h264_nvenc @ 0x…] Cannot load libcuda.so.1") say why; the rest is ffmpeg teardown noise.
  const lines = test.stderr.trim().split('\n').filter(Boolean)
  const own = lines.filter((l) => l.startsWith('[h264_nvenc @')).map((l) => l.replace(/^\[h264_nvenc @ \S+\]\s*/, ''))
  const why = (own.length ? own : lines.slice(0, 2)).join(' | ')
  const source = override ? 'ENCODER=nvenc was requested but' : 'h264_nvenc is available but'
  return {
    profile: { encoder: 'cpu', ...caps },
    warning: `${source} an NVENC test encode failed (${why}); transcoding falls back to the CPU (libx264). Is the GPU passed through to the container?`,
  }
}

let active: EncoderProfile = VIDEOTOOLBOX_PROFILE

/** The backend new transcode sessions use; set once at startup by main.ts. */
export function activeEncoder(): EncoderProfile {
  return active
}

export function setActiveEncoder(profile: EncoderProfile): void {
  active = profile
}
