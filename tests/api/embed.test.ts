import { describe, it, expect } from 'vitest'
import Fastify from 'fastify'
import { registerEmbedRoutes } from '../../src/api/embed.ts'

// The TV app runs from file:// and sends no Referer, which YouTube now rejects (error 153,
// "Video player configuration error"). It loads this page from the server's own http origin instead.
function setup() {
  const app = Fastify()
  registerEmbedRoutes(app)
  return app
}

describe('YouTube embed page', () => {
  it('full mode: autoplaying player with controls, sends a referrer, names its origin', async () => {
    const res = await setup().inject({ url: '/embed/youtube/dQw4w9WgXcQ?mode=full', headers: { host: '10.1.1.110:8080' } })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toContain('text/html')
    const src = /<iframe[^>]+src="([^"]+)"/.exec(res.body)![1].replaceAll('&amp;', '&')
    const u = new URL(src)
    expect(u.origin + u.pathname).toBe('https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ')
    expect(Object.fromEntries(u.searchParams)).toMatchObject({ autoplay: '1', rel: '0', origin: 'http://10.1.1.110:8080' })
    expect(u.searchParams.get('mute')).toBeNull()
    expect(res.body).toContain('referrerpolicy="strict-origin-when-cross-origin"')
  })

  it('preview mode: muted, no controls, looping', async () => {
    const res = await setup().inject({ url: '/embed/youtube/dQw4w9WgXcQ?mode=preview', headers: { host: 'nas:8080' } })
    const u = new URL(/<iframe[^>]+src="([^"]+)"/.exec(res.body)![1].replaceAll('&amp;', '&'))
    expect(Object.fromEntries(u.searchParams)).toMatchObject({ autoplay: '1', mute: '1', controls: '0', loop: '1', playlist: 'dQw4w9WgXcQ' })
  })

  it('rejects anything that is not a YouTube video id', async () => {
    const app = setup()
    expect((await app.inject('/embed/youtube/%22%3E%3Cscript%3E')).statusCode).toBe(404)
    expect((await app.inject('/embed/youtube/abc')).statusCode).toBe(404)
  })
})
