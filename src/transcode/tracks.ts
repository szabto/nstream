import type { Lang } from '../ncore/types.ts'
import type { AudioTrack } from './probe.ts'

const LANG_CODES: Record<Lang, string[]> = {
  hu: ['hu', 'hun', 'hungarian', 'magyar'],
  en: ['en', 'eng', 'english'],
}

export function langMatches(trackLang: string | null, lang: Lang): boolean {
  return trackLang !== null && LANG_CODES[lang].includes(trackLang.toLowerCase())
}

const isCommentary = (t: AudioTrack): boolean => /comment/i.test(t.title ?? '')

export function pickAudio(tracks: AudioTrack[], lang: Lang): number | null {
  if (tracks.length === 0) return null
  const preferred = tracks.find((t) => langMatches(t.lang, lang) && !isCommentary(t))
  if (preferred) return preferred.index
  const def = tracks.find((t) => t.isDefault)
  return (def ?? tracks[0]).index
}
