import { it, expect, describe } from 'vitest'
import { keyAction } from '../../web/src/nav/tvKeys.ts'

function key(opts: { keyCode?: number; key?: string; target?: unknown }): KeyboardEvent {
  return { keyCode: opts.keyCode ?? 0, key: opts.key ?? '', target: opts.target ?? { tagName: 'DIV' } } as unknown as KeyboardEvent
}

describe('keyAction', () => {
  it('maps Tizen remote key codes to actions', () => {
    expect(keyAction(key({ keyCode: 10009 }))).toBe('back')
    expect(keyAction(key({ keyCode: 10252 }))).toBe('playpause')
    expect(keyAction(key({ keyCode: 415 }))).toBe('play')
    expect(keyAction(key({ keyCode: 19 }))).toBe('pause')
    expect(keyAction(key({ keyCode: 413 }))).toBe('stop')
    expect(keyAction(key({ keyCode: 417 }))).toBe('ff')
    expect(keyAction(key({ keyCode: 412 }))).toBe('rew')
    expect(keyAction(key({ keyCode: 403 }))).toBe('red')
    expect(keyAction(key({ keyCode: 404 }))).toBe('green')
  })

  it('maps Escape and Backspace to back when not focused on a text field', () => {
    expect(keyAction(key({ key: 'Escape', target: { tagName: 'DIV' } }))).toBe('back')
    expect(keyAction(key({ key: 'Backspace', target: { tagName: 'DIV' } }))).toBe('back')
  })

  it('does not treat Backspace as back while typing in an input', () => {
    expect(keyAction(key({ key: 'Backspace', target: { tagName: 'INPUT' } }))).toBe(null)
  })

  it('treats Escape on a range input (the player seek/volume bar) as back, not as typing', () => {
    expect(keyAction(key({ key: 'Escape', target: { tagName: 'INPUT', type: 'range' } }))).toBe('back')
  })

  it('does not treat Escape as back while typing in a textarea', () => {
    expect(keyAction(key({ key: 'Escape', target: { tagName: 'TEXTAREA' } }))).toBe(null)
  })

  it('returns null for unrelated keys', () => {
    expect(keyAction(key({ key: 'a', keyCode: 65 }))).toBe(null)
  })
})
