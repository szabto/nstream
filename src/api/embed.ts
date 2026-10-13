import type { FastifyInstance } from 'fastify'

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/

const escapeAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

/**
 * A tiny page that embeds a YouTube video. The TV app runs from file:// and sends no Referer,
 * which YouTube rejects ("Video player configuration error", 153); loading this page from the
 * server's own http origin gives the player a real referrer and origin. The browser build uses it
 * too, so both behave the same.
 */
export function registerEmbedRoutes(app: FastifyInstance): void {
  app.get<{ Params: { key: string }; Querystring: { mode?: string } }>('/embed/youtube/:key', async (req, reply) => {
    const { key } = req.params
    if (!YOUTUBE_ID.test(key)) return reply.code(404).send({ error: 'not_found' })
    const params = new URLSearchParams({ autoplay: '1', rel: '0', playsinline: '1', origin: `http://${req.headers.host ?? 'localhost'}` })
    if (req.query.mode === 'preview') {
      // Background trailer: silent, no chrome, looping.
      for (const [k, v] of Object.entries({ mute: '1', controls: '0', loop: '1', playlist: key, modestbranding: '1', iv_load_policy: '3', disablekb: '1', fs: '0' })) params.set(k, v)
    }
    const src = `https://www.youtube-nocookie.com/embed/${key}?${params}`
    return reply
      .type('text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .send(`<!doctype html>
<html><head><meta charset="utf-8"><meta name="referrer" content="strict-origin-when-cross-origin">
<style>html,body{margin:0;height:100%;background:#000;overflow:hidden}iframe{border:0;width:100%;height:100%;display:block}</style></head>
<body><iframe src="${escapeAttr(src)}" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen referrerpolicy="strict-origin-when-cross-origin" title="Trailer"></iframe></body></html>`)
  })
}
