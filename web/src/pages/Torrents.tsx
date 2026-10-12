import { useEffect, useState } from 'react'
import { ApiError, api } from '../api.ts'
import type { DownloadRowPayload, TorrentsPayload, WindowInfo } from '../api.ts'
import { downloadStateText, formatEta } from '../downloadLabel.ts'
import { formatBytes, formatClock, formatRelative, formatSpeed } from '../format.ts'
import { useAutoFocus } from '../nav/useAutoFocus.ts'

const POLL_MS = 2000

const MODE_LABEL = { direct: 'Original', remux: 'Remux', transcode: 'Transcoded' } as const

/** Behind / playhead / ahead of a session's rolling memory window, over the whole file. */
function WindowBar({ window: w }: { window: WindowInfo | null }) {
  if (!w || w.durationSec <= 0) return null
  const pct = (sec: number) => `${Math.min(100, Math.max(0, (sec / w.durationSec) * 100))}%`
  return (
    <div className="window-bar" title="Memory window: kept behind the playhead · read ahead of it">
      <span className="window-bar__behind" style={{ left: pct(w.fromSec), width: `calc(${pct(w.playheadSec)} - ${pct(w.fromSec)})` }} />
      <span className="window-bar__ahead" style={{ left: pct(w.playheadSec), width: `calc(${pct(w.toSec)} - ${pct(w.playheadSec)})` }} />
      <span className="window-bar__playhead" style={{ left: pct(w.playheadSec) }} />
    </div>
  )
}

/** Background downloads (queued / downloading / paused / complete): progress, speed, peers, ETA, actions. */
function Downloads({ rows, onChanged }: { rows: DownloadRowPayload[]; onChanged: () => void }) {
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const run = async (fn: () => Promise<unknown>, failed: string) => {
    setConfirmId(null)
    try {
      await fn()
      setNote(null)
    } catch (err) {
      setNote(err instanceof ApiError && err.code === 'active' ? 'Someone is watching it: its files can’t be deleted now.' : failed)
    }
    onChanged()
  }
  const deleteFiles = (id: string) => {
    if (confirmId !== id) return setConfirmId(id)
    void run(() => api.removeDownload(id, true), 'Could not delete that download.')
  }
  return (
    <section className="torrents__section">
      <h2>Downloads</h2>
      {rows.length === 0 && <p className="muted">No downloads. Use “⬇ Download for later” on a movie.</p>}
      {rows.map((d) => (
        <div className="torrent-card download-card" key={d.torrentId}>
          <div className="torrent-card__head">
            <h3>{d.title ?? d.name ?? `Torrent ${d.torrentId}`}</h3>
            <span className="muted">{downloadStateText(d)}</span>
          </div>
          {d.name && d.name !== d.title && <p className="muted torrent-card__release">{d.name}</p>}
          <div className="bar"><span style={{ width: `${Math.min(100, d.progress * 100)}%` }} /></div>
          <div className="torrent-card__stats">
            <span className="muted">{formatBytes(d.sizeBytes)} · {(d.progress * 100).toFixed(1)}%</span>
            {d.state === 'active' && !d.waiting && (
              <>
                <span>↓ {formatSpeed(d.downloadSpeed)}</span>
                <span>{d.peers} peers</span>
                <span>ETA {formatEta(d.etaSec)}</span>
              </>
            )}
            {d.state === 'complete' && <span>↑ {formatSpeed(d.uploadSpeed)} · {d.peers} peers</span>}
            {d.error && <span className="warn">{d.error}</span>}
            {d.lastError && (
              <span className="warn">
                Retrying{d.retryAt ? ` at ${new Date(d.retryAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''} · {d.lastError}
              </span>
            )}
          </div>
          <div className="torrents__actions">
            {(d.state === 'active' || d.state === 'queued') && (
              <button className="btn" onClick={() => void run(() => api.pauseDownload(d.torrentId), 'Could not pause.')}>Pause</button>
            )}
            {(d.state === 'paused' || d.state === 'error') && (
              <button className="btn" onClick={() => void run(() => api.resumeDownload(d.torrentId), 'Could not resume.')}>Resume</button>
            )}
            <button className="btn" title={d.state === 'complete' ? 'Forget the download; the files stay and keep seeding' : 'Stop downloading; the files downloaded so far stay in the cache'}
              onClick={() => void run(() => api.removeDownload(d.torrentId, false), 'Could not remove that download.')}>
              Remove
            </button>
            <button className="btn" onClick={() => deleteFiles(d.torrentId)} onBlur={() => setConfirmId(null)}>
              {confirmId === d.torrentId ? 'Confirm?' : 'Delete files'}
            </button>
          </div>
        </div>
      ))}
      {note && <p className="muted">{note}</p>}
    </section>
  )
}

export function Torrents() {
  const [data, setData] = useState<TorrentsPayload | null>(null)
  const [downloads, setDownloads] = useState<DownloadRowPayload[]>([])
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const pollDownloads = () => api.downloads().then(setDownloads).catch(() => {})

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null
    const poll = () => {
      api.torrents().then(setData).catch(() => {})
      void pollDownloads()
    }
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

  const toggleSeeding = async (torrentId: string, enabled: boolean) => {
    try {
      await api.setSeeding(torrentId, enabled)
      setNote(null)
      setData(await api.torrents())
    } catch {
      setNote(enabled ? 'Could not start seeding that torrent.' : 'Could not pause seeding.')
    }
  }

  // `data` is a fresh object every poll tick (every 2s) — key on whether it has arrived at all,
  // not its identity, so this doesn't re-attempt (harmlessly, but needlessly) on every poll.
  useAutoFocus([!!data])

  if (!data) return <main className="page torrents" />
  const { sessions, torrents, seeding, cached, cache } = data
  const torrentById = new Map(torrents.map((t) => [t.torrentId, t]))
  const usedPct = cache.limitBytes > 0 ? Math.min(100, (cache.usedBytes / cache.limitBytes) * 100) : 0

  return (
    <main className="page torrents">
      <h1>Torrents</h1>

      <Downloads rows={downloads} onChanged={() => {
        void pollDownloads()
        api.torrents().then(setData).catch(() => {})
      }} />

      <section className="torrents__section">
        <h2>Now playing</h2>
        {sessions.length === 0 && <p className="muted">Nothing is playing right now.</p>}
        {sessions.map((s) => {
          const t = torrentById.get(s.torrentId)
          return (
            <div className="torrent-card" key={s.sessionId}>
              <div className="torrent-card__head">
                <h3>{s.title ?? t?.name ?? `Torrent ${s.torrentId}`}</h3>
                <span className="muted">
                  {s.clientName} · {s.mode ? MODE_LABEL[s.mode] : 'Starting'}
                  {s.duration > 0 && ` · ${formatClock(s.position)} / ${formatClock(s.duration)}`}
                </span>
              </div>
              {t?.name && t.name !== s.title && <p className="muted torrent-card__release">{t.name}</p>}
              {t && (
                <>
                  <div className="piece-bar" title="Pieces of the video file present">
                    {t.pieceMap.map((v, i) => (
                      <span key={i} style={{ opacity: Math.max(v, 0.08) }} />
                    ))}
                  </div>
                  <div className="torrent-card__stats">
                    <span>↓ {formatSpeed(t.downloadSpeed)}</span>
                    <span>↑ {formatSpeed(t.uploadSpeed)}</span>
                    <span>{t.peers} peers</span>
                    <span className="muted">{formatBytes(t.sizeBytes)} · {(t.progress * 100).toFixed(1)}%</span>
                    <span className="muted">lifetime ratio {t.ratio.toFixed(2)}</span>
                    {t.viewers > 1 && <span className="torrent-card__shared">Shared torrent · {t.viewers} viewers</span>}
                  </div>
                  {t.storage.mode === 'rolling' ? (
                    <>
                      <WindowBar window={s.window} />
                      <p className="muted torrent-card__storage">
                        Memory window · {formatBytes(t.storage.memoryBytes)} / {formatBytes(t.storage.memoryLimitBytes)} in RAM
                        {t.storage.spilledBytes > 0 && ` · ${formatBytes(t.storage.spilledBytes)} spilled to disk`}
                      </p>
                    </>
                  ) : (
                    <p className="muted torrent-card__storage">Full download to the disk cache{t.seeding ? ' · keeps seeding' : ''}</p>
                  )}
                </>
              )}
              {s.mode !== 'direct' && (
                <p className="muted torrent-card__transcoder">
                  {s.encoding ? 'Encoding' : s.paused ? 'Paused' : 'Idle'} · {s.segmentsDone} segment{s.segmentsDone === 1 ? '' : 's'} ready
                </p>
              )}
            </div>
          )
        })}
      </section>

      <section className="torrents__section">
        <h2>Seeding</h2>
        <p className="muted">Upload limit: {data.uploadLimitKbps > 0 ? `${data.uploadLimitKbps} kbit/s` : 'unlimited'} (Settings)</p>
        {seeding.length === 0 && <p className="muted">Nothing is seeding. Use “Download &amp; seed this one” on a movie.</p>}
        {seeding.length > 0 && (
          <table className="torrents__table">
            <thead>
              <tr>
                <th>Title</th>
                <th>Release</th>
                <th>Downloaded</th>
                <th>↑ Speed</th>
                <th>Peers</th>
                <th>Ratio</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {seeding.map((t) => (
                <tr key={t.torrentId} className={t.active ? 'is-active' : ''}>
                  <td>{t.title ?? t.name ?? `Torrent ${t.torrentId}`}</td>
                  <td className="muted torrents__table-release">{t.name ?? '—'}</td>
                  <td>{(t.progress * 100).toFixed(1)}%</td>
                  <td>{formatSpeed(t.uploadSpeed)}</td>
                  <td>{t.peers}</td>
                  <td>{t.ratio.toFixed(2)}</td>
                  <td>
                    <button className="btn" onClick={() => void toggleSeeding(t.torrentId, false)}>Pause</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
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
                  <td className="torrents__actions">
                    {c.bytes > 0 && (
                      <button className="btn" onClick={() => void toggleSeeding(c.torrentId, !c.seeding)}>
                        {c.seeding ? 'Pause seeding' : 'Seed'}
                      </button>
                    )}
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
