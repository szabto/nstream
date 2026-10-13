import { watchUrl } from './target.ts'

/**
 * Leaving the player: the final progress report must reach the server before the session is
 * ended — a DELETE that wins the race makes the report 404 (session gone) and the position is
 * lost. The report is sent with `keepalive` by the caller so it survives page teardown.
 */
export function leaveSession(report: () => Promise<unknown>, end: () => void): Promise<void> {
  return report().then(
    () => end(),
    () => end(),
  )
}

/** Player URL for switching release mid-playback; keeps the chosen storage mode (the movie case of `watchUrl`). */
export function qualityUrl(tmdbId: number, torrentId: string, t: number, storage: 'full' | 'rolling' | undefined): string {
  return watchUrl({ kind: 'movie', tmdbId }, torrentId, t, storage)
}
