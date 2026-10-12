import { execFile } from 'node:child_process'
import { TranscodeError } from '../errors.ts'

export interface VideoInfo {
  codec: string
  width: number
  height: number
  hdr: boolean
}

export interface AudioTrack {
  index: number
  lang: string | null
  codec: string
  channels: number
  title: string | null
  isDefault: boolean
}

export interface SubtitleTrack {
  id: string
  index: number
  lang: string | null
  codec: string
  title: string | null
  forced: boolean
  kind: 'text' | 'image'
  external: boolean
}

export interface MediaInfo {
  duration: number
  video: VideoInfo
  audio: AudioTrack[]
  subtitles: SubtitleTrack[]
}

const TEXT_CODECS = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text'])
const IMAGE_CODECS = new Set(['hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle'])
const HDR_TRANSFERS = new Set(['smpte2084', 'arib-std-b67'])

type RawStream = Record<string, any>

function parseClock(v: unknown): number | null {
  const m = typeof v === 'string' ? v.match(/^(\d+):(\d+):(\d+(?:\.\d+)?)$/) : null
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null
}

export function parseProbe(json: unknown): MediaInfo {
  const data = json as { streams?: RawStream[]; format?: Record<string, any> }
  const streams = data.streams ?? []
  const v = streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1)
  if (!v) throw new TranscodeError('No video stream found')

  const duration = Number(data.format?.duration) || Number(v.duration) || parseClock(v.tags?.DURATION) || 0
  if (!(duration > 0)) throw new TranscodeError('Could not determine duration')

  const hdr =
    HDR_TRANSFERS.has(v.color_transfer) ||
    (v.side_data_list ?? []).some((d: RawStream) => String(d.side_data_type).includes('DOVI'))

  const audio = streams
    .filter((s) => s.codec_type === 'audio')
    .map((s, index) => ({
      index,
      lang: s.tags?.language ?? null,
      codec: s.codec_name ?? 'unknown',
      channels: s.channels ?? 2,
      title: s.tags?.title ?? null,
      isDefault: s.disposition?.default === 1,
    }))

  const subtitles: SubtitleTrack[] = []
  streams
    .filter((s) => s.codec_type === 'subtitle')
    .forEach((s, index) => {
      const codec = s.codec_name ?? 'unknown'
      const kind = TEXT_CODECS.has(codec) ? 'text' : IMAGE_CODECS.has(codec) ? 'image' : null
      if (!kind) return
      subtitles.push({
        id: `emb-${index}`,
        index,
        lang: s.tags?.language ?? null,
        codec,
        title: s.tags?.title ?? null,
        forced: s.disposition?.forced === 1,
        kind,
        external: false,
      })
    })

  return { duration, video: { codec: v.codec_name, width: v.width, height: v.height, hdr }, audio, subtitles }
}

export function probe(input: string, timeoutMs = 60_000): Promise<MediaInfo> {
  return new Promise((resolve, reject) => {
    execFile(
      'ffprobe',
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', input],
      { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return reject(new TranscodeError(`ffprobe failed: ${err.message}`))
        try {
          resolve(parseProbe(JSON.parse(stdout)))
        } catch (e) {
          reject(e)
        }
      },
    )
  })
}
