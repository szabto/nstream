import { it, expect } from 'vitest'
import { COUNTDOWN_SEC, countdownTick, endCardVisible } from '../../web/src/player/endCard.ts'

it('visible in the last 30 s of an episode, unless dismissed or the duration is implausible', () => {
  expect(endCardVisible(3000 - 31, 3000, false)).toBe(false)
  expect(endCardVisible(3000 - 30, 3000, false)).toBe(true)
  expect(endCardVisible(3000, 3000, false)).toBe(true)
  expect(endCardVisible(2990, 3000, true)).toBe(false)
  expect(endCardVisible(100, 110, false)).toBe(false) // < 2 min: bad metadata
  expect(endCardVisible(0, 0, false)).toBe(false)
})

it('the countdown does not run while paused', () => {
  expect(countdownTick(COUNTDOWN_SEC, false, 0.25)).toBe(COUNTDOWN_SEC - 0.25)
  expect(countdownTick(5, true, 3)).toBe(5)
  expect(countdownTick(0.1, false, 0.25)).toBe(0)
})

it('a dismissed card stays dismissed (seeking back out and in does not re-arm it)', () => {
  const dismissed = true
  expect(endCardVisible(2900, 3000, dismissed)).toBe(false)
  expect(endCardVisible(2990, 3000, dismissed)).toBe(false)
})
