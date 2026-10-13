import type { CardMovie, EpisodeRow, SeasonPage, ShowPage } from './api.ts'
import type { SeasonSummary } from '../../src/tmdb/client.ts'
import { episodeCode, watchUrl } from './player/target.ts'

/** The show page's Play button: resume (a position to resume) / next / first episode; null next-up = all watched. */
export function playLabel(next: ShowPage['nextUp']): string {
  if (!next) return 'Watch again'
  const code = episodeCode(next.season, next.number)
  return next.position > 0 ? `Resume ${code}` : `Play ${code}`
}

export function episodeState(row: EpisodeRow): { watched: boolean; percent: number | null; available: boolean } {
  const p = row.progress
  const watched = p?.watched ?? false
  const percent = p && !watched && p.duration > 0 && p.position > 0 ? Math.round((p.position / p.duration) * 100) : null
  return { watched, percent, available: row.available }
}

/** Season pill badge: "6/10" once some are watched, else the episode count. */
export function seasonPillCount(watched: number | undefined, episodeCount: number): string {
  return watched ? `${watched}/${episodeCount}` : String(episodeCount)
}

/** What the hero Play plays: next-up, or — everything watched — the first regular episode again. */
export function playTarget(next: ShowPage['nextUp'], seasons: SeasonSummary[]): { season: number; number: number; position: number } | null {
  if (next) return next
  const first = seasons.filter((s) => s.number > 0 && s.episodeCount > 0).sort((a, b) => a.number - b.number)[0]
  return first ? { season: first.number, number: 1, position: 0 } : null
}

/** The default version the loaded season page already knows for an episode (saves the player a lookup). */
export function knownVersion(season: Pick<SeasonPage, 'number' | 'episodes'> | null, ep: { season: number; number: number }): string | null {
  if (!season || season.number !== ep.season) return null
  return season.episodes.find((e) => e.number === ep.number)?.defaultTorrentId ?? null
}

/** "S02E05 · 12 min left" for a started episode, "Next: S02E06" otherwise. */
export function continueLabel(ep: NonNullable<CardMovie['episode']>): string {
  const code = episodeCode(ep.season, ep.number)
  if (ep.position > 0 && ep.duration > 0) return `${code} · ${Math.max(1, Math.round((ep.duration - ep.position) / 60))} min left`
  return `Next: ${code}`
}

/** Where the home hero's Play goes: a movie's page (autoplay), a show's episode, else the show page. */
export function heroPlayHref(m: { id: number; kind?: 'movie' | 'show'; episode?: CardMovie['episode'] }): string {
  if (m.kind !== 'show') return `/movie/${m.id}?play=1`
  if (!m.episode) return `/show/${m.id}`
  return watchUrl({ kind: 'episode', showId: m.id, season: m.episode.season, number: m.episode.number }, null)
}
