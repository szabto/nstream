import type { Availability, Encoder, OutputSummary, PlaybackStatus, SessionInfo } from '../api.ts'
import { formatBytes, formatClock, formatSpeed } from '../format.ts'
import { modeLabel } from './labels.ts'

/** The player's "stats for nerds" panel: pure formatting + assembly (rendered by StatsPanel.tsx). */

const DASH = '—'

export function formatBitrate(bitsPerSec: number | null | undefined): string {
  if (!bitsPerSec || !(bitsPerSec > 0)) return DASH
  if (bitsPerSec >= 1_000_000) return `${(bitsPerSec / 1_000_000).toFixed(1)} Mbps`
  return `${Math.round(bitsPerSec / 1000)} kbps`
}

export function channelLabel(n: number | null | undefined): string {
  if (!n) return DASH
  return n >= 8 ? '7.1' : n >= 6 ? '5.1' : n === 1 ? 'mono' : 'stereo'
}

const CODECS: Record<string, string> = {
  h264: 'H.264', hevc: 'HEVC', av1: 'AV1', vp9: 'VP9', mpeg4: 'MPEG-4', mpeg2video: 'MPEG-2',
  aac: 'AAC', ac3: 'AC-3', eac3: 'E-AC-3', dts: 'DTS', truehd: 'TrueHD', mp3: 'MP3', flac: 'FLAC',
}

export function codecLabel(codec: string): string {
  return CODECS[codec.toLowerCase()] ?? codec.toUpperCase()
}

const CONTAINERS: Record<string, string> = { matroska: 'MKV', mov: 'MP4', mpegts: 'TS' }

export function containerLabel(container: string): string {
  return CONTAINERS[container] ?? container.toUpperCase()
}

const ENCODERS: Record<Encoder, string> = { videotoolbox: 'VideoToolbox', nvenc: 'NVENC', cpu: 'CPU (x264)' }

export function encoderLabel(e: Encoder): string {
  return ENCODERS[e] ?? e
}

/** "3840×2160 (2160p)" — the p-class follows the width too, so scope crops (1920×800) read as 1080p. */
export function resolutionLabel(width: number, height: number): string {
  if (!(width > 0) || !(height > 0)) return DASH
  const p = width >= 3200 || height >= 1800 ? 2160 : width >= 1800 || height >= 1000 ? 1080 : width >= 1200 || height >= 700 ? 720 : height
  return `${width}×${height} (${p}p)`
}

export function dynamicRangeLabel(hdr: boolean, dvProfile: number | null): string {
  if (dvProfile !== null) return `Dolby Vision P${dvProfile}`
  return hdr ? 'HDR' : 'SDR'
}

/** TV: whenever the controls show (no keyboard to toggle it). Browser: the `i` key's persisted toggle. */
export function statsVisible(tv: boolean, toggled: boolean): boolean {
  return tv || toggled
}

export interface StatsRow { label: string; value: string }
export interface StatsSection { title: string; rows: StatsRow[] }

export interface StatsInput {
  title: string
  year: number | null
  session: SessionInfo | null
  /** Effective mode (an AVPlay fallback plays the HLS remux/transcode instead of the original). */
  mode: SessionInfo['mode']
  modeReason: string
  /** AVPlay could not play the original file and plays the HLS playlist (`media.fallbackOutput`). */
  fallback: boolean
  engine: 'hls' | 'avplay'
  status: PlaybackStatus | null
  availability: Availability | null
  /** Active subtitle's label; null = off. */
  subtitle: string | null
  /** Seconds buffered ahead of the playhead in the player; null when the engine doesn't say. */
  bufferAheadSec: number | null
}

function outputVideo(o: OutputSummary): string {
  if (o.encoder === null) return 'Original'
  return `${encoderLabel(o.encoder)} H.264 · ${resolutionLabel(o.width, o.height)} · ${formatBitrate(o.videoBitrate)}`
}

function outputAudio(o: OutputSummary, source: string): string {
  if (o.audioChannels === null) return DASH
  if (o.audio === 'copy') return `Copy (${source})`
  return `${codecLabel(o.audio)} ${channelLabel(o.audioChannels)}`
}

const seconds = (s: number | null | undefined): string => (s === null || s === undefined || !Number.isFinite(s) ? DASH : `${Math.max(0, Math.round(s))} s`)

export function buildStats(i: StatsInput): StatsSection[] {
  const m = i.session?.media ?? null
  const st = i.status
  const out = m ? (i.fallback ? m.fallbackOutput : m.output) : null
  const audioSource = m?.audio ? `${codecLabel(m.audio.codec)} ${channelLabel(m.audio.channels)}` : DASH

  const torrent: StatsRow[] = [
    { label: 'nCore', value: i.session?.release ? `${i.session.release.seeders} seeders · ${i.session.release.leechers} leechers` : DASH },
    { label: 'Availability', value: i.availability ? (i.availability.available ? `Available (best ${i.availability.bestSeeders} seeders)` : 'Not available') : DASH },
    { label: 'Peers', value: st ? String(st.peers) : DASH },
    { label: 'Speed', value: st ? `↓ ${formatSpeed(st.downloadSpeed)} · ↑ ${formatSpeed(st.uploadSpeed)}` : DASH },
    { label: 'File', value: st ? `${(st.progress * 100).toFixed(1)}%` : DASH },
    { label: 'Buffer ahead', value: seconds(i.bufferAheadSec) },
  ]
  // Optional chaining: a TV app newer than the server may get a status without these fields.
  if (st?.storage?.mode === 'rolling') {
    if (st.window) torrent.push({ label: 'Window', value: `${formatClock(st.window.fromSec)} – ${formatClock(st.window.toSec)}` })
    const spilled = st.storage.spilledBytes > 0 ? ` (+${formatBytes(st.storage.spilledBytes)} on disk)` : ''
    torrent.push({ label: 'Memory', value: `${formatBytes(st.storage.memoryBytes)} / ${formatBytes(st.storage.memoryLimitBytes)}${spilled}` })
  }

  return [
    {
      title: 'Movie',
      rows: [
        { label: 'Title', value: i.title ? (i.year ? `${i.title} (${i.year})` : i.title) : DASH },
        { label: 'Release', value: i.session?.release?.name ?? DASH },
      ],
    },
    {
      title: 'Playback',
      rows: [
        { label: 'Mode', value: i.session ? `${modeLabel(i.mode, out?.audio ?? i.session.audioMode)} — ${i.modeReason}` : DASH },
        { label: 'Engine', value: i.engine === 'avplay' ? 'AVPlay (native)' : 'hls.js' },
        { label: 'Device', value: i.session?.clientName || DASH },
      ],
    },
    {
      title: 'Video',
      rows: [
        {
          label: 'Source',
          value: m ? `${codecLabel(m.videoCodec)} ${m.bitDepth}-bit · ${resolutionLabel(m.width, m.height)} · ${dynamicRangeLabel(m.hdr, m.dvProfile)} · ${containerLabel(m.container)}` : DASH,
        },
        { label: 'Source bitrate', value: m?.avgBitrate ? `${formatBitrate(m.avgBitrate)} avg` : DASH },
        { label: 'Output', value: out ? outputVideo(out) : DASH },
      ],
    },
    {
      title: 'Audio',
      rows: [
        { label: 'Source', value: m?.audio ? `${audioSource}${m.audio.lang ? ` · ${m.audio.lang.toUpperCase()}` : ''}` : DASH },
        { label: 'Output', value: out ? outputAudio(out, audioSource) : DASH },
        { label: 'Subtitle', value: i.subtitle ?? 'Off' },
      ],
    },
    { title: 'Torrent', rows: torrent },
    {
      title: 'Session',
      rows: [
        { label: 'Segments ready', value: st ? `${st.segmentsDone}${st.encodedAheadSec != null ? ` (${seconds(st.encodedAheadSec)} encoded ahead)` : ''}` : DASH },
        { label: 'Encoder', value: st ? (st.paused ? 'paused' : st.encoding ? 'running' : 'idle') : DASH },
        { label: 'Last error', value: st?.lastError ?? DASH },
      ],
    },
  ]
}
