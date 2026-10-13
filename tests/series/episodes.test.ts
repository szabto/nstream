import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import { classifyRelease, episodeFiles, episodeOf } from '../../src/series/episodes.ts'

const got = JSON.parse(fs.readFileSync(new URL('../fixtures/got-pack-files.json', import.meta.url), 'utf8')) as { files: { path: string; length: number }[] }
const MB = 1024 * 1024

describe('episodeOf', () => {
  it.each([
    ['Game.of.Thrones.S06E10.720p.mkv', 6, 10],
    ['gameofthrones.s04.e01.720p.mkv', 4, 1],
    ['Show/S1E2.mkv', 1, 2],
    ['1x01.Kozeleg.a.tel.720p.BluRay.x264.ENG.DTS.HUN.DD5.1-FOX.mkv', 1, 1],
    ['The.Bear.s02_e07.mkv', 2, 7],
    ['Pack.S01-S08/Tronok.harca.S02/2x05.Harrenhal.mkv', 2, 5],
  ])('%s → S%iE%i', (p, s, e) => {
    expect(episodeOf(p)).toEqual({ season: s, number: e })
  })

  it('prefers the file name over folder names', () => {
    expect(episodeOf('Show.S01E01-E10/show.s01e07.mkv')).toEqual({ season: 1, number: 7 })
  })

  it('a resolution is not an episode', () => {
    expect(episodeOf('Show - 105 [1920x1080].mkv')).toBeNull()
    expect(episodeOf('Show.1280x720.mkv')).toBeNull()
    expect(episodeOf('Show.3x07.720p.mkv')).toEqual({ season: 3, number: 7 })
  })

  it('no episode: null', () => {
    expect(episodeOf('Show.S01/extras/making.of.mkv')).toBeNull()
    expect(episodeOf('Movie.2019.1080p.x264.mkv')).toBeNull()
  })
})

describe('classifyRelease', () => {
  it.each([
    ['Game.of.Thrones.S02E05.1080p.WEB-DL.x264-X', 'episode', [2]],
    ['Game.of.Thrones.S03.2160p.UHD.BluRay.x265-X', 'season', [3]],
    ['Game.of.Thrones.S01-S08.720p.BluRay.x264.HUN.ENG-MIXGROUP', 'multi', [1, 2, 3, 4, 5, 6, 7, 8]],
    ['Seinfeld.S01-03.DVDRip', 'multi', [1, 2, 3]],
    ['Game.of.Thrones.COMPLETE.SERIES.1080p.BluRay', 'multi', null],
    ['A.mackó.S01.HUN.WEB-DL.1080p', 'season', [1]],
    ['Tronok.harca.1080p.HUN', 'multi', null],
  ])('%s', (name, kind, seasons) => {
    expect(classifyRelease(name)).toEqual({ kind, seasons })
  })
})

describe('episodeFiles', () => {
  it('maps every episode of a real S01-S08 pack and skips samples and extras', () => {
    const eps = episodeFiles(got.files)
    expect(eps).toHaveLength(73)
    const count = (s: number) => eps.filter((e) => e.season === s).length
    expect([1, 2, 3, 4, 5, 6, 7, 8].map(count)).toEqual([10, 10, 10, 10, 10, 10, 7, 6])
    expect(eps.find((e) => e.season === 3 && e.number === 1)).toMatchObject({ fileIndex: 1, size: 2504130226 })
    expect(eps.find((e) => e.season === 1 && e.number === 1)).toMatchObject({ fileIndex: 61 })
    expect(eps.find((e) => e.season === 2 && e.number === 5)).toMatchObject({ fileIndex: 77 })
    expect(eps.some((e) => /sample/i.test(e.path))).toBe(false)
    expect(eps[0]).toMatchObject({ season: 1, number: 1 })
  })

  it('keeps the largest file when two map to one episode; ignores small files and non-video', () => {
    const eps = episodeFiles([
      { path: 'S/Show.S01E01.mkv', length: 900 * MB },
      { path: 'S/Show.S01E01.proper.mkv', length: 1200 * MB },
      { path: 'S/Show.S01E02.mkv', length: 10 * MB },
      { path: 'S/Show.S01E03.srt', length: 900 * MB },
    ])
    expect(eps).toEqual([{ fileIndex: 1, season: 1, number: 1, size: 1200 * MB, path: 'S/Show.S01E01.proper.mkv' }])
  })
})
