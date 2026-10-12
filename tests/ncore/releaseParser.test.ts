import { describe, it, expect } from 'vitest'
import { parseReleaseName, toRelease } from '../../src/ncore/releaseParser.ts'
import type { NcoreResult } from '../../src/ncore/types.ts'

const Y = 2026

describe('parseReleaseName', () => {
  const cases: [string, Record<string, unknown>][] = [
    ['The.Matrix.1999.1080p.UHD.BluRay.DDP.7.1.DoVi-HDR.x265.HuN-GOODWILL',
      { resolution: '1080p', source: 'BluRay', videoCodec: 'HEVC', hdr: ['DV', 'HDR'], audio: ['DD+', '7.1'], group: 'GOODWILL', year: 1999, discImage: false }],
    ['The.Matrix.1999.UHD.BD50.2160p.HDR10.DV.DTSHD.5.1.x265.HUN-Hellwalker',
      { resolution: '2160p', hdr: ['DV', 'HDR'], audio: ['DTS-HD', '5.1'], discImage: true }],
    ['The.Matrix.1999.REPACK.UHD.BluRay.2160p.REMUX.Dolby.Vision.SL.TrueHD.7.1.Atmos.HEVC.HUN-TRiNiTY',
      { resolution: '2160p', source: 'REMUX', videoCodec: 'HEVC', hdr: ['DV'], audio: ['TrueHD', 'Atmos', '7.1'], flags: ['REPACK'] }],
    ['The.Matrix.1999.Open.Matte.1080p.WEB-DL.DTS.x264.HuN-TRiNiTY',
      { resolution: '1080p', source: 'WEB-DL', videoCodec: 'H.264', audio: ['DTS'], flags: ['Open Matte'] }],
    ['The.Matrix.1999.REMASTERED.BDRip.x264.HuN-prldm',
      { resolution: 'SD', source: 'BDRip', flags: ['REMASTERED'], group: 'prldm' }],
    ['Mátrix 2160p UHD Bluray', { resolution: '2160p', source: 'BluRay', group: null, year: null, discImage: false }],
    ['Dűne 1080p', { resolution: '1080p', source: null, videoCodec: null }],
    ['Mátrix BD50', { discImage: true }],
    ['Dune.Part.Two.2024.German.DL.1080p.BluRay.x264-DETAiLS', { foreignLanguage: 'German', year: 2024, group: 'DETAiLS' }],
    ['Dune.Part.One.2021.3D.1080p.BluRay.x264-PussyFoot', { flags: ['3D'] }],
    ['Dune.Part.One.2021.EXTRAS.1080p.Bluray.REMUX.DD2.0.AVC.HuNSUB-MiNER',
      { flags: ['EXTRAS'], source: 'REMUX', audio: ['DD', '2.0'], videoCodec: 'H.264' }],
    ['Matrix.1999.PAL.ENGDTS.DVD9-ATES26', { discImage: true }],
    ['Blade.Runner.2049.2017.1080p.BluRay.x264-SPARKS', { year: 2017 }],
    ['The.Dune.People.2025.1080P.WEB.H264-GRASHOPR', { resolution: '1080p', source: 'WEB', videoCodec: 'H.264' }],
  ]

  for (const [name, expected] of cases) {
    it(name, () => {
      expect(parseReleaseName(name, Y)).toMatchObject(expected)
    })
  }
})

describe('toRelease', () => {
  const raw: NcoreResult = {
    torrent_id: '3951786', category: 'hd_hun', release_name: 'The.Matrix.1999.1080p.UHD.BluRay.DDP.7.1.DoVi-HDR.x265.HuN-GOODWILL',
    details_url: 'https://ncore.pro/torrents.php?action=details&id=3951786',
    download_url: 'https://ncore.pro/torrents.php?action=download&id=3951786&key=00000000000000000000000000000000',
    freeleech: true, imdb_id: 'tt0133093', imdb_rating: '8.7', size: '24443440997', type: 'movie', leechers: '1', seeders: '161',
  }

  it('converts numbers and language, and never carries the download url', () => {
    const r = toRelease(raw)
    expect(r).toMatchObject({ torrentId: '3951786', lang: 'hu', sizeBytes: 24443440997, seeders: 161, leechers: 1, imdbId: 'tt0133093', freeleech: true })
    expect(JSON.stringify(r)).not.toContain('key=')
  })

  it('maps imdb_id false to null and english category to en', () => {
    expect(toRelease({ ...raw, imdb_id: false, category: 'hd' })).toMatchObject({ imdbId: null, lang: 'en' })
  })

  it('treats dvd categories as disc images', () => {
    expect(toRelease({ ...raw, category: 'dvd_hun' }).parsed.discImage).toBe(true)
  })
})
