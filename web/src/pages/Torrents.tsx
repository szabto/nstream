import { useEffect, useState } from 'react'
import { ApiError, api } from '../api.ts'
import type { TorrentsPayload } from '../api.ts'
import { formatBytes, formatRelative, formatSpeed } from '../format.ts'
import { useAutoFocus } from '../nav/useAutoFocus.ts'

const POLL_MS = 2000

export function Torrents() {
  const [data, setData] = useState<TorrentsPayload | null>(null)
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null
    const poll = () => api.torrents().then(setData).catch(() => {})
    const start = () => {
      poll()
      timer = setInterval(poll, POLL_MS)
    }
    const stop = () => {
      if (timer) clearInterval(timer)
      timer = null
    }
    const onVisibility = () => {
      if (document.hidden) stop()
      else start()
    }
    if (!document.hidden) start()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  const remove = async (torrentId: string) => {
    if (confirmId !== torrentId) {
      setConfirmId(torrentId)
      return
    }
    setConfirmId(null)
    try {
      await api.deleteTorrent(torrentId)
      setData((d) => (d ? { ...d, cached: d.cached.filter((c) => c.torrentId !== torrentId) } : d))
    } catch (err) {
      setNote(err instanceof ApiError && err.code === 'active' ? 'That torrent is currently playing.' : 'Could not remove that torrent.')
    }
  }

  // `data` is a fresh object every poll tick (every 2s) — key on whether it has arrived at all,
  // not its identity, so this doesn't re-attempt (harmlessly, but needlessly) on every poll.
  useAutoFocus([!!data])

  if (!data) return <main className="page torrents" />
  const { active, cached, cache } = data
  const usedPct = cache.limitBytes > 0 ? Math.min(100, (cache.usedBytes / cache.limitBytes) * 100) : 0

  return (
    <main className="page torrents">
      <h1>Torrents</h1>

      <section className="torrents__section">
        <h2>Now playing</h2>
        {!active && <p className="muted">Nothing is playing right now.</p>}
        {active && (
          <div className="torrent-card">
            <div className="torrent-card__head">
              <h3>{active.title ?? active.name ?? `Torrent ${active.torrentId}`}</h3>
              <span className="muted">{formatBytes(active.sizeBytes)} · {(active.progress * 100).toFixed(1)}%</span>
            </div>
            {active.name && active.name !== active.title && <p className="muted torrent-card__release">{active.name}</p>}
            <div className="piece-bar" title="Pieces of the video file present on disk">
              {active.pieceMap.map((v, i) => (
                <span key={i} style={{ opacity: Math.max(v, 0.08) }} />
              ))}
            </div>
            <div className="torrent-card__stats">
              <span>↓ {formatSpeed(active.downloadSpeed)}</span>
              <span>↑ {formatSpeed(active.uploadSpeed)}</span>
              <span>{active.peers} peers</span>
              <span className="muted">session ↓ {formatBytes(active.downloaded)} · ↑ {formatBytes(active.uploaded)}</span>
              <span className="muted">lifetime ratio {active.ratio.toFixed(2)}</span>
            </div>
            <p className="muted torrent-card__transcoder">
              {active.encoding ? 'Encoding' : active.paused ? 'Paused' : 'Idle'} · {active.segmentsDone} segment{active.segmentsDone === 1 ? '' : 's'} ready
            </p>
          </div>
        )}
      </section>

      <section className="torrents__section">
        <h2>Cache history</h2>
        {cached.length === 0 && <p className="muted">Nothing cached yet.</p>}
        {cached.length > 0 && (
          <table className="torrents__table">
            <thead>
              <tr>
                <th>Title</th>
                <th>Release</th>
                <th>On-disk size</th>
                <th>Lifetime ↓</th>
                <th>Lifetime ↑</th>
                <th>Ratio</th>
                <th>Last watched</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {cached.map((c) => (
                <tr key={c.torrentId} className={c.active ? 'is-active' : ''}>
                  <td>{c.title ?? `Torrent ${c.torrentId}`}</td>
                  <td className="muted torrents__table-release">{c.name ?? '—'}</td>
                  <td>{formatBytes(c.bytes)}</td>
                  <td>{formatBytes(c.downloadedBytes)}</td>
                  <td>{formatBytes(c.uploadedBytes)}</td>
                  <td>{c.ratio.toFixed(2)}</td>
                  <td className="muted">{formatRelative(c.lastAccess)}</td>
                  <td>
                    <button className="btn" disabled={c.active} onClick={() => void remove(c.torrentId)}>
                      {confirmId === c.torrentId ? 'Confirm?' : 'Delete'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {note && <p className="muted">{note}</p>}

      <footer className="torrents__footer">
        <p className="muted">{formatBytes(cache.usedBytes)} / {formatBytes(cache.limitBytes)} disk cache used</p>
        <div className="bar"><span style={{ width: `${usedPct}%` }} /></div>
      </footer>
    </main>
  )
}
