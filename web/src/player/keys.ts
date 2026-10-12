export type PlayerArrowAction = 'seek-back' | 'seek-fwd' | 'show-controls' | null

/**
 * Decides what Left/Right/Up/Down should do during playback, matching Netflix-style TV
 * semantics: the arrows seek/reveal controls only while nothing inside the controls bar or an
 * open panel has focus (i.e. focus is on the body, the video, or the player shell). Once focus
 * is on a control or panel item, arrows are left entirely to spatial navigation (D-pad focus
 * movement) instead of also seeking/hiding — otherwise every Left/Right during playback both
 * seeks *and* steals/drifts focus, making it impossible to navigate the control buttons.
 */
export function playerArrowAction(key: string, focusInControls: boolean): PlayerArrowAction {
  if (focusInControls) return null
  if (key === 'ArrowLeft') return 'seek-back'
  if (key === 'ArrowRight') return 'seek-fwd'
  if (key === 'ArrowUp' || key === 'ArrowDown') return 'show-controls'
  return null
}
