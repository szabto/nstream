import { describe, it, expect } from 'vitest'
import { pickEpisodeVersion, rankCandidates } from '../../src/series/versions.ts'
import type { EpisodeVersion } from '../../src/series/versions.ts'
import { toRelease } from '../../src/ncore/releaseParser.ts'
import { res } from '../helpers/series.ts'

const prefs = { lang: 'hu' as const, maxResolution: '1080p' as const, showAll: false }
const v = (id: string, name: string, seeders: number, kind: EpisodeVersion['kind'], category = 'hdser'): EpisodeVersion =>
  ({ release: toRelease(res(id, name, seeders, category)), kind, fileIndex: 0, sizeBytes: 1 })

describe('pickEpisodeVersion', () => {
  it('language, then resolution within the max, then seeders', () => {
    const vs = [
      v('a', 'Show.S01E01.2160p', 90, 'episode', 'hdser_hun'),
      v('b', 'Show.S01.1080p', 5, 'season', 'hdser_hun'),
      v('c', 'Show.S01.1080p', 80, 'season'),
      v('d', 'Show.S01.720p', 50, 'season', 'hdser_hun'),
    ]
    expect(pickEpisodeVersion(vs, prefs)?.release.torrentId).toBe('b')
  })

  it('a pack wins a tie over a single episode', () => {
    expect(pickEpisodeVersion([v('e', 'Show.S01E01.1080p', 10, 'episode'), v('p', 'Show.S01.1080p', 10, 'season')], prefs)?.release.torrentId).toBe('p')
  })

  it('the release the show was last watched from comes first when seeded and containing the episode', () => {
    const vs = [v('best', 'Show.S01.1080p', 99, 'season', 'hdser_hun'), v('last', 'Show.S01-S03.720p', 3, 'multi')]
    expect(pickEpisodeVersion(vs, prefs, 'last')?.release.torrentId).toBe('last')
    expect(pickEpisodeVersion([vs[0], v('last', 'Show.S01-S03.720p', 0, 'multi')], prefs, 'last')?.release.torrentId).toBe('best')
  })

  it('no seeded version: null', () => {
    expect(pickEpisodeVersion([v('x', 'Show.S01.1080p', 0, 'season')], prefs)).toBeNull()
  })
})

describe('rankCandidates', () => {
  it('reads releases within the max resolution before over-max ones (they hold the default version)', () => {
    const s = (id: string, name: string, seeders: number) => ({ release: toRelease(res(id, name, seeders, 'hdser_hun')), kind: 'season' as const, seasons: [1] })
    const ranked = rankCandidates([s('uhd1', 'Show.S01.2160p', 90), s('uhd2', 'Show.S01.2160p', 80), s('hd', 'Show.S01.1080p', 5), s('dead', 'Show.S01.1080p', 0), s('sd', 'Show.S01.720p', 50)], prefs)
    expect(ranked.map((r) => r.release.torrentId)).toEqual(['hd', 'sd', 'uhd1', 'uhd2', 'dead'])
  })
})
