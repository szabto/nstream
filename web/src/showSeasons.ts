import type { SeasonSummary } from '../../src/tmdb/client.ts'

/** The season a show page opens on: the first regular season that has episodes; specials only as a last resort. */
export function defaultSeason(seasons: SeasonSummary[]): number | null {
  return seasons.find((s) => s.number > 0 && s.episodeCount > 0)?.number ?? seasons[0]?.number ?? null
}

/** "N seasons": regular seasons that actually have episodes (announced ones don't count). */
export function seasonCount(seasons: SeasonSummary[]): number {
  return seasons.filter((s) => s.number > 0 && s.episodeCount > 0).length
}
