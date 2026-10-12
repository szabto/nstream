import { describe, it, expect } from 'vitest'
import { decideSegment, KEEP_AHEAD, KEEP_BEHIND, PAUSE_AHEAD, prunable, throttle } from '../../src/transcode/scheduler.ts'

describe('decideSegment', () => {
  const enc = { running: true, startSegment: 10, highestDone: 12 }
  it('serves completed segments', () => expect(decideSegment(11, true, enc)).toBe('serve'))
  it('waits for segments the running encoder will reach soon', () => {
    expect(decideSegment(13, false, enc)).toBe('wait')
    expect(decideSegment(16, false, enc)).toBe('wait')
  })
  it('restarts for far-ahead, behind-start, or no encoder', () => {
    expect(decideSegment(17, false, enc)).toBe('restart')
    expect(decideSegment(5, false, enc)).toBe('restart')
    expect(decideSegment(13, false, { ...enc, running: false })).toBe('restart')
    expect(decideSegment(0, false, null)).toBe('restart')
  })
  it('restarts for a segment this run already produced but which was pruned from disk', () => {
    expect(decideSegment(11, false, enc)).toBe('restart')
    expect(decideSegment(12, false, enc)).toBe('restart')
  })
})

describe('prunable', () => {
  it('keeps a window of KEEP_BEHIND segments behind and KEEP_AHEAD ahead of the viewer', () => {
    expect(KEEP_BEHIND).toBe(50)
    expect(KEEP_AHEAD).toBeGreaterThan(PAUSE_AHEAD)
    expect(prunable(49, 100)).toBe(true)
    expect(prunable(50, 100)).toBe(false)
    expect(prunable(100 + KEEP_AHEAD, 100)).toBe(false)
    expect(prunable(101 + KEEP_AHEAD, 100)).toBe(true)
  })
})

describe('throttle', () => {
  it('pauses when more than 20 segments ahead of the viewer', () => {
    expect(throttle(10, 31, false)).toBe('pause')
    expect(throttle(10, 30, false)).toBeNull()
  })
  it('resumes when within 10 segments', () => {
    expect(throttle(21, 31, true)).toBe('resume')
    expect(throttle(20, 31, true)).toBeNull()
  })
})
