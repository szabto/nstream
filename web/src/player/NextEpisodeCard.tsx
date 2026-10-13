import { useEffect, useRef, useState } from 'react'
import type { NextEpisode } from '../api.ts'
import type { MediaControl } from './media.ts'
import { COUNTDOWN_SEC, countdownTick, endCardVisible } from './endCard.ts'
import { episodeCode } from './target.ts'

interface Props {
  media: MediaControl | null
  duration: number
  /** undefined: still resolving; null: there is no next episode. */
  next: NextEpisode | null | undefined
  dismissed: boolean
  onVisibleChange: (visible: boolean) => void
  onPlayNext: () => void
  onBackToShow: () => void
}

/** Episode end card (spec §7): next episode with a countdown, or "Back to the show". */
export function NextEpisodeCard(p: Props) {
  const [visible, setVisible] = useState(false)
  const [left, setLeft] = useState(COUNTDOWN_SEC)
  const btn = useRef<HTMLButtonElement>(null)
  const fired = useRef(false)

  // Visibility follows the playhead; reaching the end plays the next episode at once.
  useEffect(() => {
    const m = p.media
    if (!m) return
    const check = () => setVisible(endCardVisible(m.time(), p.duration, p.dismissed))
    check()
    return m.subscribe((ev) => {
      if (ev === 'ended' && p.next && !p.dismissed && !fired.current) { fired.current = true; p.onPlayNext() }
      else check()
    })
  }, [p.media, p.duration, p.dismissed, p.next, p.onPlayNext])

  useEffect(() => { p.onVisibleChange(visible) }, [visible, p.onVisibleChange])

  // On appearing: focus the button (TV remote) and restart the countdown.
  useEffect(() => {
    if (!visible) return
    setLeft(COUNTDOWN_SEC)
    btn.current?.focus({ preventScroll: true })
  }, [visible])

  useEffect(() => {
    if (!visible || !p.next) return
    const id = setInterval(() => setLeft((l) => countdownTick(l, p.media?.paused() ?? true, 0.25)), 250)
    return () => clearInterval(id)
  }, [visible, p.next, p.media])

  useEffect(() => {
    if (visible && p.next && left === 0 && !fired.current) { fired.current = true; p.onPlayNext() }
  }, [visible, p.next, left, p.onPlayNext])

  if (!visible || p.next === undefined) return null
  return (
    <div className="end-card" role="dialog" aria-label={p.next ? 'Next episode' : 'Episode finished'}>
      {p.next ? (
        <>
          <span className="end-card__label">Next episode</span>
          <strong className="end-card__title">{episodeCode(p.next.season, p.next.number)}{p.next.name ? ` – ${p.next.name}` : ''}</strong>
          <button ref={btn} className="btn btn--primary" onClick={() => { if (!fired.current) { fired.current = true; p.onPlayNext() } }}>
            ▶ Play now ({Math.ceil(left)})
          </button>
        </>
      ) : (
        <button ref={btn} className="btn btn--primary" onClick={p.onBackToShow}>Back to the show</button>
      )}
    </div>
  )
}
