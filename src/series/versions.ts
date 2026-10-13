import { matchesLang, RESOLUTION_ORDER, visibleReleases } from '../ncore/ranking.ts'
import type { RankPrefs } from '../ncore/ranking.ts'
import type { Release, Resolution } from '../ncore/types.ts'
import type { ReleaseKind } from './episodes.ts'
import type { SeriesRelease } from './releases.ts'

export interface EpisodeVersion {
  release: Release
  kind: ReleaseKind
  fileIndex: number
  /** The episode file's size (not the whole pack's). */
  sizeBytes: number
}

const resRank = (r: Resolution) => RESOLUTION_ORDER.indexOf(r)

/** Language, then the highest resolution within the max, then seeders (seeded releases only). */
function compare(prefs: RankPrefs) {
  return (a: Release, b: Release) =>
    Number(matchesLang(b, prefs.lang)) - Number(matchesLang(a, prefs.lang)) ||
    resRank(a.parsed.resolution) - resRank(b.parsed.resolution) ||
    b.seeders - a.seeders
}

function withinMax<T>(items: T[], release: (t: T) => Release, prefs: RankPrefs): T[] {
  const ok = items.filter((t) => resRank(release(t).parsed.resolution) >= resRank(prefs.maxResolution))
  return ok.length > 0 ? ok : items
}

/** The version an episode plays by default (spec §5); null when no seeded release contains it. */
export function pickEpisodeVersion(versions: EpisodeVersion[], prefs: RankPrefs, lastTorrentId?: string | null): EpisodeVersion | null {
  const visible = new Set(visibleReleases(versions.map((v) => v.release), false))
  const seeded = versions.filter((v) => v.release.seeders > 0 && visible.has(v.release))
  if (seeded.length === 0) return null
  const last = lastTorrentId ? seeded.find((v) => v.release.torrentId === lastTorrentId) : undefined
  if (last) return last
  const cmp = compare(prefs)
  return [...withinMax(seeded, (v) => v.release, prefs)].sort((a, b) => cmp(a.release, b.release) || Number(a.kind === 'episode') - Number(b.kind === 'episode'))[0]
}

/**
 * File-list reading order for a season, following the default rule: seeded first, then within
 * the max resolution (an over-max pack is only a fallback), then language / resolution / seeders.
 */
export function rankCandidates(rs: SeriesRelease[], prefs: RankPrefs): SeriesRelease[] {
  const cmp = compare(prefs)
  const fits = (r: Release) => resRank(r.parsed.resolution) >= resRank(prefs.maxResolution)
  return [...rs].sort((a, b) =>
    Number(b.release.seeders > 0) - Number(a.release.seeders > 0) ||
    Number(fits(b.release)) - Number(fits(a.release)) ||
    cmp(a.release, b.release))
}
