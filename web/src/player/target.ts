/** What the player plays: a movie, or an episode of a show (TMDB TV id). */
export type PlayerTarget = { kind: 'movie'; tmdbId: number } | { kind: 'episode'; showId: number; season: number; number: number }

/** From the route params of `/watch/:id` or `/watch/show/:showId/:season/:episode`. */
export function playerTarget(p: Record<string, string | undefined>): PlayerTarget {
  if (p.showId !== undefined) return { kind: 'episode', showId: Number(p.showId), season: Number(p.season), number: Number(p.episode) }
  return { kind: 'movie', tmdbId: Number(p.id) }
}

/** Player URL; no torrent → the episode's default version (episodes only). */
export function watchUrl(target: PlayerTarget, torrentId: string | null, t?: number, storage?: 'full' | 'rolling'): string {
  const base = target.kind === 'movie' ? `/watch/${target.tmdbId}` : `/watch/show/${target.showId}/${target.season}/${target.number}`
  const q = [torrentId ? `torrent=${encodeURIComponent(torrentId)}` : null, t !== undefined ? `t=${Math.floor(t)}` : null, storage ? `storage=${storage}` : null].filter(Boolean)
  return q.length ? `${base}?${q.join('&')}` : base
}

export function backUrl(target: PlayerTarget): string {
  return target.kind === 'movie' ? `/movie/${target.tmdbId}` : `/show/${target.showId}`
}

const pad = (n: number) => String(n).padStart(2, '0')

export function episodeCode(season: number, number: number): string {
  return `S${pad(season)}E${pad(number)}`
}

export function episodeTitle(show: string, season: number, number: number, name: string | null): string {
  return [show, episodeCode(season, number), name].filter(Boolean).join(' · ')
}
