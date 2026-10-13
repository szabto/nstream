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
    // Host is already checked by the host guard; keep it to plain host characters before inlining.
    const host = /^[A-Za-z0-9.:[\]-]+$/.test(req.headers.host ?? '') ? req.headers.host! : 'localhost'
    const origin = `http://${host}`
    if (req.query.mode === 'preview') return reply.type('text/html; charset=utf-8').header('cache-control', 'no-store').send(previewPage(key, origin))
    const params = new URLSearchParams({ autoplay: '1', rel: '0', playsinline: '1', origin })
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

/**
 * Background trailer: the IFrame API player with no controls and no playlist (a looping playlist
 * brings prev/next buttons), muted. It restarts itself at the end, and tells the parent page
 * when it actually plays so the hero only fades it in then (never a black or error frame).
 */
function previewPage(key: string, origin: string): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="referrer" content="strict-origin-when-cross-origin">
<style>html,body{margin:0;height:100%;background:#000;overflow:hidden}#p,iframe{position:absolute;inset:0;width:100%;height:100%;border:0}
#shield{position:absolute;inset:0}</style></head>
<body><div id="p"></div><div id="shield"></div>
<script>
  function tell(state) { try { parent.postMessage({ type: 'nstream-trailer', key: '${key}', state: state }, '*') } catch (e) {} }
  var player = null
  // The parent pauses a trailer it is about to drop (it is removed later, once the remote is idle).
  window.addEventListener('message', function (e) {
    if (e.source === parent && e.data && e.data.type === 'nstream-trailer-pause' && player && player.pauseVideo) player.pauseVideo()
  })
  function onYouTubeIframeAPIReady() {
    player = new YT.Player('p', {
      host: 'https://www.youtube-nocookie.com',
      videoId: '${key}',
      playerVars: { autoplay: 1, mute: 1, controls: 0, rel: 0, playsinline: 1, modestbranding: 1, iv_load_policy: 3, disablekb: 1, fs: 0, origin: '${origin}' },
      events: {
        onReady: function (e) { e.target.mute(); e.target.playVideo() },
        onStateChange: function (e) {
          if (e.data === YT.PlayerState.PLAYING) tell('playing')
          if (e.data === YT.PlayerState.ENDED) { e.target.seekTo(0, true); e.target.playVideo() }
        },
        onError: function () { tell('error') }
      }
    })
  }
</script>
<script src="https://www.youtube.com/iframe_api"></script>
</body></html>`
}
