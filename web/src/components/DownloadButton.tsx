import { useEffect, useState } from 'react'
import { ApiError, api } from '../api.ts'
import type { DownloadBadge } from '../api.ts'
import { downloadStateText } from '../downloadLabel.ts'

const POLL_MS = 3000

/**
 * Movie page: "⬇ Download for later" (the selected release, downloaded in full in the background)
 * or, once there is a download of this movie, its state with pause / resume / remove.
 */
export function DownloadButton({ tmdbId, torrentId, initial }: { tmdbId: number; torrentId: string | null; initial: DownloadBadge | null }) {
  const [dl, setDl] = useState<DownloadBadge | null>(initial)
  const [note, setNote] = useState<string | null>(null)
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)

  const refresh = () =>
    api
      .downloads()
      .then((all) => {
        const mine = all.filter((d) => d.tmdbId === tmdbId).pop()
        setDl(mine ? { torrentId: mine.torrentId, state: mine.state, progress: mine.progress } : null)
      })
      .catch(() => {})

  // Follow a running download's progress while the page is open.
  const running = dl?.state === 'active' || dl?.state === 'queued'
  useEffect(() => {
    if (!running) return
    const timer = setInterval(refresh, POLL_MS)
    return () => clearInterval(timer)
  }, [running, tmdbId])

  const act = async (fn: () => Promise<unknown>, failed: (err: unknown) => string) => {
    setBusy(true)
    setNote(null)
    try {
      await fn()
    } catch (err) {
      setNote(failed(err))
    } finally {
      setBusy(false)
      setConfirm(false)
      await refresh()
    }
  }

  const add = () =>
    torrentId &&
    act(
      () => api.addDownload(tmdbId, torrentId),
      (err) => (err instanceof ApiError && ['cache_full', 'size_unknown', 'tmdb_mismatch'].includes(err.code) ? err.message : 'Could not queue the download.'),
    )

  if (!dl) {
    return (
      <>
        <button className="btn" disabled={!torrentId || busy} onClick={() => void add()}
          title="Download the selected version in full in the background (it keeps seeding afterwards)">
          ⬇ Download for later
        </button>
        {note && <span className="warn movie__download-note">{note}</span>}
      </>
    )
  }

  const remove = () => {
    if (!confirm) return setConfirm(true)
    void act(
      () => api.removeDownload(dl.torrentId, true),
      (err) => (err instanceof ApiError && err.code === 'active' ? 'Someone is watching it right now.' : 'Could not remove the download.'),
    )
  }
  return (
    <>
      <span className={`badge movie__download${dl.state === 'complete' ? ' badge--ok' : ''}`}>{downloadStateText(dl)}</span>
      {(dl.state === 'active' || dl.state === 'queued') && (
        <button className="btn" disabled={busy} onClick={() => void act(() => api.pauseDownload(dl.torrentId), () => 'Could not pause.')}>Pause</button>
      )}
      {(dl.state === 'paused' || dl.state === 'error') && (
        <button className="btn" disabled={busy} onClick={() => void act(() => api.resumeDownload(dl.torrentId), () => 'Could not resume.')}>Resume</button>
      )}
      <button className="btn" disabled={busy}
        title={dl.state === 'complete' ? 'Forget the download; the files stay and keep seeding' : 'Stop downloading; what is downloaded so far stays in the cache'}
        onClick={() => void act(() => api.removeDownload(dl.torrentId, false), () => 'Could not remove the download.')}>
        Remove from downloads (keep files)
      </button>
      <button className="btn" disabled={busy} onClick={remove} onBlur={() => setConfirm(false)} title="Removes the download and deletes its files">
        {confirm ? 'Confirm: delete files?' : 'Delete download & files'}
      </button>
      {note && <span className="warn movie__download-note">{note}</span>}
    </>
  )
}
