import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { AudioTrack, ReleaseGroup, SessionInfo, SubtitleTrack } from '../api.ts'
import { formatClock } from '../format.ts'
import { releaseChips } from '../releaseLabel.ts'
import { audioLabel, modeLabel, subtitleLabel } from './labels.ts'
import type { MediaControl } from './media.ts'
import { SubtitleSearch } from './SubtitleSearch.tsx'

export type Panel = null | 'tracks' | 'quality' | 'subsearch'

interface Props {
  media: MediaControl | null
  duration: number
  mode: SessionInfo['mode']
  modeReason: string
  audioMode: SessionInfo['audioMode']
  /** The user forced a transcode for this release (sticky until they undo it or switch release). */
  forced: boolean
  onForceTranscode: (on: boolean) => void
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
  /** Episodes: ⏭ next episode (absent: no button). */
  onNextEpisode?: () => void
  onFullscreen: () => void
  onQuality: (torrentId: string) => void
  onAudio: (index: number) => void
  onSubtitle: (id: string | null) => void
  sessionId: string
  /** Downloaded subtitles changed the track list; `selectId` (if given) is shown right away. */
  onSubtitlesChanged: (subtitles: SubtitleTrack[], selectId?: string | null) => void
  /**
   * Samsung TV app: no on-screen Back (the remote has one), no volume (the remote's volume keys
   * drive the TV) and no fullscreen (the app is always full screen) — whatever the engine.
   */
  tv: boolean
  /** Stats panel, shown and hidden together with the controls (not while a panel is open). */
  stats?: ReactNode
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

  const { media } = p
  useEffect(() => {
    if (!media) return
    const sync = () => {
      setTime(media.time())
      setPaused(media.paused())
      setMuted(media.muted())
      setVolume(media.volume())
      setBuffered(media.buffered())
    }
    sync()
    return media.subscribe(sync)
  }, [media])

  const seek = (t: number) => { media?.seek(Math.max(0, Math.min(p.duration - 1, t))) }
  const pct = (x: number) => `${p.duration ? (x / p.duration) * 100 : 0}%`

  return (
    <div className={`controls ${p.visible || paused || panel ? 'is-visible' : ''}`} onClick={(e) => e.stopPropagation()}>
      <div className="controls__top">
        {!p.tv && <button className="icon-btn" onClick={p.onBack} aria-label="Back">←</button>}
        <span className="controls__title">{p.title}</span>
        <span className={`mode-badge mode-badge--${p.mode}`} title={p.modeReason}>{modeLabel(p.mode, p.audioMode)}</span>
      </div>

      {!panel && p.stats}

      <div className="controls__bottom">
        <div className="scrub">
          <div className="scrub__buffer" style={{ width: pct(buffered) }} />
          <div className="scrub__played" style={{ width: pct(time) }} />
          <input type="range" min={0} max={p.duration} step={1} value={time} data-seek aria-label="Seek" onChange={(e) => seek(Number(e.target.value))} />
        </div>
        <div className="controls__row">
          <button className="icon-btn" data-play-pause onClick={() => (paused ? media?.play() : media?.pause())} aria-label={paused ? 'Play' : 'Pause'}>{paused ? '▶' : '❚❚'}</button>
          <button className="icon-btn" onClick={() => seek(time - 10)} aria-label="Back 10 seconds">↺10</button>
          <button className="icon-btn" onClick={() => seek(time + 10)} aria-label="Forward 10 seconds">10↻</button>
          {p.onNextEpisode && <button className="icon-btn" onClick={p.onNextEpisode} aria-label="Next episode">⏭</button>}
          {!p.tv && media?.canVolume !== false && (
            <>
              <button className="icon-btn" onClick={() => media?.setMuted(!muted)} aria-label="Mute">{muted || volume === 0 ? '🔇' : '🔊'}</button>
              <input className="volume" type="range" min={0} max={1} step={0.05} value={muted ? 0 : volume} aria-label="Volume"
                onChange={(e) => { media?.setVolume(Number(e.target.value)); media?.setMuted(false) }} />
            </>
          )}
          <span className="controls__time">{formatClock(time)} / {formatClock(p.duration)}</span>
          <span className="controls__spacer" />
          <button className="icon-btn" data-panel-toggle="quality"
            onClick={(e) => { openerRef.current = e.currentTarget; setPanel(panel === 'quality' ? null : 'quality') }}>Quality</button>
          <button className="icon-btn" data-panel-toggle="tracks"
            onClick={(e) => { openerRef.current = e.currentTarget; setPanel(panel === 'tracks' ? null : 'tracks') }}>Audio &amp; Subtitles</button>
          {!p.tv && <button className="icon-btn" onClick={p.onFullscreen} aria-label="Fullscreen">⛶</button>}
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
            <button className="panel__item panel__item--action" onClick={() => setPanel('subsearch')}>＋ Download Hungarian subtitles…</button>
          </div>
        </div>
      )}

      {panel === 'subsearch' && (
        <div className="panel panel--subsearch" ref={panelRef}>
          <SubtitleSearch
            sessionId={p.sessionId}
            onDownloaded={(list, track) => p.onSubtitlesChanged(list, track.id)}
            onClose={() => setPanel(null)}
          />
        </div>
      )}

      {panel === 'quality' && (
        <div className="panel panel--quality" ref={panelRef}>
          <div>
            <h3>Playback</h3>
            <p className="panel__note">{modeLabel(p.mode, p.audioMode)} · {p.modeReason}</p>
            {p.forced ? (
              <button className="panel__item" onClick={() => { setPanel(null); p.onForceTranscode(false) }}>Back to original quality</button>
            ) : p.mode !== 'transcode' && (
              <button className="panel__item" onClick={() => { setPanel(null); p.onForceTranscode(true) }}>Force transcode</button>
            )}
          </div>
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
