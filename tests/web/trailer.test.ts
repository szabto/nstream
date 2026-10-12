import { it, expect } from 'vitest'
import { trailerEmbedUrl } from '../../web/src/components/TrailerModal.tsx'

it('embeds trailers from youtube-nocookie with autoplay and no related videos', () => {
  expect(trailerEmbedUrl('dQw4w9WgXcQ')).toBe('https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&rel=0')
  expect(trailerEmbedUrl('a/b?c')).toBe('https://www.youtube-nocookie.com/embed/a%2Fb%3Fc?autoplay=1&rel=0')
})
