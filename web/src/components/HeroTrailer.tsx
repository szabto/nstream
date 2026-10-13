import { useEffect, useRef, useState } from 'react'
import { api } from '../api.ts'
import { trailerEmbedUrl } from './TrailerModal.tsx'

/** Focus/hover must stay on a movie this long before its trailer starts. */
const DWELL_MS = 2000
const keys = new Map<string, Promise<string | null>>()
const trailerKey = (id: number, kind: 'movie' | 'show') => {
  let k = keys.get(`${kind}-${id}`)
  if (!k) {
    k = api.trailer(id, kind).then((r) => r.key, () => null)
    keys.set(`${kind}-${id}`, k)
  }
  return k
}

const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta'])

/**
 * Whether a key press drops the playing trailer. On the TV the YouTube iframe runs on the page's
 * own thread: while one is loaded (even paused and hidden) every remote move stutters, so the
 * first key removes it before the move's scroll starts — one short hitch instead of a janky row
 * change. The next trailer starts only after the dwell again.
 */
export function dropsTrailer(key: string): boolean {
  return !MODIFIERS.has(key)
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
  const [kick, setKick] = useState(0)

  useEffect(() => {
    const el = ref.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(([e]) => setVisible(e.isIntersecting), { threshold: 0.35 })
    io.observe(el)
    return () => io.disconnect()
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!dropsTrailer(e.key)) return
      setKey(null)
      setShown(false)
      setKick((n) => n + 1) // restart the dwell: a key that didn't move focus brings it back later
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  useEffect(() => {
    setKey(null)
    setShown(false)
    if (!visible) return
    let cancelled = false
    const t = setTimeout(() => {
      void trailerKey(movieId, kind).then((k) => { if (!cancelled) setKey(k) })
    }, DWELL_MS)
    return () => {
      cancelled = true
      clearTimeout(t)
    }
  }, [movieId, kind, visible, kick])

  // The embed page reports when the video really plays (src/api/embed.ts): only then fade it in.
  useEffect(() => {
    if (!key) return
    const onMessage = (e: MessageEvent) => {
      const d = e.data as { type?: string; key?: string; state?: string } | null
      if (e.source !== frame.current?.contentWindow || d?.type !== 'nstream-trailer' || d.key !== key) return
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
