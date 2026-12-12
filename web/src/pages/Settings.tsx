import { useEffect, useState } from 'react'
import type { FocusEvent } from 'react'
import { useNavigate } from 'react-router'
import { ApiError, api } from '../api.ts'
import type { Settings as S } from '../api.ts'
import { getApiBase, isTizen } from '../apiBase.ts'
import { BITRATE_PRESETS, capacityMinutes, formatMinutes, releaseMbps } from '../capacity.ts'
import { useAutoFocus } from '../nav/useAutoFocus.ts'

export function Settings() {
  const navigate = useNavigate()
  const [s, setS] = useState<S | null>(null)
  const [newKey, setNewKey] = useState('')
  const [osKey, setOsKey] = useState('')
  const [osUser, setOsUser] = useState<string | null>(null)
  const [osPass, setOsPass] = useState('')
  const [note, setNote] = useState<string | null>(null)
  /** Memory limit being typed — the capacity table follows it before it is saved. */
  const [memDraft, setMemDraft] = useState<number | null>(null)
  /** Average bitrate of what is playing now (size ÷ duration), when known. */
  const [current, setCurrent] = useState<{ name: string; mbps: number } | null>(null)

  useEffect(() => {
    api.settings().then(setS).catch(() => {})
    api.torrents().then((t) => {
      // Something playing now (the first one, when several viewers watch).
      const a = t.torrents[0]
      const mbps = a ? releaseMbps(a.sizeBytes, a.durationSec) : null
      if (a && mbps) setCurrent({ name: a.title ?? a.name ?? 'Now playing', mbps })
    }).catch(() => {})
  }, [])

  const save = async (patch: Partial<S>) => {
    try {
      setS(await api.saveSettings(patch))
      setNote('Saved')
    } catch (err) {
      setNote(err instanceof ApiError && err.code === 'tmdb_key_invalid' ? 'TMDB rejected that key.' : 'Could not save.')
    }
  }

  const saveOs = async (body: { apiKey: string | null; user?: string | null; pass?: string | null }) => {
    try {
      await api.saveOpenSubtitles(body)
      setS(await api.settings())
      setOsKey('')
      setOsPass('')
      setOsUser(null)
      setNote(body.apiKey ? 'OpenSubtitles saved' : 'OpenSubtitles removed')
    } catch (err) {
      setNote(err instanceof ApiError ? err.message : 'Could not save.')
    }
  }

  useAutoFocus([!!s])

  if (!s) return <main className="page" />
  const memMb = memDraft ?? s.memoryLimitMb
  const capacityRows = [
    ...BITRATE_PRESETS.map((p) => ({ label: `${p.label} (${p.mbps} Mbit/s)`, mbps: p.mbps })),
    ...(current ? [{ label: `${current.name} (${current.mbps.toFixed(1)} Mbit/s)`, mbps: current.mbps }] : []),
  ]
  const intField = (key: 'memoryLimitMb' | 'readAheadSec' | 'keepBehindSec' | 'uploadLimitKbps' | 'maxTranscodes' | 'maxActiveDownloads') => ({
    defaultValue: s[key],
    onBlur: (e: FocusEvent<HTMLInputElement>) => {
      const v = Math.round(Number(e.target.value))
      if (Number.isFinite(v) && v !== s[key]) void save({ [key]: v })
    },
  })
  return (
    <main className="page settings">
      <h1>Settings</h1>
      {isTizen() && (
        <section>
          <h2>Server</h2>
          <p className="muted">Current address: {getApiBase() || '(not set)'}</p>
          <button className="btn" onClick={() => navigate('/server-setup')}>Server address</button>
        </section>
      )}
      <section>
        <h2>Account</h2>
        <p>nCore: <strong>{s.ncoreUser}</strong></p>
        <button className="btn" onClick={async () => { await api.logout(); navigate('/setup') }}>Log out</button>
      </section>
      <section>
        <h2>Playback</h2>
        <label>Preferred language
          <select value={s.lang} onChange={(e) => save({ lang: e.target.value as S['lang'] })}>
            <option value="hu">Magyar</option>
            <option value="en">English</option>
          </select>
        </label>
        <label>Default max quality
          <select value={s.maxResolution} onChange={(e) => save({ maxResolution: e.target.value as S['maxResolution'] })}>
            <option value="2160p">2160p (4K)</option>
            <option value="1080p">1080p</option>
            <option value="720p">720p</option>
            <option value="SD">SD</option>
          </select>
        </label>
        <label>Simultaneous transcodes (1–10)
          <input type="number" min={1} max={10} {...intField('maxTranscodes')} />
        </label>
        <p className="muted settings__hint">
          How many viewers may watch a transcoded stream at the same time; original-quality and remuxed playback don't count.
        </p>
        <label className="toggle">
          <input type="checkbox" checked={s.showAllReleases} onChange={(e) => save({ showAllReleases: e.target.checked })} />
          <span>Show extras / 3D releases</span>
        </label>
      </section>
      <section>
        <h2>Buffering</h2>
        <label>Default storage mode
          <select value={s.storageMode} onChange={(e) => save({ storageMode: e.target.value as S['storageMode'] })}>
            <option value="rolling">Stream through memory (rolling window)</option>
            <option value="full">Download the whole movie &amp; keep seeding</option>
          </select>
        </label>
        <p className="muted settings__hint">
          {s.storageMode === 'rolling'
            ? 'Only a window around the playhead is downloaded and kept in memory (spilling to a temp file when it overflows); nothing stays on disk afterwards. The movie page can still download & seed a single film.'
            : 'Every movie downloads completely into the disk cache and keeps seeding while the server runs (pause it on the Torrents page).'}
        </p>
        <label>Memory limit (MB, shared by everyone streaming through memory)
          <input type="number" min={128} max={65536} step={128} {...intField('memoryLimitMb')}
            onChange={(e) => setMemDraft(Number(e.target.value) || null)} />
        </label>
        <table className="settings__capacity">
          <caption className="muted">The memory window holds about (split evenly when several movies stream at once)</caption>
          <tbody>
            {capacityRows.map((r) => (
              <tr key={r.label}><td>{r.label}</td><td>{formatMinutes(capacityMinutes(memMb, r.mbps))}</td></tr>
            ))}
          </tbody>
        </table>
        <label>Read-ahead (seconds)
          <input type="number" min={10} max={1800} {...intField('readAheadSec')} />
        </label>
        <label>Keep behind the playhead (seconds)
          <input type="number" min={0} max={1800} {...intField('keepBehindSec')} />
        </label>
        <label>Upload limit (kbit/s, 0 = unlimited)
          <input type="number" min={0} max={10000000} step={100} {...intField('uploadLimitKbps')} />
        </label>
      </section>
      <section>
        <h2>Storage</h2>
        <label>Cache limit (GB)
          <input type="number" min={5} max={10000} defaultValue={s.cacheLimitGb} onBlur={(e) => save({ cacheLimitGb: Number(e.target.value) })} />
        </label>
        <label>Simultaneous background downloads (1–10)
          <input type="number" min={1} max={10} {...intField('maxActiveDownloads')} />
        </label>
        <p className="muted settings__hint">
          “Download for later” downloads run this many at a time; the rest wait in the queue. Downloads, and what is seeding, are never evicted from the cache.
        </p>
        <button className="btn" onClick={async () => setNote(`Removed ${(await api.clearCache()).removed.length} cached torrents`)}>Clear cache</button>
      </section>
      <section>
        <h2>TMDB</h2>
        <p className="muted">Current key: {s.tmdbKey}</p>
        <label>Replace key<input value={newKey} onChange={(e) => setNewKey(e.target.value)} /></label>
        <button className="btn" disabled={!newKey} onClick={() => save({ tmdbKey: newKey })}>Save key</button>
      </section>
      <section>
        <h2>Subtitles (OpenSubtitles.com)</h2>
        <p className="muted">
          Lets the player download Hungarian subtitles for the exact file you're watching (Audio &amp; Subtitles → Download).
          Get a free API key at opensubtitles.com → your profile → API consumers. Without an account the API allows only a few
          downloads a day; adding your (free) account raises that.
        </p>
        <p className="muted">Current key: {s.opensubtitlesKey ?? 'none'}{s.opensubtitlesUser ? ` · account: ${s.opensubtitlesUser}` : ''}</p>
        <label>API key<input value={osKey} placeholder={s.opensubtitlesKey ?? ''} onChange={(e) => setOsKey(e.target.value)} /></label>
        <label>Username (optional)<input value={osUser ?? s.opensubtitlesUser ?? ''} autoComplete="off" onChange={(e) => setOsUser(e.target.value)} /></label>
        <label>Password (optional)<input type="password" value={osPass} autoComplete="new-password" onChange={(e) => setOsPass(e.target.value)} /></label>
        <button className="btn" disabled={!osKey && !s.opensubtitlesKey}
          onClick={() => saveOs({ apiKey: osKey || s.opensubtitlesKey, user: osUser ?? s.opensubtitlesUser, pass: osPass || null })}>Save</button>
        {s.opensubtitlesKey && <button className="btn" onClick={() => saveOs({ apiKey: null })}>Remove</button>}
      </section>
      {note && <p className="muted">{note}</p>}
    </main>
  )
}
