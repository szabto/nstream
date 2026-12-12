import { useEffect, useState } from 'react'
import { Link, NavLink } from 'react-router'
import { useFilter } from '../filter.tsx'

export function Nav() {
  const { onlyAvailable, setOnlyAvailable, checking } = useFilter()
  const [scrolled, setScrolled] = useState(false)
  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 20)
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])

  return (
    <header className={`nav ${scrolled ? 'nav--solid' : ''}`}>
      <Link to="/" className="nav__logo">nStream</Link>
      <nav className="nav__links">
        <NavLink to="/" end>Home</NavLink>
        <NavLink to="/genres">Genres</NavLink>
        <NavLink to="/search">Search</NavLink>
        <NavLink to="/torrents">Torrents</NavLink>
      </nav>
      <div className="nav__right">
        <label className="toggle" title="Only show movies and series with a seeded nCore release (checked in the background)">
          <input type="checkbox" checked={onlyAvailable} onChange={(e) => setOnlyAvailable(e.target.checked)} />
          <span>Only available</span>
        </label>
        {checking > 0 && <span className="muted" title="Checking nCore for seeded releases">checking {checking}…</span>}
        <NavLink to="/settings" className="nav__icon" aria-label="Settings">⚙</NavLink>
      </div>
    </header>
  )
}
