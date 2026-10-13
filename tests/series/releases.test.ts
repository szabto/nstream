import { describe, it, expect, vi } from 'vitest'
import { openDb } from '../../src/db/index.ts'
import { SeriesReleaseService } from '../../src/series/releases.ts'
import type { NcoreResult } from '../../src/ncore/types.ts'
import { NCORE_SERIES_CATEGORIES } from '../../src/ncore/types.ts'

export const got = { id: 1399, imdbId: 'tt0944947', title: 'Trónok harca', originalTitle: 'Game of Thrones' }

export function res(id: string, name: string, seeders = 10, category = 'hdser', imdb: string | false = 'tt0944947'): NcoreResult {
  return {
    torrent_id: id, category, release_name: name, details_url: `https://ncore.pro/torrents.php?action=details&id=${id}`,
    download_url: `https://ncore.pro/torrents.php?action=download&id=${id}&key=secret`, freeleech: false,
    imdb_id: imdb, imdb_rating: '9.2', size: '1000', type: 'hdser', leechers: '1', seeders: String(seeders),
  }
}

describe('SeriesReleaseService', () => {
  it('refresh searches the series categories by IMDb id and stores classified releases', async () => {
    const db = openDb(':memory:')
    const search = vi.fn(async () => [res('1', 'Game.of.Thrones.S01-S08.720p.BluRay.x264.HUN.ENG-MIXGROUP', 50, 'hdser_hun'), res('2', 'Game.of.Thrones.S02E05.1080p.WEB-DL.x264-X')])
    const svc = new SeriesReleaseService({ db, ncore: { search, downloadTorrent: vi.fn() }, now: () => 7 })
    const out = await svc.refresh(got)
    expect(search).toHaveBeenCalledWith('tt0944947', 'imdb', NCORE_SERIES_CATEGORIES)
    expect(out.map((r) => [r.release.torrentId, r.kind, r.seasons])).toEqual([['1', 'multi', [1, 2, 3, 4, 5, 6, 7, 8]], ['2', 'episode', [2]]])
    expect(out[0].release.lang).toBe('hu')
    expect(svc.cached(1399)).toHaveLength(2)
    expect(svc.downloadUrl('2')).toContain('action=download&id=2')
    expect(svc.find('1')).toMatchObject({ showId: 1399, release: { torrentId: '1' } })
    expect(svc.find('nope')).toBeNull()
  })

  it('falls back to a name search, keeping only releases of this show', async () => {
    const db = openDb(':memory:')
    const search = vi.fn(async (_q: string, by: string) => (by === 'imdb' ? [] : [
      res('3', 'Game.of.Thrones.S03.1080p', 5, 'hdser', false),
      res('4', 'Game.of.Thrones.Conquest.and.Rebellion.2017.1080p', 5, 'hdser', 'tt7937220'),
      res('5', 'House.of.the.Dragon.S01.1080p', 5, 'hdser', false),
    ]))
    const svc = new SeriesReleaseService({ db, ncore: { search, downloadTorrent: vi.fn() } })
    const out = await svc.refresh(got)
    expect(search).toHaveBeenNthCalledWith(2, 'Game of Thrones', 'name', NCORE_SERIES_CATEGORIES)
    expect(out.map((r) => r.release.torrentId)).toEqual(['3'])
  })

  it('a refresh replaces the show\'s release list; refreshIfStale only searches when stale', async () => {
    const db = openDb(':memory:')
    let now = 1000
    let results = [res('1', 'Game.of.Thrones.S01.720p'), res('2', 'Game.of.Thrones.S02.720p')]
    const search = vi.fn(async () => results)
    const svc = new SeriesReleaseService({ db, ncore: { search, downloadTorrent: vi.fn() }, now: () => now })
    await svc.refreshIfStale(got, 60_000)
    results = [res('2', 'Game.of.Thrones.S02.720p', 99)]
    now += 30_000
    await svc.refreshIfStale(got, 60_000)
    expect(search).toHaveBeenCalledTimes(1)
    now += 60_000
    await svc.refreshIfStale(got, 60_000)
    expect(svc.cached(1399).map((r) => [r.release.torrentId, r.release.seeders])).toEqual([['2', 99]])
  })
})
