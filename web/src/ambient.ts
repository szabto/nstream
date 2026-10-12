import type { CardMovie } from './api.ts'
import { tmdbImage } from './format.ts'

export interface FocusDebouncer<T> {
  /** Schedules `value` to be delivered to the `emit` callback after the configured delay,
   *  cancelling whatever delivery was still pending — so a burst of focus/hover changes (fast
   *  scrolling through a row) collapses into a single emit of the last value once things settle. */
  set(value: T): void
  /** Cancels a still-pending delivery without firing it. Safe to call after it already fired, or
   *  when nothing is pending. */
  clear(): void
}

/**
 * Framework-agnostic debounce: plain setTimeout/clearTimeout wiring, usable from a React effect
 * (see Home.tsx) and testable directly with fake timers (see tests/web/ambient.test.ts). Kept
 * generic/pure (no DOM, no React) so it has nothing to do with *what* is being debounced — Home
 * uses it for "which movie is currently focused/hovered".
 */
export function createFocusDebouncer<T>(ms: number, emit: (value: T) => void): FocusDebouncer<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  return {
    set(value: T) {
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        emit(value)
      }, ms)
    },
    clear() {
      if (timer !== null) clearTimeout(timer)
      timer = null
    },
  }
}

/**
 * Which movie the ambient backdrop (and the Home hero text block) should reflect: whichever card
 * is currently focused (TV remote) or hovered (mouse), debounced via createFocusDebouncer; or,
 * once that settles back to nothing, the trending hero. Pure so the fallback rule is unit
 * tested without needing to render anything.
 */
export function pickAmbientMovie(focused: CardMovie | null, hero: CardMovie | null): CardMovie | null {
  return focused ?? hero
}

/** The backdrop image url the ambient layer should be showing right now — the focused/hovered
 *  movie's, falling back to the hero's, or null if neither has one. TV-sized (`w1280`), not
 *  `original`, per the global image-size constraint (only the hero/ambient's own movie detail
 *  backdrop ever needs that, and this app no longer requests `original` for it). */
export function ambientBackdrop(focused: CardMovie | null, hero: CardMovie | null): string | null {
  const movie = pickAmbientMovie(focused, hero)
  return movie ? tmdbImage(movie.backdropPath, 'w1280') : null
}
