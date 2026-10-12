import { describe, it, expect } from 'vitest'
import { availabilityOf, groupByResolution, pickDefault, visibleReleases } from '../../src/ncore/ranking.ts'
import { parseReleaseName } from '../../src/ncore/releaseParser.ts'
import type { Release } from '../../src/ncore/types.ts'

function rel(id: string, name: string, lang: 'hu' | 'en', seeders: number): Release {
  return { torrentId: id, name, category: lang === 'hu' ? 'hd_hun' : 'hd', lang, sizeBytes: 1, seeders, leechers: 0, freeleech: false, imdbId: 'tt1', parsed: parseReleaseName(name, 2026) }
}

const rs: Release[] = [
  rel('1', 'Movie.2020.2160p.BluRay.x265.HUN-A', 'hu', 50),
  rel('2', 'Movie.2020.1080p.BluRay.x264.HUN-B', 'hu', 10),
  rel('3', 'Movie.2020.1080p.BluRay.x264-C', 'en', 300),
  rel('4', 'Movie.2020.1080p.BluRay.x264.HUN-D', 'hu', 40),
  rel('5', 'Movie.2020.UHD.BD50.2160p.HUN-E', 'hu', 99),
  rel('6', 'Movie.2020.EXTRAS.1080p.BluRay.x264.HUN-F', 'hu', 500),
  rel('7', 'Movie.2020.German.DL.1080p.BluRay.x264-G', 'en', 800),
  rel('8', 'Movie.2020.720p.BluRay.x264.HUN-H', 'hu', 0),
]

describe('visibleReleases', () => {
  it('always drops disc images, drops EXTRAS/3D unless showAll', () => {
    expect(visibleReleases(rs, false).map((r) => r.torrentId)).toEqual(['1', '2', '3', '4', '7', '8'])
    expect(visibleReleases(rs, true).map((r) => r.torrentId)).toEqual(['1', '2', '3', '4', '6', '7', '8'])
  })
})

describe('groupByResolution', () => {
  it('groups in resolution order, preferred language first then seeders', () => {
    const groups = groupByResolution(rs, { lang: 'hu', maxResolution: '1080p', showAll: false })
    expect(groups.map((g) => g.resolution)).toEqual(['2160p', '1080p', '720p'])
    expect(groups[1].releases.map((r) => r.torrentId)).toEqual(['4', '2', '7', '3'])
  })

  it('english preference puts foreign dubs after real english', () => {
    const groups = groupByResolution(rs, { lang: 'en', maxResolution: '1080p', showAll: false })
    expect(groups[1].releases.map((r) => r.torrentId)).toEqual(['3', '7', '4', '2'])
  })
})

describe('pickDefault', () => {
  it('prefers language, then highest resolution within max, then seeders', () => {
    expect(pickDefault(rs, { lang: 'hu', maxResolution: '1080p', showAll: false })?.torrentId).toBe('4')
    expect(pickDefault(rs, { lang: 'hu', maxResolution: '2160p', showAll: false })?.torrentId).toBe('1')
    expect(pickDefault(rs, { lang: 'en', maxResolution: '1080p', showAll: false })?.torrentId).toBe('3')
  })

  it('never picks unseeded, extras or disc images', () => {
    expect(pickDefault([rs[4], rs[5], rs[7]], { lang: 'hu', maxResolution: '1080p', showAll: true })).toBeNull()
  })

  it('falls back above max resolution if nothing seeded within it', () => {
    expect(pickDefault([rs[0]], { lang: 'hu', maxResolution: '720p', showAll: false })?.torrentId).toBe('1')
  })
})

describe('availabilityOf', () => {
  it('available when any non-disc release has seeders', () => {
    expect(availabilityOf(rs)).toEqual({ available: true, bestSeeders: 800 })
    expect(availabilityOf([rs[4], rs[7]])).toEqual({ available: false, bestSeeders: 0 })
    expect(availabilityOf([])).toEqual({ available: false, bestSeeders: 0 })
  })
})
