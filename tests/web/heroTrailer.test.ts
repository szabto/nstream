import { it, expect } from 'vitest'
import { dropsTrailer } from '../../web/src/components/HeroTrailer.tsx'

// Measured on the Samsung TV: a loaded YouTube trailer (playing, or paused and hidden) made every
// remote move stutter (2.3 s of lost frames over four row changes, none without it). Any remote
// key drops it at once; the next one starts only after the dwell again.
it('any remote key drops the trailer; modifier keys alone do not', () => {
  for (const k of ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Enter', 'Escape', 'Backspace', 'MediaPlayPause']) expect(dropsTrailer(k)).toBe(true)
  for (const k of ['Shift', 'Control', 'Alt', 'Meta']) expect(dropsTrailer(k)).toBe(false)
})
