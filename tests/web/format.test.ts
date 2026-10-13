import { it, expect } from 'vitest'
import { formatVotes, formatBytes, formatClock, formatRelative, formatRuntime, formatSpeed, tmdbImage } from '../../web/src/format.ts'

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

it('formats a timestamp relative to now', () => {
  const now = Date.UTC(2026, 0, 2, 12, 0, 0)
  expect(formatRelative(now, now)).toBe('just now')
  expect(formatRelative(now - 30_000, now)).toBe('just now')
  expect(formatRelative(now - 5 * 60_000, now)).toBe('5m ago')
  expect(formatRelative(now - 3 * 3600_000, now)).toBe('3h ago')
  expect(formatRelative(now - 2 * 24 * 3600_000, now)).toBe('2d ago')
})

it('formats IMDb vote counts compactly and in full', () => {
  expect(formatVotes(2134567)).toBe('2.1M')
  expect(formatVotes(512341)).toBe('512K')
  expect(formatVotes(15400)).toBe('15K')
  expect(formatVotes(980)).toBe('980')
  expect(formatVotes(512341, 'full')).toBe('512,341')
})

