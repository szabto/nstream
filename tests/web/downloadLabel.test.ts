import { it, expect } from 'vitest'
import { downloadBadge, downloadStateText, formatEta } from '../../web/src/downloadLabel.ts'

it('card badge: percentage while downloading, "Downloaded" when complete', () => {
  expect(downloadBadge(null)).toBeNull()
  expect(downloadBadge({ torrentId: '1', state: 'active', progress: 0.454 })).toBe('⬇ 45%')
  expect(downloadBadge({ torrentId: '1', state: 'queued', progress: 0 })).toBe('⬇ 0%')
  expect(downloadBadge({ torrentId: '1', state: 'paused', progress: 0.2 })).toBe('⬇ 20% · paused')
  expect(downloadBadge({ torrentId: '1', state: 'error', progress: 0.2 })).toBe('⬇ failed')
  expect(downloadBadge({ torrentId: '1', state: 'complete', progress: 1 })).toBe('Downloaded')
})

it('state text and ETA', () => {
  expect(downloadStateText({ state: 'queued', progress: 0 })).toBe('Queued')
  expect(downloadStateText({ state: 'active', progress: 0.5 })).toBe('Downloading · 50%')
  expect(downloadStateText({ state: 'active', progress: 0, waiting: true })).toBe('Waiting — reopens on disk when playback ends')
  expect(downloadStateText({ state: 'paused', progress: 0.5 })).toBe('Paused · 50%')
  expect(downloadStateText({ state: 'complete', progress: 1 })).toBe('Downloaded · seeding')
  expect(downloadStateText({ state: 'error', progress: 0.1 })).toBe('Failed')
  expect(formatEta(null)).toBe('—')
  expect(formatEta(42)).toBe('1m')
  expect(formatEta(3 * 3600 + 25 * 60)).toBe('3h 25m')
})
