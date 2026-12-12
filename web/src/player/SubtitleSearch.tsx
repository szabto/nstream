import { useEffect, useState } from 'react'
import { ApiError, api } from '../api.ts'
import type { SubtitleCandidate, SubtitleTrack } from '../api.ts'

interface Props {
  sessionId: string
  /** A subtitle was downloaded: the session's new track list, and the track to show. */
  onDownloaded: (subtitles: SubtitleTrack[], track: SubtitleTrack) => void
  onClose: () => void
}

const errText = (e: unknown) => (e instanceof ApiError ? e.message : e instanceof Error ? e.message : String(e))

/** OpenSubtitles results for the playing file: hash matches (exact timing) first, then the closest release names. */
export function SubtitleSearch({ sessionId, onDownloaded, onClose }: Props) {
  const [results, setResults] = useState<SubtitleCandidate[] | null>(null)
  const [configured, setConfigured] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<number | null>(null)

  useEffect(() => {
    let live = true
    api.subtitleSearch(sessionId).then(
      (r) => { if (live) { setConfigured(r.configured); setResults(r.results) } },
      (e) => { if (live) { setError(errText(e)); setResults([]) } },
    )
    return () => { live = false }
  }, [sessionId])

  const pick = async (c: SubtitleCandidate) => {
    setBusy(c.fileId)
    setError(null)
    try {
      const r = await api.downloadSubtitle(sessionId, c)
      onDownloaded(r.subtitles, r.track)
      onClose()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div>
      <h3>Download subtitles</h3>
      {!configured && <p className="panel__note">Add a free OpenSubtitles.com API key in Settings → Subtitles to search for Hungarian subtitles.</p>}
      {configured && results === null && <p className="panel__note">Searching OpenSubtitles…</p>}
      {configured && results?.length === 0 && !error && <p className="panel__note">No Hungarian subtitles found for this file.</p>}
      {error && <p className="panel__note error">{error}</p>}
      {results?.map((c) => (
        <button key={c.fileId} className={`panel__item ${c.saved ? 'is-active' : ''}`} disabled={busy !== null} onClick={() => void pick(c)}>
          <span className="subsearch__release">{c.release || c.fileName || `#${c.fileId}`}</span>
          <span className="subsearch__meta">
            {c.hashMatch ? <strong className="subsearch__match">Exact file match</strong> : c.score >= 50 ? <strong className="subsearch__close">Same release</strong> : c.score >= 20 ? <span>Similar release</span> : <span>Other release</span>}
            {' · '}{c.language.toUpperCase()} · ⬇{c.downloads}
            {c.machineTranslated && ' · machine translated'}
            {c.hearingImpaired && ' · SDH'}
            {c.fps ? ` · ${c.fps} fps` : ''}
            {busy === c.fileId && ' · downloading…'}
          </span>
        </button>
      ))}
    </div>
  )
}
