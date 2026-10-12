import { describe, it, expect } from 'vitest'
import { BITRATE_PRESETS, capacityMinutes, releaseMbps } from '../../web/src/capacity.ts'

describe('capacityMinutes', () => {
  it('is memMb*8 / (mbps*60)', () => {
    expect(capacityMinutes(2048, 80)).toBeCloseTo(3.413, 3)
    expect(capacityMinutes(2048, 12)).toBeCloseTo(22.756, 3)
    expect(capacityMinutes(600, 5)).toBe(16)
  })

  it('is 0 for a non-positive bitrate or memory', () => {
    expect(capacityMinutes(2048, 0)).toBe(0)
    expect(capacityMinutes(0, 12)).toBe(0)
    expect(capacityMinutes(-1, 12)).toBe(0)
  })

  it('lists the spec presets', () => {
    expect(BITRATE_PRESETS.map((p) => p.mbps)).toEqual([80, 25, 12, 5])
  })

  it('releaseMbps = size*8 / duration in Mbit/s (decimal mega), null when unknown', () => {
    expect(releaseMbps(9_000_000_000, 6000)).toBe(12)
    expect(releaseMbps(9_000_000_000, 0)).toBeNull()
    expect(releaseMbps(0, 6000)).toBeNull()
  })
})
