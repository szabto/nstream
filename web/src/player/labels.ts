import type { AudioTrack, SubtitleTrack } from '../api.ts'

const NAMES: Record<string, string> = { hun: 'Magyar', hu: 'Magyar', eng: 'English', en: 'English' }

export function langName(code: string | null): string {
  if (!code) return 'Unknown'
  return NAMES[code.toLowerCase()] ?? code.toUpperCase()
}

const channelLayout = (n: number): string => (n >= 8 ? '7.1' : n >= 6 ? '5.1' : n === 1 ? 'mono' : 'stereo')

export function audioLabel(t: AudioTrack): string {
  const base = langName(t.lang)
  return t.title ? `${base} — ${t.title}` : `${base} (${t.codec.toUpperCase()} ${channelLayout(t.channels)})`
}

export function subtitleLabel(t: SubtitleTrack): string {
  let s = langName(t.lang)
  if (t.title && !/^forced$/i.test(t.title)) s += ` — ${t.title}`
  if (t.forced) s += ' (forced)'
  if (t.kind === 'image') s += ' · image'
  return s
}

/** The badge for the active playback mode (spec §15.1). */
export function modeLabel(mode: 'direct' | 'remux' | 'transcode', audioMode: 'copy' | 'aac' | 'eac3'): string {
  if (mode === 'direct') return 'Original'
  if (mode === 'transcode') return 'Transcoded'
  return audioMode === 'copy' ? 'Original – repackaged' : 'Remux – audio converted'
}
