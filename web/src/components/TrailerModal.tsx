import { useEffect, useRef } from 'react'
import { apiUrl } from '../apiBase.ts'
import { keyAction } from '../nav/tvKeys.ts'

/**
 * The trailer player, via the server's /embed page (src/api/embed.ts): YouTube rejects embeds
 * without a Referer, which is what the TV app's file:// origin sends. `preview` = muted, no
 * controls, looping (the home page's background trailer).
 */
export function trailerEmbedUrl(key: string, mode: 'full' | 'preview' = 'full'): string {
  return apiUrl(`/embed/youtube/${encodeURIComponent(key)}?mode=${mode}`)
}

interface Props {
  youtubeKey: string
  title: string
  onClose: () => void
}

/**
 * In-app trailer (the TV app must not hand off to a browser / YouTube). Back (remote) / Escape
 * closes it first. Focus stays on the Close button — a cross-origin iframe holding focus would
 * swallow the remote's Back key — and the arrow keys are kept from spatial-navigating to the page
 * behind it. The caller restores focus to its Trailer button on close.
 */
export function TrailerModal({ youtubeKey, title, onClose }: Props) {
  const closeRef = useRef<HTMLButtonElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    closeRef.current?.focus()
    // Capture phase: runs before the app's global Back handler and useSpatialNav.
    const onKey = (e: KeyboardEvent) => {
      if (keyAction(e) === 'back') {
        e.preventDefault()
        e.stopPropagation()
        onCloseRef.current()
      } else if (e.key.startsWith('Arrow') || e.key === 'Tab') {
        e.preventDefault()
        e.stopPropagation()
        closeRef.current?.focus()
      }
    }
    // If focus ever lands inside the iframe (mouse click), pull it back so Back keeps working.
    const onBlur = () => setTimeout(() => { if (document.activeElement?.tagName === 'IFRAME') closeRef.current?.focus() }, 0)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [])

  return (
    <div className="trailer" role="dialog" aria-modal="true" aria-label={`${title} trailer`} onClick={onClose}>
      <div className="trailer__frame" onClick={(e) => e.stopPropagation()}>
        <iframe
          src={trailerEmbedUrl(youtubeKey)}
          title={`${title} trailer`}
          tabIndex={-1}
          allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
          allowFullScreen
          referrerPolicy="strict-origin-when-cross-origin"
        />
      </div>
      <button ref={closeRef} className="btn trailer__close" onClick={onClose}>✕ Close</button>
    </div>
  )
}
