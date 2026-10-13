import type { EpisodeProgress } from './progress.ts'

/** Below this a started episode plays from the start (as the movie resume rule). */
const MIN_RESUME_SEC = 60

/**
 * What the show page's Play plays: the most recently watched episode if unfinished, else the one
 * after it (next season's first after a season's last); nothing watched → S1E1 (the first regular
 * season with episodes). Null when the latest watched episode was the show's last.
 */
export function nextUp(history: EpisodeProgress[], seasons: { number: number; episodeCount: number }[]): { season: number; number: number; position: number } | null {
  const regular = seasons.filter((s) => s.number > 0 && s.episodeCount > 0).sort((a, b) => a.number - b.number)
  const latest = [...history].sort((a, b) => b.updatedAt - a.updatedAt)[0]
  if (!latest) {
    const first = regular[0] ?? seasons.find((s) => s.episodeCount > 0)
    return first ? { season: first.number, number: 1, position: 0 } : null
  }
  if (!latest.watched) return { season: latest.season, number: latest.number, position: latest.position >= MIN_RESUME_SEC ? latest.position : 0 }
  const cur = seasons.find((s) => s.number === latest.season)
  if (cur && latest.number < cur.episodeCount) return { season: latest.season, number: latest.number + 1, position: 0 }
  const next = regular.find((s) => s.number > latest.season)
  return next ? { season: next.number, number: 1, position: 0 } : null
}
