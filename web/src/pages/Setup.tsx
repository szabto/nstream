import { useState } from 'react'
import type { FormEvent } from 'react'
import { ApiError, api } from '../api.ts'

const MESSAGES: Record<string, string> = {
  tmdb_key_invalid: 'TMDB rejected that API key.',
  ncore_auth: 'nCore login failed — check username and password.',
}

export function Setup({ onDone }: { onDone: () => void }) {
  const [form, setForm] = useState({ ncoreUser: '', ncorePass: '', tmdbKey: '', lang: 'hu' as 'hu' | 'en' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await api.setup(form)
      onDone()
    } catch (err) {
      setError(err instanceof ApiError ? (MESSAGES[err.code] ?? err.message) : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="setup">
      <form className="setup__card" onSubmit={submit}>
        <h1 className="nav__logo">nStream</h1>
        <p className="muted">Sign in with your nCore account. Your password is stored in the macOS Keychain.</p>
        <label>nCore username<input required autoComplete="username" value={form.ncoreUser} onChange={(e) => setForm({ ...form, ncoreUser: e.target.value })} /></label>
        <label>nCore password<input required type="password" autoComplete="current-password" value={form.ncorePass} onChange={(e) => setForm({ ...form, ncorePass: e.target.value })} /></label>
        <label>
          TMDB API key
          <input required value={form.tmdbKey} onChange={(e) => setForm({ ...form, tmdbKey: e.target.value })} />
          <small className="muted">Free at themoviedb.org → Settings → API (v3 key or read access token).</small>
        </label>
        <label>
          Preferred language
          <select value={form.lang} onChange={(e) => setForm({ ...form, lang: e.target.value as 'hu' | 'en' })}>
            <option value="hu">Magyar</option>
            <option value="en">English</option>
          </select>
        </label>
        {error && <p className="error">{error}</p>}
        <button className="btn btn--primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
      </form>
    </main>
  )
}
