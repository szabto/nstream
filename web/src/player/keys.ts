export type PlayerArrowAction = 'seek-back' | 'seek-fwd' | 'show-controls' | 'hide-controls' | null

/**
 * Decides what Left/Right/Up/Down should do during playback, matching Netflix-style TV
 * semantics: the arrows seek/reveal controls only while nothing inside the controls bar or an
 * open panel has focus (i.e. focus is on the body, the video, or the player shell). Once focus
 * is on a control or panel item, arrows are left entirely to spatial navigation (D-pad focus
 * movement) instead of also seeking/hiding — otherwise every Left/Right during playback both
 * seeks *and* steals/drifts focus, making it impossible to navigate the control buttons.
 *
 * One exception: the seek bar sits at the top of the controls' bottom block, with nothing of
 * substance above it to navigate to with Up — so Up from there hides the controls instead of
 * handing off to spatial nav (which would otherwise just hop focus up to the tiny Back button).
 */
export function playerArrowAction(key: string, focusInControls: boolean, onSeekBar = false): PlayerArrowAction {
  if (onSeekBar && key === 'ArrowUp') return 'hide-controls'
  if (focusInControls) return null
  if (key === 'ArrowLeft') return 'seek-back'
  if (key === 'ArrowRight') return 'seek-fwd'
  if (key === 'ArrowUp' || key === 'ArrowDown') return 'show-controls'
  return null
}

export type PlayerBackAction = 'close-panel' | 'hide-controls' | 'exit'

/**
 * Precedence for the remote Back / Escape key while the player is mounted: an open panel always
 * closes first; otherwise, if the controls are currently shown, Back hides them (and blurs
 * whatever had focus) rather than immediately leaving the player — matching the reported bug
 * where Back with the seek bar focused fell straight through to navigating away. Only once the
 * controls are already hidden does Back actually leave the player.
 */
export function playerBackAction(panelOpen: boolean, controlsVisible: boolean): PlayerBackAction {
  if (panelOpen) return 'close-panel'
  if (controlsVisible) return 'hide-controls'
  return 'exit'
}

/**
 * Whether the controls-auto-hide timer should blur the currently focused element. Never while a
 * panel is open — the controls bar (which wraps any open panel) stays visibly shown the whole
 * time a panel is open regardless of the hide timer, so blurring on timeout would silently drop
 * focus out from under someone still browsing a panel with the remote, making the next
 * arrow-key press seek/jump to play-pause instead of continuing to navigate the panel.
 */
export function shouldBlurOnHide(focusInControls: boolean, panelOpen: boolean): boolean {
  return focusInControls && !panelOpen
}
