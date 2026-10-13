import { it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createIdleRunner } from '../../web/src/idle.ts'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

it('runs the scheduled work only after the remote has been idle long enough', () => {
  const r = createIdleRunner(1500)
  const work = vi.fn()
  r.schedule(work)
  vi.advanceTimersByTime(1000)
  r.activity() // a key press: wait again
  vi.advanceTimersByTime(1000)
  expect(work).not.toHaveBeenCalled()
  vi.advanceTimersByTime(600)
  expect(work).toHaveBeenCalledTimes(1)
  r.activity() // nothing scheduled: no-op
  vi.advanceTimersByTime(5000)
  expect(work).toHaveBeenCalledTimes(1)
})

it('a newer schedule replaces the pending work; cancel drops it', () => {
  const r = createIdleRunner(100)
  const a = vi.fn()
  const b = vi.fn()
  r.schedule(a)
  r.schedule(b)
  vi.advanceTimersByTime(150)
  expect(a).not.toHaveBeenCalled()
  expect(b).toHaveBeenCalledTimes(1)
  r.schedule(a)
  r.cancel()
  vi.advanceTimersByTime(150)
  expect(a).not.toHaveBeenCalled()
})
