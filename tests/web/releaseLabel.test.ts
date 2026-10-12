import { it, expect } from 'vitest'
import { releaseChips, seederTone } from '../../web/src/releaseLabel.ts'
import { toRelease } from '../../src/ncore/releaseParser.ts'

it('builds display chips in a stable order', () => {
  const r = toRelease({
    torrent_id: '1', category: 'hd', release_name: 'Dune.Part.Two.2024.REPACK.German.DL.2160p.UHD.BluRay.REMUX.DV.HDR.TrueHD.7.1.Atmos.HEVC-X',
    details_url: '', download_url: '', freeleech: false, imdb_id: 'tt1', imdb_rating: null, size: '1', type: 'movie', leechers: '0', seeders: '1',
  })
  expect(releaseChips(r)).toEqual(['REMUX', 'HEVC', 'DV', 'HDR', 'TrueHD', 'Atmos', '7.1', 'REPACK', 'German'])
})

it('maps seeders to tones', () => {
  expect([0, 1, 4, 5, 49, 50].map(seederTone)).toEqual(['none', 'low', 'low', 'ok', 'ok', 'high'])
})
