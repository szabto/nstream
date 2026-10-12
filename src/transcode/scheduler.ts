export const LOOKAHEAD = 4
export const PAUSE_AHEAD = 20
export const RESUME_AHEAD = 10
/** Finished segments kept on disk behind the viewer (~5 min at 6 s); older ones are deleted. */
export const KEEP_BEHIND = 50
/** Finished segments kept ahead of the viewer (e.g. an older run's output after seeking back). Above PAUSE_AHEAD so the live run is never pruned. */
export const KEEP_AHEAD = 50

export interface EncoderView {
  running: boolean
  startSegment: number
  /** Highest segment completed by this run; startSegment - 1 when none yet. */
  highestDone: number
}

export type SegmentAction = 'serve' | 'wait' | 'restart'

export function decideSegment(n: number, done: boolean, enc: EncoderView | null): SegmentAction {
  if (done) return 'serve'
  // n <= highestDone without being done means this run produced it but it was pruned: restart there.
  if (enc && enc.running && n >= enc.startSegment && n > enc.highestDone && n <= enc.highestDone + LOOKAHEAD) return 'wait'
  return 'restart'
}

export function throttle(lastRequested: number, highestDone: number, paused: boolean): 'pause' | 'resume' | null {
  const ahead = highestDone - lastRequested
  if (!paused && ahead > PAUSE_AHEAD) return 'pause'
  if (paused && ahead <= RESUME_AHEAD) return 'resume'
  return null
}

/** Whether finished segment n is outside the on-disk window around the viewer's last request. */
export function prunable(n: number, lastRequested: number): boolean {
  return n < lastRequested - KEEP_BEHIND || n > lastRequested + KEEP_AHEAD
}
