import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { tmdbImage } from '../format.ts'

interface AmbientMovie {
  backdropPath: string | null
}

interface LayerState {
  layers: [string | null, string | null]
  front: 0 | 1
}

/**
 * Fixed, full-bleed backdrop layer rendered behind a page's content (Home's hero/rows, or
 * Movie's hero section) — see styles.css `.ambient*` rules for the gradient scrim that keeps
 * rows/body text readable over it, and the slow Ken Burns zoom.
 *
 * Two stacked layers crossfade between backdrops: the previous image is kept visible until the
 * next one has actually finished loading (`Image().decode()`, with a plain `onload` fallback for
 * browsers without it), so a slow network never shows a blank/empty frame mid-swap. On first
 * mount (e.g. the Movie page, which never changes `movie`) this plays as a plain fade-in from
 * nothing — exactly the "fade in on load" behaviour that page wants.
 *
 * Rendered via a portal straight onto `document.body`, never as a plain child of a page's
 * `<main>` — `<main>` plays a page-enter CSS animation on mount, and *any* non-`none` transform
 * on an ancestor (even a finished/filled one) turns it into the containing block for this layer's
 * `position: fixed`, breaking the "fixed to the viewport" behaviour entirely. A portal makes that
 * independent of whatever `<main>`'s own animation does.
 */
export function Ambient({ movie }: { movie: AmbientMovie | null }) {
  const src = tmdbImage(movie?.backdropPath ?? null, 'w1280')
  const [state, setState] = useState<LayerState>({ layers: [null, null], front: 0 })
  const lastSrc = useRef<string | null | undefined>(undefined)

  useEffect(() => {
    if (src === lastSrc.current) return
    lastSrc.current = src
    if (!src) return // nothing to show yet; leave whatever is currently visible alone

    let cancelled = false
    const img = new Image()
    img.src = src
    const swap = () => {
      if (cancelled) return
      setState((s) => {
        const back = s.front === 0 ? 1 : 0
        const layers: [string | null, string | null] = [...s.layers]
        layers[back] = src
        return { layers, front: back }
      })
    }
    if (typeof img.decode === 'function') {
      img.decode().then(swap).catch(swap)
    } else {
      img.onload = swap
      img.onerror = swap
    }
    return () => {
      cancelled = true
    }
  }, [src])

  return createPortal(
    <div className="ambient" aria-hidden="true">
      <div className={`ambient__layer ${state.front === 0 ? 'is-front' : ''}`} style={state.layers[0] ? { backgroundImage: `url(${state.layers[0]})` } : undefined} />
      <div className={`ambient__layer ${state.front === 1 ? 'is-front' : ''}`} style={state.layers[1] ? { backgroundImage: `url(${state.layers[1]})` } : undefined} />
      <div className="ambient__scrim" />
    </div>,
    document.body,
  )
}
