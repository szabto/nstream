import type { Lang, Release, Resolution } from './types.ts'

export const RESOLUTION_ORDER: Resolution[] = ['2160p', '1080p', '720p', 'SD']

export interface RankPrefs {
  lang: Lang
  maxResolution: Resolution
  showAll: boolean
}

export interface ReleaseGroup {
  resolution: Resolution
  releases: Release[]
}

const resRank = (r: Resolution): number => RESOLUTION_ORDER.indexOf(r)

export function matchesLang(r: Release, lang: Lang): boolean {
  return r.lang === lang && !r.parsed.foreignLanguage
}

export function visibleReleases(rs: Release[], showAll: boolean): Release[] {
  return rs.filter(
    (r) => !r.parsed.discImage && (showAll || (!r.parsed.flags.includes('EXTRAS') && !r.parsed.flags.includes('3D'))),
  )
}

export function groupByResolution(rs: Release[], prefs: RankPrefs): ReleaseGroup[] {
  const visible = visibleReleases(rs, prefs.showAll)
  return RESOLUTION_ORDER.map((resolution) => ({
    resolution,
    releases: visible
      .filter((r) => r.parsed.resolution === resolution)
      .sort((a, b) => Number(matchesLang(b, prefs.lang)) - Number(matchesLang(a, prefs.lang)) || b.seeders - a.seeders),
  })).filter((g) => g.releases.length > 0)
}

export function pickDefault(rs: Release[], prefs: RankPrefs): Release | null {
  const seeded = visibleReleases(rs, false).filter((r) => r.seeders > 0)
  if (seeded.length === 0) return null
  const withinMax = seeded.filter((r) => resRank(r.parsed.resolution) >= resRank(prefs.maxResolution))
  const pool = withinMax.length > 0 ? withinMax : seeded
  return [...pool].sort(
    (a, b) =>
      Number(matchesLang(b, prefs.lang)) - Number(matchesLang(a, prefs.lang)) ||
      resRank(a.parsed.resolution) - resRank(b.parsed.resolution) ||
      b.seeders - a.seeders,
  )[0]
}

export function availabilityOf(rs: Release[]): { available: boolean; bestSeeders: number } {
  const bestSeeders = visibleReleases(rs, true).reduce((max, r) => Math.max(max, r.seeders), 0)
  return { available: bestSeeders > 0, bestSeeders }
}
