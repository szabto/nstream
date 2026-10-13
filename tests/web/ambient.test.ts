import { it, expect, describe, vi, beforeEach, afterEach } from 'vitest'
import { createFocusDebouncer, pickAmbientMovie, ambientBackdrop } from '../../web/src/ambient.ts'
import type { CardMovie } from '../../web/src/api.ts'

// Ambient.tsx itself is DOM-heavy (Image().decode(), background-image swapping, CSS classes) and
// this project has no jsdom/DOM test harness (see useSpatialNav.test.ts) — so only the pure
// "what should be shown" decisions are tested here: the debounce timing, and which movie's
// backdrop wins. The component wiring is exercised manually / via the running app.

function movie(id: number, backdropPath: string | null = `/b${id}.jpg`): CardMovie {
  return {
    id,
    title: `Movie ${id}`,
    originalTitle: `Movie ${id}`,
    year: 2020,
    overview: '',
    posterPath: null,
    backdropPath,
    rating: 7,
    genreIds: [],
    progress: null,
    availability: null,
    download: null,
    imdb: null,
    episode: null,
  }
}

describe('createFocusDebouncer', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('emits the value only after the delay has fully elapsed', () => {
    const emit = vi.fn()
    const d = createFocusDebouncer<string>(250, emit)
    d.set('a')
    vi.advanceTimersByTime(249)
    expect(emit).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(emit).toHaveBeenCalledWith('a')
    expect(emit).toHaveBeenCalledTimes(1)
  })

  it('collapses rapid changes (fast scrolling through a row) into a single emit of the latest value', () => {
    const emit = vi.fn()
    const d = createFocusDebouncer<string>(250, emit)
    d.set('a')
    vi.advanceTimersByTime(100)
    d.set('b')
    vi.advanceTimersByTime(100)
    d.set('c')
    vi.advanceTimersByTime(250)
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit).toHaveBeenCalledWith('c')
  })

  it('clear() cancels a pending emit so it never fires', () => {
    const emit = vi.fn()
    const d = createFocusDebouncer<string>(250, emit)
    d.set('a')
    d.clear()
    vi.advanceTimersByTime(10_000)
    expect(emit).not.toHaveBeenCalled()
  })

  it('clear() after the emit already fired is a harmless no-op', () => {
    const emit = vi.fn()
    const d = createFocusDebouncer<string>(250, emit)
    d.set('a')
    vi.advanceTimersByTime(250)
    expect(() => d.clear()).not.toThrow()
    expect(emit).toHaveBeenCalledTimes(1)
  })
})

describe('pickAmbientMovie', () => {
  it('prefers the focused/hovered movie when there is one', () => {
    const focused = movie(1)
    const hero = movie(2)
    expect(pickAmbientMovie(focused, hero)).toBe(focused)
  })

  it('falls back to the trending hero when nothing is focused/hovered', () => {
    const hero = movie(2)
    expect(pickAmbientMovie(null, hero)).toBe(hero)
  })

  it('returns null when there is neither a focused movie nor a hero', () => {
    expect(pickAmbientMovie(null, null)).toBe(null)
  })
})

describe('ambientBackdrop', () => {
  it("picks the focused movie's backdrop image", () => {
    const focused = movie(1, '/focused.jpg')
    const hero = movie(2, '/hero.jpg')
    expect(ambientBackdrop(focused, hero)).toBe('https://image.tmdb.org/t/p/w1280/focused.jpg')
  })

  it("falls back to the hero's backdrop when nothing is focused", () => {
    const hero = movie(2, '/hero.jpg')
    expect(ambientBackdrop(null, hero)).toBe('https://image.tmdb.org/t/p/w1280/hero.jpg')
  })

  it('returns null when neither movie has a backdrop to show', () => {
    expect(ambientBackdrop(null, null)).toBe(null)
    expect(ambientBackdrop(movie(1, null), null)).toBe(null)
  })
})
