import { useEffect, useState } from 'react'
import { Navigate, Route, Routes, useLocation, useNavigate, useParams } from 'react-router'
import { api } from './api.ts'
import { Nav } from './components/Nav.tsx'
import { Home } from './pages/Home.tsx'
import { Movie } from './pages/Movie.tsx'
import { Player } from './pages/Player.tsx'
import { Search } from './pages/Search.tsx'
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
  const [configured, setConfigured] = useState<boolean | null>(null)

  useEffect(() => {
    api.status().then((s) => setConfigured(s.configured)).catch(() => setConfigured(false))
  }, [])

  useEffect(() => {
    const onAuth = () => {
      setConfigured(false)
      navigate('/setup')
    }
    window.addEventListener('auth-required', onAuth)
    return () => window.removeEventListener('auth-required', onAuth)
  }, [navigate])

  if (configured === null) return <div className="splash" />
  if (!configured && location.pathname !== '/setup') return <Navigate to="/setup" replace />

  const inPlayer = location.pathname.startsWith('/watch/')
  return (
    <>
      {!inPlayer && location.pathname !== '/setup' && <Nav />}
      <Routes>
        <Route path="/setup" element={<Setup onDone={() => { setConfigured(true); navigate('/') }} />} />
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
