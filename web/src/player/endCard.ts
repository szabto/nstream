/** The end card appears this many seconds before an episode ends (spec §7). */
export const END_CARD_SEC = 30
/** …and counts down this long before playing the next episode. */
export const COUNTDOWN_SEC = 10
/** Shorter "episodes" are bad metadata: no end card. */
const MIN_EPISODE_SEC = 120

export function endCardVisible(time: number, duration: number, dismissed: boolean): boolean {
  if (dismissed || !(duration >= MIN_EPISODE_SEC)) return false
  return duration - time <= END_CARD_SEC
}

/** Seconds left after `elapsedSec` more; frozen while paused (no auto-advance on a paused frame). */
export function countdownTick(left: number, paused: boolean, elapsedSec: number): number {
  return paused ? left : Math.max(0, left - elapsedSec)
}
