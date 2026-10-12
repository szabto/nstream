import { useState } from 'react'
import type { FormEvent } from 'react'
import { setApiBase } from '../apiBase.ts'
import { useAutoFocus } from '../nav/useAutoFocus.ts'

function normalize(url: string): string {
  let v = url.trim().replace(/\/+$/, '')
  if (v && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(v)) v = `http://${v}`
  return v
}

export function ServerSetup({ onDone }: { onDone: () => void }) {
  const [value, setValue] = useState('http://10.1.1.209:8090')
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
      setError("Couldn't reach that address. Check the IP/port and that the server is running on your Mac.")
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="setup">
      <form className="setup__card" onSubmit={submit}>
        <h1 className="nav__logo">nStream</h1>
        <p className="muted">Enter your Mac's address on the local network (shown in the server's Settings → Network, or check your router).</p>
        <label>
          Server address
          <input required data-autofocus value={value} onChange={(e) => setValue(e.target.value)} placeholder="http://10.1.1.209:8090" />
        </label>
        {error && <p className="error">{error}</p>}
        <button className="btn btn--primary" disabled={busy}>{busy ? 'Connecting…' : 'Connect'}</button>
      </form>
    </main>
  )
}
