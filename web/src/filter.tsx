import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { api } from './api.ts'
import type { CardMovie } from './api.ts'
import { availabilityKey, isShow, passesAvailability } from './media.ts'

interface FilterValue {
  onlyAvailable: boolean
  setOnlyAvailable: (v: boolean) => void
  apply: <T extends CardMovie>(items: T[]) => T[]
  /** Titles on screen whose nCore availability is still being checked (only while filtering). */
  checking: number
}

type Known = Record<string, { available: boolean }>
type Key = { kind: 'movie' | 'show'; id: number }

const FilterContext = createContext<FilterValue | null>(null)
const KEY = 'nstream.onlyAvailable'
const POLL_MS = 3000

function readInitial(): boolean {
  try {
    return localStorage.getItem(KEY) === '1'
  } catch {
    return false
  }
}

export function FilterProvider({ children }: { children: ReactNode }) {
  const [onlyAvailable, set] = useState(readInitial)
  const [known, setKnown] = useState<Known>({})
  const [checking, setChecking] = useState(0)
  /** Every title rendered through `apply` while filtering; the ones without an answer get polled. */
  const seen = useRef(new Map<string, Key>())
  const knownRef = useRef(known)
  knownRef.current = known
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const inFlight = useRef(false)

  const flush = useCallback(async () => {
    timer.current = null
    if (inFlight.current) return
    // Ask about everything seen once (the server re-queues stale ones), then only the unanswered.
    const ask = [...seen.current.entries()].filter(([k]) => !(k in knownRef.current) || !askedOnce.current.has(k))
    if (ask.length === 0) {
      setChecking(0)
      return
    }
    inFlight.current = true
    try {
      // Newest last: the server checks the last-requested titles first.
      const batch = ask.slice(-500)
      batch.forEach(([k]) => askedOnce.current.add(k))
      const res = await api.availability(batch.map(([, v]) => v))
      setKnown((prev) => ({ ...prev, ...res.known }))
      const missing = batch.filter(([k]) => !(k in res.known)).length
      setChecking(missing)
      if (missing > 0) schedule(POLL_MS)
    } catch {
      schedule(POLL_MS * 3)
    } finally {
      inFlight.current = false
    }
  }, [])
  const askedOnce = useRef(new Set<string>())

  const schedule = useCallback((ms: number) => {
    if (timer.current) return
    timer.current = setTimeout(() => void flush(), ms)
  }, [flush])

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])

  const setOnlyAvailable = (v: boolean) => {
    set(v)
    if (!v) setChecking(0)
    try {
      localStorage.setItem(KEY, v ? '1' : '0')
    } catch {
      /* storage unavailable — keep in-memory value */
    }
  }

  const apply = <T extends CardMovie>(items: T[]): T[] => {
    if (!onlyAvailable) return items
    let fresh = false
    for (const i of items) {
      const k = availabilityKey(i)
      if (!seen.current.has(k)) {
        seen.current.set(k, { kind: isShow(i) ? 'show' : 'movie', id: i.id })
        fresh = true
      }
    }
    if (fresh) schedule(150)
    return items.filter((i) => passesAvailability(i, true, known[availabilityKey(i)]))
  }

  return <FilterContext.Provider value={{ onlyAvailable, setOnlyAvailable, apply, checking: onlyAvailable ? checking : 0 }}>{children}</FilterContext.Provider>
}

export function useFilter(): FilterValue {
  const v = useContext(FilterContext)
  if (!v) throw new Error('useFilter outside FilterProvider')
  return v
}
