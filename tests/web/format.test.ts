import { it, expect } from 'vitest'
import { formatBytes, formatClock, formatRuntime, formatSpeed, tmdbImage } from '../../web/src/format.ts'

it('formats clock time', () => {
  expect(formatClock(0)).toBe('0:00')
  expect(formatClock(65.4)).toBe('1:05')
  expect(formatClock(3723)).toBe('1:02:03')
  expect(formatClock(Number.NaN)).toBe('0:00')
})

it('formats runtime, bytes, speed', () => {
  expect(formatRuntime(136)).toBe('2h 16m')
  expect(formatRuntime(45)).toBe('45m')
  expect(formatRuntime(null)).toBe('')
  expect(formatBytes(24443440997)).toBe('22.8 GB')
  expect(formatBytes(734003200)).toBe('700 MB')
  expect(formatSpeed(2.5 * 1024 * 1024)).toBe('2.5 MB/s')
  expect(formatSpeed(0)).toBe('0 KB/s')
})

it('builds TMDB image URLs', () => {
  expect(tmdbImage('/p.jpg', 'w342')).toBe('https://image.tmdb.org/t/p/w342/p.jpg')
  expect(tmdbImage(null, 'w342')).toBeNull()
})
