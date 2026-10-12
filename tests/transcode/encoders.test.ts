import { describe, it, expect } from 'vitest'
import { detectEncoder, parseEncoderOverride, hasFilter, probeEncoder } from '../../src/transcode/encoders.ts'
import type { FfmpegRunner } from '../../src/transcode/encoders.ts'

const ENCODERS_MAC = ` V....D h264_videotoolbox    VideoToolbox H.264 Encoder (codec h264)
 V....D hevc_videotoolbox    VideoToolbox H.265 Encoder (codec hevc)`
const ENCODERS_JF = ` V....D libx264              libx264 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 (codec h264)
 V....D h264_nvenc           NVIDIA NVENC H.264 encoder (codec h264)
 V....D hevc_nvenc           NVIDIA NVENC hevc encoder (codec hevc)`
const ENCODERS_SW = ` V....D libx264              libx264 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 (codec h264)`
const FILTERS_JF = ` ... scale_cuda        V->V       GPU accelerated video resizer
 ... tonemap_cuda      V->V       GPU accelerated HDR to SDR tonemapping
 ... zscale            V->V       Apply resizing, colorspace and bit depth conversion.
 T.. tonemap           V->V       Conversion to/from different dynamic ranges.`

describe('detectEncoder', () => {
  it.each([
    ['darwin with VideoToolbox', ENCODERS_MAC, 'darwin', 'videotoolbox'],
    ['linux with NVENC', ENCODERS_JF, 'linux', 'nvenc'],
    ['linux without NVENC', ENCODERS_SW, 'linux', 'cpu'],
    ['darwin without VideoToolbox (odd build)', ENCODERS_SW, 'darwin', 'cpu'],
    ['VideoToolbox listed off darwin is ignored', ENCODERS_MAC, 'linux', 'cpu'],
    ['empty output', '', 'linux', 'cpu'],
  ])('%s', (_name, out, platform, expected) => {
    expect(detectEncoder(out, platform)).toBe(expected)
  })

  it('an encoder name only counts as a whole word', () => {
    expect(detectEncoder(' V....D h264_nvenc_fake   x', 'linux')).toBe('cpu')
  })
})

describe('parseEncoderOverride', () => {
  it('accepts the three backends case-insensitively, auto/empty means detect', () => {
    expect(parseEncoderOverride('nvenc')).toBe('nvenc')
    expect(parseEncoderOverride(' CPU ')).toBe('cpu')
    expect(parseEncoderOverride('videotoolbox')).toBe('videotoolbox')
    expect(parseEncoderOverride(undefined)).toBeNull()
    expect(parseEncoderOverride('')).toBeNull()
    expect(parseEncoderOverride('auto')).toBeNull()
  })
  it('rejects anything else with a clear error', () => {
    expect(() => parseEncoderOverride('qsv')).toThrow(/ENCODER must be one of/)
  })
})

describe('hasFilter', () => {
  it('matches filter names in `ffmpeg -filters` output', () => {
    expect(hasFilter(FILTERS_JF, 'tonemap_cuda')).toBe(true)
    expect(hasFilter(FILTERS_JF, 'tonemap')).toBe(true)
    expect(hasFilter(FILTERS_JF, 'zscale')).toBe(true)
    expect(hasFilter(FILTERS_JF, 'libplacebo')).toBe(false)
    expect(hasFilter(' ... tonemap_opencl V->V x', 'tonemap')).toBe(false)
  })
})

describe('probeEncoder', () => {
  const runner = (encoders: string, filters: string, nvencWorks = true): { run: FfmpegRunner; calls: string[][] } => {
    const calls: string[][] = []
    const run: FfmpegRunner = async (args) => {
      calls.push(args)
      if (args.includes('-encoders')) return { code: 0, stdout: encoders, stderr: '' }
      if (args.includes('-filters')) return { code: 0, stdout: filters, stderr: '' }
      return nvencWorks
        ? { code: 0, stdout: '', stderr: '' }
        : {
            code: 255,
            stdout: '',
            stderr: [
              '[h264_nvenc @ 0x5555555f3d40] Cannot load libcuda.so.1',
              '[vost#0:0/h264_nvenc @ 0x5555556049c0] Error while opening encoder - maybe incorrect parameters',
              '[out#0/null @ 0x555555604280] Nothing was written into output file',
            ].join('\n'),
          }
    }
    return { run, calls }
  }

  it('auto-detects NVENC after a successful test encode and records the CUDA/CPU tone-map filters', async () => {
    const { run, calls } = runner(ENCODERS_JF, FILTERS_JF)
    const r = await probeEncoder({ env: {}, platform: 'linux', run })
    expect(r.profile).toEqual({ encoder: 'nvenc', cudaTonemap: true, zscale: true })
    expect(r.warning).toBeNull()
    expect(calls.some((a) => a.includes('h264_nvenc'))).toBe(true)
  })

  it('falls back to CPU with a warning when the NVENC test encode fails (no GPU passed through)', async () => {
    const { run } = runner(ENCODERS_JF, FILTERS_JF, false)
    const r = await probeEncoder({ env: {}, platform: 'linux', run })
    expect(r.profile.encoder).toBe('cpu')
    expect(r.warning).toMatch(/NVENC test encode failed \(Cannot load libcuda\.so\.1\)/)
  })

  it('an explicit ENCODER=nvenc that fails its test encode also falls back to CPU, loudly', async () => {
    const { run } = runner(ENCODERS_JF, FILTERS_JF, false)
    const r = await probeEncoder({ env: { ENCODER: 'nvenc' }, platform: 'linux', run })
    expect(r.profile.encoder).toBe('cpu')
    expect(r.warning).toMatch(/ENCODER=nvenc/)
  })

  it('ENCODER=cpu skips detection of the hardware encoders entirely', async () => {
    const { run, calls } = runner(ENCODERS_JF, FILTERS_JF)
    const r = await probeEncoder({ env: { ENCODER: 'cpu' }, platform: 'linux', run })
    expect(r.profile).toEqual({ encoder: 'cpu', cudaTonemap: true, zscale: true })
    expect(calls.some((a) => a.includes('h264_nvenc'))).toBe(false)
  })

  it('VideoToolbox on macOS needs no test encode', async () => {
    const { run, calls } = runner(ENCODERS_MAC, '')
    const r = await probeEncoder({ env: {}, platform: 'darwin', run })
    expect(r.profile).toEqual({ encoder: 'videotoolbox', cudaTonemap: false, zscale: false })
    expect(calls.some((a) => a.includes('-c:v'))).toBe(false)
  })

  it('a missing ffmpeg degrades to CPU with a warning instead of crashing', async () => {
    const run: FfmpegRunner = async () => ({ code: -1, stdout: '', stderr: 'spawn ffmpeg ENOENT' })
    const r = await probeEncoder({ env: {}, platform: 'linux', run })
    expect(r.profile).toEqual({ encoder: 'cpu', cudaTonemap: false, zscale: false })
  })
})
