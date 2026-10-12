import { describe, it, expect } from 'vitest'
import { buildFfmpegArgs, outputSize, videoBitrateKbps } from '../../src/transcode/ffmpegArgs.ts'
import type { MediaInfo } from '../../src/transcode/probe.ts'

const info = (codec: string, w: number, h: number, hdr = false): MediaInfo => ({
  duration: 600, container: 'matroska', bitRate: null, startTime: 0,
  video: { codec, width: w, height: h, hdr, bitDepth: hdr ? 10 : 8, dvProfile: null, dvCompatId: null, pixFmt: hdr ? 'yuv420p10le' : 'yuv420p' }, audio: [], subtitles: [],
})
const job = (over: Partial<Parameters<typeof buildFfmpegArgs>[0]> = {}) => ({
  input: 'http://127.0.0.1:8080/internal/file/s1', info: info('h264', 1920, 1080), startSegment: 0, audioIndex: 0,
  burnSubtitleIndex: null, textSubtitleIndexes: [], outDir: '/tmp/run', maxHeight: 2160, ...over,
})

const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1]

describe('outputSize / bitrate', () => {
  it('keeps source size under the cap, scales down with even width', () => {
    expect(outputSize(1920, 1080, 2160)).toEqual({ width: 1920, height: 1080 })
    expect(outputSize(3840, 1608, 1080)).toEqual({ width: 2580, height: 1080 })
    expect(outputSize(1281, 721, 2160)).toEqual({ width: 1282, height: 722 })
  })
  it('bitrate tiers', () => {
    expect(videoBitrateKbps(2160)).toBe(20000)
    expect(videoBitrateKbps(1080)).toBe(8000)
    expect(videoBitrateKbps(720)).toBe(5000)
    expect(videoBitrateKbps(480)).toBe(2500)
  })
})

describe('buildFfmpegArgs', () => {
  it('hardware path from segment 0: no -ss, copyts, scale_vt, AAC stereo, HLS options', () => {
    const a = buildFfmpegArgs(job())
    expect(a).not.toContain('-ss')
    expect(a).toEqual(expect.arrayContaining(['-copyts', '-start_at_zero', '-hwaccel', 'videotoolbox', '-hwaccel_output_format', 'videotoolbox_vld']))
    expect(after(a, '-i')).toBe('http://127.0.0.1:8080/internal/file/s1')
    expect(after(a, '-vf')).toBe('scale_vt=w=1920:h=1080')
    expect(a.join(' ')).toContain('-map 0:v:0')
    expect(a.join(' ')).toContain('-map 0:a:0 -c:a aac -ac 2 -b:a 192k')
    expect(after(a, '-c:v')).toBe('h264_videotoolbox')
    expect(after(a, '-b:v')).toBe('8000k')
    expect(after(a, '-force_key_frames')).toBe('expr:gte(t,(n_forced+0)*6)')
    expect(after(a, '-start_number')).toBe('0')
    expect(after(a, '-hls_time')).toBe('6')
    expect(after(a, '-hls_flags')).toBe('temp_file')
    expect(after(a, '-hls_segment_filename')).toBe('/tmp/run/seg%d.ts')
    expect(a).toEqual(expect.arrayContaining(['-muxdelay', '0', '-muxpreload', '0']))
    expect(a).not.toContain('-color_primaries')
    expect(a).not.toContain('-color_trc')
    expect(a).not.toContain('-colorspace')
  })

  it('restart at segment 7 seeks to 42 s and offsets keyframes', () => {
    const a = buildFfmpegArgs(job({ startSegment: 7 }))
    expect(a.indexOf('-ss')).toBeLessThan(a.indexOf('-i'))
    expect(after(a, '-ss')).toBe('42')
    expect(after(a, '-force_key_frames')).toBe('expr:gte(t,(n_forced+7)*6)')
    expect(after(a, '-start_number')).toBe('7')
  })

  it('HDR source tone-maps to bt709 in scale_vt and caps resolution', () => {
    const a = buildFfmpegArgs(job({ info: info('hevc', 3840, 2160, true), maxHeight: 1080 }))
    expect(after(a, '-vf')).toBe('scale_vt=w=1920:h=1080:color_matrix=bt709:color_primaries=bt709:color_transfer=bt709')
    expect(a).not.toContain('-color_primaries')
    expect(a).not.toContain('-color_trc')
    expect(a).not.toContain('-colorspace')
  })

  it('software-decoded codecs use CPU scale and no hwaccel', () => {
    const a = buildFfmpegArgs(job({ info: info('mpeg4', 720, 400) }))
    expect(a).not.toContain('-hwaccel')
    expect(after(a, '-vf')).toBe('scale=720:400,format=nv12')
  })

  it('burns image subtitles with overlay via filter_complex', () => {
    const a = buildFfmpegArgs(job({ burnSubtitleIndex: 1 }))
    expect(a).not.toContain('-vf')
    expect(after(a, '-filter_complex')).toBe(
      '[0:v:0]scale_vt=w=1920:h=1080,hwdownload,format=nv12[base];[0:s:1]scale=1920:1080[sub];[base][sub]overlay=eof_action=pass[v]',
    )
    expect(a.join(' ')).toContain('-map [v]')
  })

  it('adds a WebVTT side output per text subtitle track', () => {
    const a = buildFfmpegArgs(job({ textSubtitleIndexes: [0, 3] })).join(' ')
    expect(a).toContain('-map 0:s:0 -c:s webvtt -flush_packets 1 -f webvtt /tmp/run/sub0.vtt')
    expect(a).toContain('-map 0:s:3 -c:s webvtt -flush_packets 1 -f webvtt /tmp/run/sub3.vtt')
  })

  it('omits audio mapping when there is no audio', () => {
    expect(buildFfmpegArgs(job({ audioIndex: null })).join(' ')).not.toContain('0:a:')
  })
})

describe('buildFfmpegArgs per encoder', () => {
  const NVENC = { encoder: 'nvenc' as const, cudaTonemap: true, zscale: true }
  const NVENC_NO_CUDA_TM = { encoder: 'nvenc' as const, cudaTonemap: false, zscale: true }
  const NVENC_BARE = { encoder: 'nvenc' as const, cudaTonemap: false, zscale: false }
  const CPU = { encoder: 'cpu' as const, cudaTonemap: false, zscale: true }
  const CPU_BARE = { encoder: 'cpu' as const, cudaTonemap: false, zscale: false }
  const VT = { encoder: 'videotoolbox' as const, cudaTonemap: false, zscale: false }
  const CPU_TONEMAP = 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv'
  const h264 = info('h264', 1920, 1080)
  const hdr = info('hevc', 3840, 2160, true)

  it('an explicit VideoToolbox profile is byte-identical to the default', () => {
    for (const j of [job(), job({ startSegment: 7 }), job({ info: hdr, maxHeight: 1080 }), job({ burnSubtitleIndex: 1 }), job({ info: info('mpeg4', 720, 400) })]) {
      expect(buildFfmpegArgs({ ...j, encoder: VT })).toEqual(buildFfmpegArgs(j))
    }
  })

  it.each([
    ['nvenc SDR h264', NVENC, h264, 1080, ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda'], 'scale_cuda=w=1920:h=1080:format=nv12'],
    ['nvenc HDR, CUDA tone-map', NVENC, hdr, 1080, ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda'],
      'scale_cuda=w=1920:h=1080,tonemap_cuda=format=nv12:p=bt709:t=bt709:m=bt709:tonemap=bt2390:peak=100:desat=0'],
    ['nvenc HDR, CPU tone-map fallback', NVENC_NO_CUDA_TM, hdr, 1080, ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda'],
      `scale_cuda=w=1920:h=1080,hwdownload,format=p010le,${CPU_TONEMAP},format=nv12`],
    ['nvenc HDR, no tone-map filter at all', NVENC_BARE, hdr, 1080, ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda'], 'scale_cuda=w=1920:h=1080:format=nv12'],
    ['nvenc, NVDEC cannot decode AV1 on Pascal', NVENC, info('av1', 1920, 1080), 1080, [], 'scale=1920:1080,format=nv12'],
    ['nvenc, software-decoded HDR', NVENC, { ...hdr, video: { ...hdr.video, codec: 'av1' } }, 1080, [], `scale=1920:1080,${CPU_TONEMAP},format=nv12`],
    ['cpu SDR', CPU, h264, 1080, [], 'scale=1920:1080,format=yuv420p'],
    ['cpu HDR', CPU, hdr, 1080, [], `scale=1920:1080,${CPU_TONEMAP},format=yuv420p`],
    ['cpu HDR without zscale', CPU_BARE, hdr, 1080, [], 'scale=1920:1080,format=yuv420p'],
  ])('%s', (_name, encoder, src, maxHeight, hwaccel, vf) => {
    const a = buildFfmpegArgs(job({ info: src, maxHeight, encoder }))
    if (hwaccel.length) {
      expect(a.slice(a.indexOf('-hwaccel'), a.indexOf('-hwaccel') + 4)).toEqual(hwaccel)
      expect(a.indexOf('-hwaccel')).toBeLessThan(a.indexOf('-i'))
    } else {
      expect(a).not.toContain('-hwaccel')
    }
    expect(after(a, '-vf')).toBe(vf)
    expect(a).not.toContain('-color_primaries')
    expect(a).not.toContain('-color_trc')
    expect(a).not.toContain('-colorspace')
  })

  it('NVDEC only takes 8-bit 4:2:0 H.264 (no Hi10P / 4:2:2) and 4:2:0 HEVC', () => {
    const hi10 = { ...h264, video: { ...h264.video, bitDepth: 10, pixFmt: 'yuv420p10le' } }
    const h422 = { ...h264, video: { ...h264.video, pixFmt: 'yuv422p' } }
    const hevc444 = { ...h264, video: { ...h264.video, codec: 'hevc', pixFmt: 'yuv444p' } }
    for (const src of [hi10, h422, hevc444]) expect(buildFfmpegArgs(job({ info: src, encoder: NVENC }))).not.toContain('-hwaccel')
    const hevc10 = { ...h264, video: { ...h264.video, codec: 'hevc', bitDepth: 10, pixFmt: 'yuv420p10le' } }
    expect(buildFfmpegArgs(job({ info: hevc10, encoder: NVENC }))).toContain('-hwaccel')
  })

  it('nvenc encoder flags, forced IDR keyframes, same seek/HLS semantics', () => {
    const a = buildFfmpegArgs(job({ startSegment: 7, encoder: NVENC }))
    expect(a.join(' ')).toContain('-c:v h264_nvenc -preset p4 -tune ll -rc vbr -forced-idr 1 -profile:v high -b:v 8000k -maxrate 12000k -bufsize 16000k')
    expect(after(a, '-forced-idr')).toBe('1')
    expect(after(a, '-force_key_frames')).toBe('expr:gte(t,(n_forced+7)*6)')
    expect(after(a, '-ss')).toBe('42')
    expect(a.indexOf('-ss')).toBeLessThan(a.indexOf('-i'))
    expect(a).toEqual(expect.arrayContaining(['-copyts', '-start_at_zero', '-muxdelay', '0', '-muxpreload', '0']))
    expect(after(a, '-start_number')).toBe('7')
  })

  it('cpu encoder flags', () => {
    const a = buildFfmpegArgs(job({ startSegment: 3, encoder: CPU }))
    expect(a.join(' ')).toContain('-c:v libx264 -preset veryfast -profile:v high -b:v 8000k -maxrate 12000k -bufsize 16000k')
    expect(after(a, '-force_key_frames')).toBe('expr:gte(t,(n_forced+3)*6)')
    expect(after(a, '-ss')).toBe('18')
    expect(a).toEqual(expect.arrayContaining(['-copyts', '-start_at_zero', '-muxdelay', '0', '-muxpreload', '0']))
  })

  it('nvenc burns image subtitles after downloading the frames from the GPU', () => {
    const a = buildFfmpegArgs(job({ burnSubtitleIndex: 1, encoder: NVENC }))
    expect(after(a, '-filter_complex')).toBe(
      '[0:v:0]scale_cuda=w=1920:h=1080:format=nv12,hwdownload,format=nv12[base];[0:s:1]scale=1920:1080[sub];[base][sub]overlay=eof_action=pass[v]',
    )
    const b = buildFfmpegArgs(job({ burnSubtitleIndex: 1, encoder: NVENC_NO_CUDA_TM, info: hdr, maxHeight: 1080 }))
    expect(after(b, '-filter_complex')).toBe(
      `[0:v:0]scale_cuda=w=1920:h=1080,hwdownload,format=p010le,${CPU_TONEMAP},format=nv12[base];[0:s:1]scale=1920:1080[sub];[base][sub]overlay=eof_action=pass[v]`,
    )
  })

  it('nvenc burns image subtitles on an HDR source after CUDA tone-mapping, then downloads the frames', () => {
    const a = buildFfmpegArgs(job({ burnSubtitleIndex: 1, encoder: NVENC, info: hdr, maxHeight: 1080 }))
    expect(a.slice(a.indexOf('-hwaccel'), a.indexOf('-hwaccel') + 4)).toEqual(['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda'])
    expect(a).not.toContain('-vf')
    expect(after(a, '-filter_complex')).toBe(
      '[0:v:0]scale_cuda=w=1920:h=1080,tonemap_cuda=format=nv12:p=bt709:t=bt709:m=bt709:tonemap=bt2390:peak=100:desat=0,hwdownload,format=nv12' +
        '[base];[0:s:1]scale=1920:1080[sub];[base][sub]overlay=eof_action=pass[v]',
    )
    expect(a.join(' ')).toContain('-map [v]')
    expect(a.join(' ')).toContain('-c:v h264_nvenc')
  })

  it('cpu burns image subtitles with a plain overlay', () => {
    const a = buildFfmpegArgs(job({ burnSubtitleIndex: 2, encoder: CPU }))
    expect(after(a, '-filter_complex')).toBe(
      '[0:v:0]scale=1920:1080,format=yuv420p[base];[0:s:2]scale=1920:1080[sub];[base][sub]overlay=eof_action=pass[v]',
    )
  })
})
