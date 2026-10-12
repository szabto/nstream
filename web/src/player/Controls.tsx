import { useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import type { AudioTrack, ReleaseGroup, SubtitleTrack } from '../api.ts'
import { formatClock } from '../format.ts'
import { releaseChips } from '../releaseLabel.ts'
import { audioLabel, subtitleLabel } from './labels.ts'

export type Panel = null | 'tracks' | 'quality'

interface Props {
  videoRef: RefObject<HTMLVideoElement | null>
  duration: number
  title: string
  visible: boolean
  releases: ReleaseGroup[]
  torrentId: string
  audio: AudioTrack[]
  audioIndex: number | null
  subtitles: SubtitleTrack[]
  subtitleId: string | null
  panel: Panel
  onPanelChange: (panel: Panel) => void
  onBack: () => void
  onFullscreen: () => void
  onQuality: (torrentId: string) => void
  onAudio: (index: number) => void
  onSubtitle: (id: string | null) => void
}

export function Controls(p: Props) {
  const [time, setTime] = useState(0)
  const [buffered, setBuffered] = useState(0)
  const [paused, setPaused] = useState(true)
  const [muted, setMuted] = useState(false)
  const [volume, setVolume] = useState(1)
  const { panel, onPanelChange: setPanel } = p
  const panelRef = useRef<HTMLDivElement>(null)
  // Whichever toggle button opened the current panel, so closing it (Back, or picking an item)
  // can return focus there instead of leaving it dangling on a now-unmounted panel item.
  const openerRef = useRef<HTMLElement | null>(null)

  // TV remote: give the panel's first item focus as soon as it opens, so the D-pad can
  // navigate it immediately instead of leaving focus on the toggle button that opened it. On
  // close (or switching to a different panel), hand focus back to that toggle button — falling
  // back to looking it up by `data-panel-toggle` if it was opened some other way (e.g. the red/
  // green remote shortcuts in Player.tsx, which toggle `panel` directly with no button click).
  useEffect(() => {
    if (!panel) return
    panelRef.current?.querySelector<HTMLElement>('button, [data-focusable]')?.focus()
    const openedPanel = panel
    return () => {
      const opener = openerRef.current?.isConnected
        ? openerRef.current
        : document.querySelector<HTMLElement>(`[data-panel-toggle="${openedPanel}"]`)
      opener?.focus()
    }
  }, [panel])

  useEffect(() => {
    const v = p.videoRef.current
    if (!v) return
    const sync = () => {
      setTime(v.currentTime)
      setPaused(v.paused)
      setMuted(v.muted)
      setVolume(v.volume)
      for (let i = 0; i < v.buffered.length; i++) {
        if (v.buffered.start(i) <= v.currentTime + 0.5 && v.buffered.end(i) >= v.currentTime) setBuffered(v.buffered.end(i))
      }
    }
    const events = ['timeupdate', 'play', 'pause', 'volumechange', 'progress', 'seeking'] as const
    events.forEach((e) => v.addEventListener(e, sync))
    return () => events.forEach((e) => v.removeEventListener(e, sync))
  }, [p.videoRef])

  const v = () => p.videoRef.current!
  const seek = (t: number) => { v().currentTime = Math.max(0, Math.min(p.duration - 1, t)) }
  const pct = (x: number) => `${p.duration ? (x / p.duration) * 100 : 0}%`

  return (
    <div className={`controls ${p.visible || paused || panel ? 'is-visible' : ''}`} onClick={(e) => e.stopPropagation()}>
      <div className="controls__top">
        <button className="icon-btn" onClick={p.onBack} aria-label="Back">←</button>
        <span className="controls__title">{p.title}</span>
      </div>

      <div className="controls__bottom">
        <div className="scrub">
          <div className="scrub__buffer" style={{ width: pct(buffered) }} />
          <div className="scrub__played" style={{ width: pct(time) }} />
          <input type="range" min={0} max={p.duration} step={1} value={time} data-seek aria-label="Seek" onChange={(e) => seek(Number(e.target.value))} />
        </div>
        <div className="controls__row">
          <button className="icon-btn" data-play-pause onClick={() => (paused ? v().play() : v().pause())} aria-label={paused ? 'Play' : 'Pause'}>{paused ? '▶' : '❚❚'}</button>
          <button className="icon-btn" onClick={() => seek(time - 10)} aria-label="Back 10 seconds">↺10</button>
          <button className="icon-btn" onClick={() => seek(time + 10)} aria-label="Forward 10 seconds">10↻</button>
          <button className="icon-btn" onClick={() => { v().muted = !muted }} aria-label="Mute">{muted || volume === 0 ? '🔇' : '🔊'}</button>
          <input className="volume" type="range" min={0} max={1} step={0.05} value={muted ? 0 : volume} aria-label="Volume"
            onChange={(e) => { v().volume = Number(e.target.value); v().muted = false }} />
          <span className="controls__time">{formatClock(time)} / {formatClock(p.duration)}</span>
          <span className="controls__spacer" />
          <button className="icon-btn" data-panel-toggle="quality"
            onClick={(e) => { openerRef.current = e.currentTarget; setPanel(panel === 'quality' ? null : 'quality') }}>Quality</button>
          <button className="icon-btn" data-panel-toggle="tracks"
            onClick={(e) => { openerRef.current = e.currentTarget; setPanel(panel === 'tracks' ? null : 'tracks') }}>Audio &amp; Subtitles</button>
          <button className="icon-btn" onClick={p.onFullscreen} aria-label="Fullscreen">⛶</button>
        </div>
      </div>

      {panel === 'tracks' && (
        <div className="panel panel--tracks" ref={panelRef}>
          <div>
            <h3>Audio</h3>
            {p.audio.map((t) => (
              <button key={t.index} className={`panel__item ${t.index === p.audioIndex ? 'is-active' : ''}`} onClick={() => { setPanel(null); p.onAudio(t.index) }}>{audioLabel(t)}</button>
            ))}
          </div>
          <div>
            <h3>Subtitles</h3>
            <button className={`panel__item ${p.subtitleId === null ? 'is-active' : ''}`} onClick={() => { setPanel(null); p.onSubtitle(null) }}>Off</button>
            {p.subtitles.map((t) => (
              <button key={t.id} className={`panel__item ${t.id === p.subtitleId ? 'is-active' : ''}`} onClick={() => { setPanel(null); p.onSubtitle(t.id) }}>{subtitleLabel(t)}</button>
            ))}
          </div>
        </div>
      )}

      {panel === 'quality' && (
        <div className="panel panel--quality" ref={panelRef}>
          {p.releases.map((g) => (
            <div key={g.resolution}>
              <h3>{g.resolution}</h3>
              {g.releases.filter((r) => r.seeders > 0).map((r) => (
                <button key={r.torrentId} className={`panel__item ${r.torrentId === p.torrentId ? 'is-active' : ''}`} onClick={() => { setPanel(null); p.onQuality(r.torrentId) }}>
                  <strong>{r.lang.toUpperCase()}</strong> {releaseChips(r).slice(0, 4).join(' · ')} <span className="muted">▲{r.seeders}</span>
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
