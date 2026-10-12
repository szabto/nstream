import { it, expect } from 'vitest'
import { buildPlanPlaylist, buildVodPlaylist, segmentCount } from '../../src/transcode/playlist.ts'

it('segmentCount rounds up', () => {
  expect(segmentCount(12)).toBe(2)
  expect(segmentCount(12.5)).toBe(3)
  expect(segmentCount(0.2)).toBe(1)
})

it('builds a complete VOD playlist with a short final segment', () => {
  expect(buildVodPlaylist(14.5, (n) => `seg/${n}.ts`)).toBe(
    ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:7', '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD',
      '#EXTINF:6.000,', 'seg/0.ts', '#EXTINF:6.000,', 'seg/1.ts', '#EXTINF:2.500,', 'seg/2.ts', '#EXT-X-ENDLIST', ''].join('\n'),
  )
})

it('builds a remux playlist from planned segment starts', () => {
  expect(buildPlanPlaylist([0, 6.2, 13], 20.5, (n) => `seg/${n}.ts`)).toBe(
    ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:8', '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD',
      '#EXTINF:6.200,', 'seg/0.ts', '#EXTINF:6.800,', 'seg/1.ts', '#EXTINF:7.500,', 'seg/2.ts', '#EXT-X-ENDLIST', ''].join('\n'),
  )
})
