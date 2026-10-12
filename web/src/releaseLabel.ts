import type { Release } from './api.ts'

export function releaseChips(r: Release): string[] {
  const p = r.parsed
  return [p.source, p.videoCodec, ...p.hdr, ...p.audio, ...p.flags, p.foreignLanguage].filter((x): x is string => Boolean(x))
}

export function seederTone(n: number): 'none' | 'low' | 'ok' | 'high' {
  if (n <= 0) return 'none'
  if (n < 5) return 'low'
  if (n < 50) return 'ok'
  return 'high'
}
