import { useState } from 'react'
import type { FormEvent } from 'react'
import { getApiBase, setApiBase } from '../apiBase.ts'
import { useAutoFocus } from '../nav/useAutoFocus.ts'

function normalize(url: string): string {
  let v = url.trim().replace(/\/+$/, '')
  if (v && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(v)) v = `http://${v}`
  return v
}

export function ServerSetup({ onDone, note }: { onDone: () => void; note?: string | null }) {
  const [value, setValue] = useState(() => getApiBase())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useAutoFocus([])

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    const base = normalize(value)
    try {
      const res = await fetch(`${base}/api/health`)
      if (!res.ok) throw new Error(`status ${res.status}`)
      setApiBase(base)
      onDone()
    } catch {
      setError("Couldn't reach that address. Check the IP/port and that the nStream server is running.")
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="setup">
      <form className="setup__card" onSubmit={submit}>
        <h1 className="nav__logo">nStream</h1>
        <p className="muted">Enter the address of the computer or NAS running the nStream server on your local network (port 8080 unless you changed it; check your router for its IP).</p>
        {note && !error && <p className="error">{note}</p>}
        <label>
          Server address
          <input required data-autofocus value={value} onChange={(e) => setValue(e.target.value)} placeholder="http://<server-ip>:8080" />
        </label>
        {error && <p className="error">{error}</p>}
        <button className="btn btn--primary" disabled={busy}>{busy ? 'Connecting…' : 'Connect'}</button>
      </form>
    </main>
  )
}
