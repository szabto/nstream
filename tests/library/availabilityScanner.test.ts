import { expect, it, vi } from 'vitest'
import { openDb } from '../../src/db/index.ts'
import { AvailabilityScanner } from '../../src/library/availabilityScanner.ts'
import { saveAvailability } from '../../src/library/availability.ts'

const details = (id: number) => Promise.resolve({ imdbId: `tt${id}`, title: 'T', originalTitle: 'T', year: 2020 } as never)

it('returns known results, queues unknown/stale ones and checks movies and shows', async () => {
  const db = openDb(':memory:')
  saveAvailability(db, 1, 'tt1', { available: true, bestSeeders: 9 }, Date.now())
  const refresh = vi.fn(async (m: { tmdbId: number }) => {
    saveAvailability(db, m.tmdbId, null, { available: false, bestSeeders: 0 }, Date.now())
    return { releases: [], fetchedAt: 0 }
  })
  const refreshIfStale = vi.fn(async (s: { id: number }) => {
    db.prepare('INSERT INTO series_fetch (show_id, fetched_at) VALUES (?, ?)').run(s.id, Date.now())
    db.prepare('INSERT INTO series_releases (torrent_id, show_id, json, download_url, kind, fetched_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('x', s.id, JSON.stringify({ seeders: 12 }), 'u', 'pack', Date.now())
  })
  const scanner = new AvailabilityScanner({ db, tmdb: { details, showDetails: details }, releases: { refresh }, series: { refreshIfStale }, gapMs: 0 })

  const first = scanner.lookup([{ kind: 'movie', id: 1 }, { kind: 'movie', id: 2 }, { kind: 'show', id: 1 }])
  expect(first.known['movie:1']).toMatchObject({ available: true })
  expect(first.known['movie:2']).toBeUndefined()
  await vi.waitFor(() => expect(scanner.known([{ kind: 'movie', id: 2 }, { kind: 'show', id: 1 }])).toMatchObject({
    'movie:2': { available: false },
    'show:1': { available: true, bestSeeders: 12 },
  }))
  expect(refresh).toHaveBeenCalledTimes(1) // the fresh movie 1 is not re-checked
})
