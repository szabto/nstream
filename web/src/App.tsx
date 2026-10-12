import { useEffect, useRef, useState } from 'react'
import { Navigate, Route, Routes, useLocation, useNavigate, useParams } from 'react-router'
import { api } from './api.ts'
import { getApiBase, isTizen } from './apiBase.ts'
import { Nav } from './components/Nav.tsx'
import { rememberFocus } from './nav/focusMemory.ts'
import { keyAction } from './nav/tvKeys.ts'
import { useSpatialNav } from './nav/useSpatialNav.ts'
import { Home } from './pages/Home.tsx'
import { Movie } from './pages/Movie.tsx'
import { Player } from './pages/Player.tsx'
import { Search } from './pages/Search.tsx'
import { ServerSetup } from './pages/ServerSetup.tsx'
import { Settings } from './pages/Settings.tsx'
import { Setup } from './pages/Setup.tsx'
import { Torrents } from './pages/Torrents.tsx'

function MovieRoute() {
  const { id } = useParams()
  return <Movie key={id} />
}

export function App() {
  const navigate = useNavigate()
  const location = useLocation()
  const [serverReady, setServerReady] = useState(() => !isTizen() || !!getApiBase())
  const [configured, setConfigured] = useState<boolean | null>(null)

  useSpatialNav()

  // Tracks which element has focus on the current page, keyed by pathname, so navigating back
  // can restore it (see nav/focusMemory.ts + nav/useAutoFocus.ts). A ref (not state) because
  // `location.pathname` only needs to be read, never trigger a re-render, from inside the
  // listener — which is attached once and must always see the *current* pathname.
  const pathnameRef = useRef(location.pathname)
  pathnameRef.current = location.pathname
  useEffect(() => {
    const onFocusIn = (e: FocusEvent) => rememberFocus(pathnameRef.current, e.target as Element | null)
    document.addEventListener('focusin', onFocusIn)
    return () => document.removeEventListener('focusin', onFocusIn)
  }, [])

  useEffect(() => {
    if (!serverReady) return
    api.status().then((s) => setConfigured(s.configured)).catch(() => setConfigured(false))
  }, [serverReady])

  useEffect(() => {
    const onAuth = () => {
      setConfigured(false)
      navigate('/setup')
    }
    window.addEventListener('auth-required', onAuth)
    return () => window.removeEventListener('auth-required', onAuth)
  }, [navigate])

  // Global remote Back: runs in the bubble phase, after Player's capture-phase handler has had
  // a chance to consume the key itself (e.g. to close an open panel) via preventDefault.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || keyAction(e) !== 'back') return
      e.preventDefault()
      if (location.pathname === '/' && isTizen()) {
        try {
          ;(window as unknown as { tizen: { application: { getCurrentApplication: () => { exit: () => void } } } }).tizen
            .application.getCurrentApplication().exit()
        } catch {
          /* not actually running on a Tizen TV — nothing to exit */
        }
        return
      }
      window.history.back()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [location])

  if (!serverReady) return <ServerSetup onDone={() => setServerReady(true)} />
  if (configured === null) return <div className="splash" />
  if (!configured && location.pathname !== '/setup') return <Navigate to="/setup" replace />

  const inPlayer = location.pathname.startsWith('/watch/')
  return (
    <>
      {!inPlayer && location.pathname !== '/setup' && <Nav />}
      <Routes>
        <Route path="/setup" element={<Setup onDone={() => { setConfigured(true); navigate('/') }} />} />
        <Route path="/server-setup" element={<ServerSetup onDone={() => navigate('/settings')} />} />
        <Route path="/settings" element={<Settings />} />
        <Route path="/torrents" element={<Torrents />} />
        <Route path="/" element={<Home />} />
        <Route path="/search" element={<Search />} />
        <Route path="/movie/:id" element={<MovieRoute />} />
        <Route path="/watch/:id" element={<Player />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </>
  )
}
