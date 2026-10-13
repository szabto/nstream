import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import { openDb } from '../../src/db/index.ts'
import { SeriesReleaseService } from '../../src/series/releases.ts'
import { got, res } from '../helpers/series.ts'
import { NcoreAuthError } from '../../src/errors.ts'

const pack = JSON.parse(fs.readFileSync(new URL('../fixtures/got-pack-files.json', import.meta.url), 'utf8')) as { files: { path: string; length: number }[] }
const prefs = { lang: 'hu' as const, maxResolution: '1080p' as const, showAll: false }
const GB = 1024 ** 3

function setup(results = [
  res('1', 'Game.of.Thrones.S01-S08.720p.BluRay.x264.HUN.ENG-MIXGROUP', 50, 'hdser_hun'),
  res('2', 'Game.of.Thrones.S02E05.1080p.WEB-DL.x264-X', 9),
  res('3', 'Game.of.Thrones.S03.1080p.BluRay.x264-Y', 0),
]) {
  const db = openDb(':memory:')
  const files: Record<string, { path: string; length: number }[]> = {
    '1': pack.files,
    '2': [{ path: 'Game.of.Thrones.S02E05.1080p.WEB-DL.x264-X.mkv', length: 2 * GB }, { path: 'Game.of.Thrones.S02E05.nfo', length: 100 }],
    '3': [{ path: 'S03/Game.of.Thrones.S03E01.mkv', length: 3 * GB }],
  }
  const downloadTorrent = vi.fn(async (url: string) => Buffer.from(/id=(\d+)/.exec(url)![1]))
  const parseFiles = vi.fn(async (buf: Buffer) => files[buf.toString()])
  const svc = new SeriesReleaseService({ db, ncore: { search: vi.fn(async () => results), downloadTorrent }, parseFiles, now: () => 5 })
  return { db, svc, downloadTorrent, parseFiles }
}

describe('pack file lists', () => {
  it('prepareSeason reads the file lists of the season\'s candidates and maps episodes to files', async () => {
    const { svc, downloadTorrent } = setup()
    await svc.refresh(got)
    await svc.prepareSeason(1399, 2, prefs)
    expect(downloadTorrent).toHaveBeenCalledTimes(2) // pack + the S02E05 release; the S03 pack does not cover season 2
    expect(svc.fileFor('1', 2, 5)).toBe(77)
    expect(svc.fileFor('2', 2, 5)).toBe(0)
    expect(svc.fileFor('1', 9, 1)).toBeNull()
    const vs = svc.versions(1399, 2, 5)
    expect(vs.map((x) => [x.release.torrentId, x.fileIndex, x.kind])).toEqual([['1', 77, 'multi'], ['2', 0, 'episode']])
    expect(vs[0].sizeBytes).toBe(2501034037)
    expect(svc.seasonVersions(1399, 2).get(1)?.map((x) => x.release.torrentId)).toEqual(['1'])
  })

  it('a refresh keeps file lists; no second .torrent download', async () => {
    const { svc, downloadTorrent } = setup()
    await svc.refresh(got)
    await svc.prepareSeason(1399, 2, prefs)
    await svc.refresh(got)
    await svc.prepareSeason(1399, 2, prefs)
    expect(downloadTorrent).toHaveBeenCalledTimes(2)
    expect(svc.versions(1399, 2, 5)).toHaveLength(2)
  })

  it('a release with no season in its name is a candidate for every season', async () => {
    const { svc } = setup([res('1', 'Tronok.harca.COMPLETE.720p.HUN', 50, 'hdser_hun')])
    await svc.refresh(got)
    expect(svc.candidates(1399, 7).map((r) => r.release.torrentId)).toEqual(['1'])
    await svc.prepareSeason(1399, 7, prefs)
    expect(svc.versions(1399, 7, 7)).toHaveLength(1)
  })

  it('a failed .torrent download is retried next time and does not throw', async () => {
    const { svc, downloadTorrent } = setup()
    await svc.refresh(got)
    downloadTorrent.mockRejectedValueOnce(new Error('nCore request failed: HTTP 502'))
    await expect(svc.prepareSeason(1399, 2, prefs)).resolves.toBeUndefined()
    const after1 = downloadTorrent.mock.calls.length
    await svc.prepareSeason(1399, 2, prefs)
    expect(downloadTorrent.mock.calls.length).toBe(after1 + 1) // only the failed one again
    expect(svc.versions(1399, 2, 5)).toHaveLength(2)
  })

  it('versions: unseeded releases are listed but the episode is not available', async () => {
    const { svc } = setup()
    await svc.refresh(got)
    await svc.readFiles('3')
    const vs = svc.versions(1399, 3, 1).filter((x) => x.release.torrentId === '3')
    expect(vs).toHaveLength(1)
    expect(vs[0].release.seeders).toBe(0)
  })

  it('prepareSeason reads at most `limit` unread candidates, best first', async () => {
    const many = Array.from({ length: 8 }, (_, i) => res(String(10 + i), `Game.of.Thrones.S02.720p.R${i}`, 10 + i))
    const { svc, downloadTorrent } = setup(many)
    await svc.refresh(got)
    await svc.prepareSeason(1399, 2, prefs, 6)
    expect(downloadTorrent).toHaveBeenCalledTimes(6)
    expect(downloadTorrent.mock.calls.map((c) => /id=(\d+)/.exec(c[0] as string)![1])).toEqual(['17', '16', '15', '14', '13', '12'])
  })
})

describe('nCore load', () => {
  it('overlapping requests download each .torrent once, one download at a time', async () => {
    const { svc, downloadTorrent } = setup()
    await svc.refresh(got)
    let active = 0
    let maxActive = 0
    const inner = downloadTorrent.getMockImplementation()!
    downloadTorrent.mockImplementation(async (url: string) => {
      active++
      maxActive = Math.max(maxActive, active)
      await new Promise((r) => setTimeout(r, 5))
      active--
      return inner(url)
    })
    await Promise.all([svc.prepareSeason(1399, 2, prefs), svc.prepareSeason(1399, 2, prefs), svc.readFiles('1'), svc.readFiles('2')])
    expect(downloadTorrent).toHaveBeenCalledTimes(2)
    expect(maxActive).toBe(1)
    expect(svc.versions(1399, 2, 5)).toHaveLength(2)
  })

  it('overlapping refreshes of one show search nCore once', async () => {
    const { svc } = setup()
    const search = vi.fn(async () => [res('1', 'Game.of.Thrones.S01.720p')])
    ;(svc as unknown as { ncore: { search: typeof search } }).ncore.search = search
    await Promise.all([svc.refreshIfStale(got), svc.refreshIfStale(got), svc.refreshIfStale(got)])
    expect(search).toHaveBeenCalledTimes(1)
  })
})

describe('nCore auth', () => {
  it('an nCore auth error while reading a file list is not swallowed', async () => {
    const { svc, downloadTorrent } = setup()
    await svc.refresh(got)
    downloadTorrent.mockRejectedValueOnce(new NcoreAuthError())
    await expect(svc.prepareSeason(1399, 2, prefs)).rejects.toBeInstanceOf(NcoreAuthError)
  })
})
