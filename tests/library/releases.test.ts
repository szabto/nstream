import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import { openDb } from '../../src/db/index.ts'
import { ReleaseService } from '../../src/library/releases.ts'
import { getAvailability } from '../../src/library/availability.ts'
import type { NcoreResult } from '../../src/ncore/types.ts'

const fixture = JSON.parse(fs.readFileSync(new URL('../fixtures/ncore-search-matrix.json', import.meta.url), 'utf8')).results as NcoreResult[]
const matrix = { tmdbId: 603, imdbId: 'tt0133093', title: 'Mátrix', originalTitle: 'The Matrix', year: 1999 }

describe('ReleaseService', () => {
  it('refresh searches by imdb, stores releases and availability', async () => {
    const db = openDb(':memory:')
    const search = vi.fn(async () => fixture)
    const svc = new ReleaseService(db, { search }, () => 42)
    const snap = await svc.refresh(matrix)
    expect(search).toHaveBeenCalledWith('tt0133093', 'imdb')
    expect(snap.fetchedAt).toBe(42)
    expect(snap.releases.map((r) => r.torrentId).sort()).toEqual(['1111111', '3337485', '3951786'])
    expect(svc.cached(603).releases).toHaveLength(3)
    expect(getAvailability(db, [603]).get(603)).toEqual({ available: true, bestSeeders: 482, checkedAt: 42 })
    expect(svc.downloadUrl('3951786')).toContain('action=download&id=3951786')
    expect(svc.find('3337485')).toMatchObject({ tmdbId: 603, release: { torrentId: '3337485' } })
  })

  it('falls back to name search filtered by year and imdb id', async () => {
    const db = openDb(':memory:')
    const other: NcoreResult = { ...fixture[0], torrent_id: '9', release_name: 'The.Matrix.Resurrections.2021.1080p.WEB-DL.x264-X', imdb_id: 'tt10838180' }
    const noImdbWrongYear: NcoreResult = { ...fixture[0], torrent_id: '10', release_name: 'The.Matrix.Fan.Edit.2010.1080p-X', imdb_id: false }
    const search = vi.fn(async (_q: string, by: string) => (by === 'imdb' ? [] : [fixture[2], other, noImdbWrongYear]))
    const svc = new ReleaseService(db, { search }, () => 1)
    const snap = await svc.refresh(matrix)
    expect(search).toHaveBeenNthCalledWith(2, 'The Matrix', 'name')
    expect(snap.releases.map((r) => r.torrentId)).toEqual(['1111111'])
  })

  it('records unavailable when nothing found and replaces stale rows', async () => {
    const db = openDb(':memory:')
    let results: NcoreResult[] = fixture
    const svc = new ReleaseService(db, { search: async () => results }, () => 5)
    await svc.refresh(matrix)
    results = []
    const snap = await svc.refresh({ ...matrix, imdbId: null })
    expect(snap.releases).toEqual([])
    expect(svc.cached(603).releases).toEqual([])
    expect(getAvailability(db, [603]).get(603)?.available).toBe(false)
  })

  it('cached() reports null fetchedAt for never-checked movies', () => {
    const svc = new ReleaseService(openDb(':memory:'), { search: async () => [] })
    expect(svc.cached(1)).toEqual({ releases: [], fetchedAt: null })
  })
})
