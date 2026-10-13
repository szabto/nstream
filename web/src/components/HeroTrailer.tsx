import { useEffect, useRef, useState } from 'react'
import { api } from '../api.ts'
import { trailerEmbedUrl } from './TrailerModal.tsx'
import { createIdleRunner } from '../idle.ts'

/** Focus/hover must stay on a movie this long before its trailer starts. */
const DWELL_MS = 2000
/** A dropped trailer is unloaded only after the remote has been idle this long (see below). */
const UNLOAD_IDLE_MS = 1500
const keys = new Map<string, Promise<string | null>>()
const trailerKey = (id: number, kind: 'movie' | 'show') => {
  let k = keys.get(`${kind}-${id}`)
  if (!k) {
    k = api.trailer(id, kind).then((r) => r.key, () => null)
    keys.set(`${kind}-${id}`, k)
  }
  return k
}

/**
 * The home hero's background trailer (Netflix TV style): after a short dwell on a movie, its
 * YouTube trailer plays muted behind the hero text; moving on stops it. Never focusable, never
 * clickable — the remote can't get stuck in it — and it only plays while the hero is on screen.
 */
export function HeroTrailer({ movieId, kind = 'movie' }: { movieId: number; kind?: 'movie' | 'show' }) {
  const ref = useRef<HTMLDivElement>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const [visible, setVisible] = useState(true)
  const [key, setKey] = useState<string | null>(null)
  const [shown, setShown] = useState(false)
  // On the TV the YouTube iframe runs on the page's own thread and unloading it takes ~100 ms:
  // moving off a card pauses and hides its trailer at once, and removes it once the remote is idle
  // (not in the middle of the next row's scroll).
  const unload = useRef(createIdleRunner(UNLOAD_IDLE_MS))
  // Which movie the loaded trailer belongs to: a dropped one must not fade back in.
  const keyFor = useRef<string | null>(null)
  const current = `${kind}-${movieId}`
  const currentRef = useRef(current)
  currentRef.current = current
  useEffect(() => {
    const runner = unload.current
    const onKey = () => runner.activity()
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      runner.cancel()
    }
  }, [])

  useEffect(() => {
    const el = ref.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(([e]) => setVisible(e.isIntersecting), { threshold: 0.35 })
    io.observe(el)
    return () => io.disconnect()
  }, [])

  useEffect(() => {
    setShown(false)
    frame.current?.contentWindow?.postMessage({ type: 'nstream-trailer-pause' }, '*')
    unload.current.schedule(() => setKey(null))
    if (!visible) return
    let cancelled = false
    const t = setTimeout(() => {
      void trailerKey(movieId, kind).then((k) => {
        if (cancelled) return
        unload.current.cancel()
        keyFor.current = `${kind}-${movieId}`
        setKey(k)
      })
    }, DWELL_MS)
    return () => {
      cancelled = true
      clearTimeout(t)
    }
  }, [movieId, kind, visible])

  // The embed page reports when the video really plays (src/api/embed.ts): only then fade it in.
  useEffect(() => {
    if (!key) return
    const onMessage = (e: MessageEvent) => {
      const d = e.data as { type?: string; key?: string; state?: string } | null
      if (e.source !== frame.current?.contentWindow || d?.type !== 'nstream-trailer' || d.key !== key) return
      if (keyFor.current !== currentRef.current) return
      setShown(d.state === 'playing')
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [key])

  return (
    <div ref={ref} className={`hero__trailer${shown ? ' is-on' : ''}`} aria-hidden="true">
      {key && visible && (
        <iframe
          key={key}
          ref={frame}
          src={trailerEmbedUrl(key, 'preview')}
          title="Trailer"
          tabIndex={-1}
          allow="autoplay; encrypted-media"
          referrerPolicy="strict-origin-when-cross-origin"
        />
      )}
    </div>
  )
}
