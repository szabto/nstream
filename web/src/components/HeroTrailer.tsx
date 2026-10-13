import { useEffect, useRef, useState } from 'react'
import { api } from '../api.ts'
import { trailerEmbedUrl } from './TrailerModal.tsx'

/** Focus/hover must stay on a movie this long before its trailer starts. */
const DWELL_MS = 2000
/** The embed page needs a moment before the video actually plays; fade in after it. */
const FADE_IN_MS = 1200
const keys = new Map<number, Promise<string | null>>()
const trailerKey = (id: number) => {
  let k = keys.get(id)
  if (!k) {
    k = api.trailer(id).then((r) => r.key, () => null)
    keys.set(id, k)
  }
  return k
}

/**
 * The home hero's background trailer (Netflix TV style): after a short dwell on a movie, its
 * YouTube trailer plays muted behind the hero text; moving on stops it. Never focusable, never
 * clickable — the remote can't get stuck in it — and it only plays while the hero is on screen.
 */
export function HeroTrailer({ movieId }: { movieId: number }) {
  const ref = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(true)
  const [key, setKey] = useState<string | null>(null)
  const [shown, setShown] = useState(false)

  useEffect(() => {
    const el = ref.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(([e]) => setVisible(e.isIntersecting), { threshold: 0.35 })
    io.observe(el)
    return () => io.disconnect()
  }, [])

  useEffect(() => {
    setKey(null)
    setShown(false)
    if (!visible) return
    let cancelled = false
    const t = setTimeout(() => {
      void trailerKey(movieId).then((k) => { if (!cancelled) setKey(k) })
    }, DWELL_MS)
    return () => {
      cancelled = true
      clearTimeout(t)
    }
  }, [movieId, visible])

  return (
    <div ref={ref} className={`hero__trailer${shown ? ' is-on' : ''}`} aria-hidden="true">
      {key && visible && (
        <iframe
          key={key}
          src={trailerEmbedUrl(key, 'preview')}
          title="Trailer"
          tabIndex={-1}
          allow="autoplay; encrypted-media"
          referrerPolicy="strict-origin-when-cross-origin"
          onLoad={() => setTimeout(() => setShown(true), FADE_IN_MS)}
        />
      )}
    </div>
  )
}
