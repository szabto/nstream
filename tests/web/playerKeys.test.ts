import { it, expect, describe } from 'vitest'
import { playerArrowAction, playerBackAction, shouldBlurOnHide } from '../../web/src/player/keys.ts'

describe('playerArrowAction', () => {
  it('seeks back/forward on Left/Right when focus is not inside the controls bar or a panel', () => {
    expect(playerArrowAction('ArrowLeft', false)).toBe('seek-back')
    expect(playerArrowAction('ArrowRight', false)).toBe('seek-fwd')
  })

  it('shows the controls on Up/Down when focus is not inside the controls bar or a panel', () => {
    expect(playerArrowAction('ArrowUp', false)).toBe('show-controls')
    expect(playerArrowAction('ArrowDown', false)).toBe('show-controls')
  })

  it('defers to spatial navigation for every arrow once focus is inside the controls bar or a panel', () => {
    expect(playerArrowAction('ArrowLeft', true)).toBe(null)
    expect(playerArrowAction('ArrowRight', true)).toBe(null)
    expect(playerArrowAction('ArrowUp', true)).toBe(null)
    expect(playerArrowAction('ArrowDown', true)).toBe(null)
  })

  it('returns null for unrelated keys', () => {
    expect(playerArrowAction('Enter', false)).toBe(null)
    expect(playerArrowAction(' ', false)).toBe(null)
  })

  it('hides the controls on Up from the seek bar instead of deferring to spatial nav', () => {
    expect(playerArrowAction('ArrowUp', true, true)).toBe('hide-controls')
  })

  it('still defers Down (and Left/Right) from the seek bar to spatial navigation', () => {
    expect(playerArrowAction('ArrowDown', true, true)).toBe(null)
    expect(playerArrowAction('ArrowLeft', true, true)).toBe(null)
    expect(playerArrowAction('ArrowRight', true, true)).toBe(null)
  })

})

describe('playerBackAction', () => {
  it('closes an open panel first, regardless of controls visibility', () => {
    expect(playerBackAction(true, true)).toBe('close-panel')
    expect(playerBackAction(true, false)).toBe('close-panel')
  })

  it('hides the controls when no panel is open and the controls are visible', () => {
    expect(playerBackAction(false, true)).toBe('hide-controls')
  })

  it('leaves the player when no panel is open and the controls are already hidden', () => {
    expect(playerBackAction(false, false)).toBe('exit')
  })
})

describe('shouldBlurOnHide', () => {
  it('blurs when focus is in the controls bar and no panel is open', () => {
    expect(shouldBlurOnHide(true, false)).toBe(true)
  })

  it('never blurs while a panel is open, even if focus is inside the controls bar', () => {
    expect(shouldBlurOnHide(true, true)).toBe(false)
  })

  it('does nothing when focus was never inside the controls bar', () => {
    expect(shouldBlurOnHide(false, false)).toBe(false)
    expect(shouldBlurOnHide(false, true)).toBe(false)
  })
})
