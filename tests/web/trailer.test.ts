import { it, expect } from 'vitest'
import { trailerEmbedUrl } from '../../web/src/components/TrailerModal.tsx'

// Trailers load through the server's /embed page: YouTube rejects the TV app's file:// origin
// (no Referer → error 153). In the browser getApiBase() is '' (same origin).
it('embeds trailers through the server page, full player by default, muted preview on request', () => {
  expect(trailerEmbedUrl('dQw4w9WgXcQ')).toBe('/embed/youtube/dQw4w9WgXcQ?mode=full')
  expect(trailerEmbedUrl('dQw4w9WgXcQ', 'preview')).toBe('/embed/youtube/dQw4w9WgXcQ?mode=preview')
  expect(trailerEmbedUrl('a/b?c')).toBe('/embed/youtube/a%2Fb%3Fc?mode=full')
})
