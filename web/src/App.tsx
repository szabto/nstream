import { useEffect, useRef, useState } from 'react'
import { Navigate, Route, Routes, useLocation, useNavigate, useParams } from 'react-router'
import { api } from './api.ts'
import { getApiBase, isTizen } from './apiBase.ts'
import { bootRoute, statusFailure } from './boot.ts'
import type { StatusResult } from './boot.ts'
import { Nav } from './components/Nav.tsx'
import { rememberFocus } from './nav/focusMemory.ts'
import { keyAction } from './nav/tvKeys.ts'
import { useSpatialNav } from './nav/useSpatialNav.ts'
import { Home } from './pages/Home.tsx'
import { Genres } from './pages/Genres.tsx'
import { Grid } from './pages/Grid.tsx'
import { Movie } from './pages/Movie.tsx'
import { Show } from './pages/Show.tsx'
import { Player } from './pages/Player.tsx'
import { Search } from './pages/Search.tsx'
import { ServerSetup } from './pages/ServerSetup.tsx'
import { Settings } from './pages/Settings.tsx'
import { Setup } from './pages/Setup.tsx'
import { Torrents } from './pages/Torrents.tsx'

function GridRoute() {
  const { kind, id } = useParams()
  return <Grid key={`${kind}/${id}`} />
}

function ShowRoute() {
  const { id } = useParams()
  return <Show key={id} />
}

function MovieRoute() {
  const { id } = useParams()
  return <Movie key={id} />
}

export function App() {
  const navigate = useNavigate()
  const location = useLocation()
  const [serverReady, setServerReady] = useState(() => !isTizen() || !!getApiBase())
  const [configured, setConfigured] = useState<boolean | null>(null)
  // Set when the saved TV server address didn't answer: ServerSetup shows it as the reason.
  const [unreachable, setUnreachable] = useState<string | null>(null)
  // Bumped to re-run the boot status check (e.g. after the server address changed).
  const [statusCheck, setStatusCheck] = useState(0)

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
    let cancelled = false
    const apply = (statusResult: StatusResult) => {
      if (cancelled) return
      const route = bootRoute({ isTizen: isTizen(), statusResult })
      if (route === 'server-setup') {
        setUnreachable(`Can't reach ${getApiBase() || 'the server'}.`)
        setServerReady(false)
        return
      }
      setConfigured(route === 'app')
    }
    api.status().then((s) => apply({ ok: true, configured: s.configured }), (err) => apply(statusFailure(err)))
    return () => {
      cancelled = true
    }
  }, [serverReady, statusCheck])

  const serverChanged = () => {
    setUnreachable(null)
    setConfigured(null)
    setServerReady(true)
    setStatusCheck((n) => n + 1)
  }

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

  if (!serverReady) return <ServerSetup note={unreachable} onDone={serverChanged} />
  if (configured === null) return <div className="splash" />
  // /server-setup stays reachable unconfigured (Setup links to it on the TV).
  if (!configured && location.pathname !== '/setup' && location.pathname !== '/server-setup') return <Navigate to="/setup" replace />

  const inPlayer = location.pathname.startsWith('/watch/')
  const bare = location.pathname === '/setup' || (!configured && location.pathname === '/server-setup')
  return (
    <>
      {!inPlayer && !bare && <Nav />}
      <Routes>
        <Route path="/setup" element={<Setup onDone={() => { setConfigured(true); navigate('/') }} />} />
        <Route
          path="/server-setup"
          element={<ServerSetup onDone={() => { const wasConfigured = configured; serverChanged(); navigate(wasConfigured ? '/settings' : '/setup') }} />}
        />
        <Route path="/settings" element={<Settings />} />
        <Route path="/torrents" element={<Torrents />} />
        <Route path="/" element={<Home />} />
        <Route path="/search" element={<Search />} />
        <Route path="/genres" element={<Genres />} />
        <Route path="/browse/:kind/:id" element={<GridRoute />} />
        <Route path="/movie/:id" element={<MovieRoute />} />
        <Route path="/show/:id" element={<ShowRoute />} />
        <Route path="/watch/show/:showId/:season/:episode" element={<Player />} />
        <Route path="/watch/:id" element={<Player />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </>
  )
}
