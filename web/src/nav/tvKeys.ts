export type TvAction = 'back' | 'playpause' | 'play' | 'pause' | 'stop' | 'ff' | 'rew' | 'red' | 'green'

const CODE_ACTION: Record<number, TvAction> = {
  10009: 'back',
  10252: 'playpause',
  415: 'play',
  19: 'pause',
  413: 'stop',
  417: 'ff',
  412: 'rew',
  403: 'red',
  404: 'green',
}

const REGISTER_KEYS = ['MediaPlayPause', 'MediaPlay', 'MediaPause', 'MediaStop', 'MediaFastForward', 'MediaRewind', 'ColorF0Red', 'ColorF1Green']

interface TvInputDevice {
  registerKey: (key: string) => void
}

type TizenGlobal = { tvinputdevice?: TvInputDevice }

function isTextField(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el) return false
  if (el.tagName === 'TEXTAREA') return true
  // A range input (the player's seek/volume sliders) isn't a text field — Escape/Backspace on
  // one should still count as Back, e.g. to hide the controls while the seek bar has focus.
  return el.tagName === 'INPUT' && (el as HTMLInputElement).type !== 'range'
}

/** Registers the Tizen remote keys this app responds to. Safe to call on any platform. */
export function registerTvKeys(): void {
  const tizen = (window as unknown as { tizen?: TizenGlobal }).tizen
  const device = tizen?.tvinputdevice
  if (!device) return
  for (const key of REGISTER_KEYS) {
    try {
      device.registerKey(key)
    } catch {
      /* this TV model doesn't support the key — ignore and move on */
    }
  }
}

/** Pure mapping from a keydown event to a logical TV action, or null if unrecognised. */
export function keyAction(e: KeyboardEvent): TvAction | null {
  const mapped = CODE_ACTION[e.keyCode]
  if (mapped) return mapped
  if ((e.key === 'Escape' || e.key === 'Backspace') && !isTextField(e.target)) return 'back'
  return null
}
