import { it, expect } from 'vitest'
import { audioLabel, langName, subtitleLabel } from '../../web/src/player/labels.ts'

it('labels tracks readably', () => {
  expect(langName('hun')).toBe('Magyar')
  expect(langName('eng')).toBe('English')
  expect(langName('ger')).toBe('GER')
  expect(langName(null)).toBe('Unknown')
  expect(audioLabel({ index: 0, lang: 'hun', codec: 'eac3', profile: null, channels: 6, title: 'Magyar DD+ 5.1', isDefault: true })).toBe('Magyar — Magyar DD+ 5.1')
  expect(audioLabel({ index: 1, lang: 'eng', codec: 'truehd', profile: null, channels: 8, title: null, isDefault: false })).toBe('English (TRUEHD 7.1)')
  expect(subtitleLabel({ id: 'emb-1', index: 1, lang: 'eng', codec: 'hdmv_pgs_subtitle', title: null, forced: true, kind: 'image', external: false })).toBe('English (forced) · image')
  expect(subtitleLabel({ id: 'ext-4', index: 4, lang: 'hun', codec: 'subrip', title: 'movie.hun.srt', forced: false, kind: 'text', external: true })).toBe('Magyar — movie.hun.srt')
})
