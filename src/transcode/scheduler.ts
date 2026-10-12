export const LOOKAHEAD = 4
export const PAUSE_AHEAD = 20
export const RESUME_AHEAD = 10

export interface EncoderView {
  running: boolean
  startSegment: number
  /** Highest segment completed by this run; startSegment - 1 when none yet. */
  highestDone: number
}

export type SegmentAction = 'serve' | 'wait' | 'restart'

export function decideSegment(n: number, done: boolean, enc: EncoderView | null): SegmentAction {
  if (done) return 'serve'
  if (enc && enc.running && n >= enc.startSegment && n <= enc.highestDone + LOOKAHEAD) return 'wait'
  return 'restart'
}

export function throttle(lastRequested: number, highestDone: number, paused: boolean): 'pause' | 'resume' | null {
  const ahead = highestDone - lastRequested
  if (!paused && ahead > PAUSE_AHEAD) return 'pause'
  if (paused && ahead <= RESUME_AHEAD) return 'resume'
  return null
}
