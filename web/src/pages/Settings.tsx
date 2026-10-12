import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { ApiError, api } from '../api.ts'
import type { Settings as S } from '../api.ts'
import { getApiBase, isTizen } from '../apiBase.ts'
import { useAutoFocus } from '../nav/useAutoFocus.ts'

export function Settings() {
  const navigate = useNavigate()
  const [s, setS] = useState<S | null>(null)
  const [newKey, setNewKey] = useState('')
  const [note, setNote] = useState<string | null>(null)

  useEffect(() => {
    api.settings().then(setS).catch(() => {})
  }, [])

  const save = async (patch: Partial<S>) => {
    try {
      setS(await api.saveSettings(patch))
      setNote('Saved')
    } catch (err) {
      setNote(err instanceof ApiError && err.code === 'tmdb_key_invalid' ? 'TMDB rejected that key.' : 'Could not save.')
    }
  }

  useAutoFocus([!!s])

  if (!s) return <main className="page" />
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
        <label className="toggle">
          <input type="checkbox" checked={s.showAllReleases} onChange={(e) => save({ showAllReleases: e.target.checked })} />
          <span>Show extras / 3D releases</span>
        </label>
      </section>
      <section>
        <h2>Storage</h2>
        <label>Cache limit (GB)
          <input type="number" min={5} max={10000} defaultValue={s.cacheLimitGb} onBlur={(e) => save({ cacheLimitGb: Number(e.target.value) })} />
        </label>
        <button className="btn" onClick={async () => setNote(`Removed ${(await api.clearCache()).removed.length} cached torrents`)}>Clear cache</button>
      </section>
      <section>
        <h2>TMDB</h2>
        <p className="muted">Current key: {s.tmdbKey}</p>
        <label>Replace key<input value={newKey} onChange={(e) => setNewKey(e.target.value)} /></label>
        <button className="btn" disabled={!newKey} onClick={() => save({ tmdbKey: newKey })}>Save key</button>
      </section>
      {note && <p className="muted">{note}</p>}
    </main>
  )
}
