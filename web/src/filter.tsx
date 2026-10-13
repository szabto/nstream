import { createContext, useContext, useState } from 'react'
import type { ReactNode } from 'react'
import type { CardMovie } from './api.ts'
import { passesAvailability } from './media.ts'

interface FilterValue {
  onlyAvailable: boolean
  setOnlyAvailable: (v: boolean) => void
  apply: <T extends CardMovie>(items: T[]) => T[]
}

const FilterContext = createContext<FilterValue | null>(null)
const KEY = 'nstream.onlyAvailable'

function readInitial(): boolean {
  try {
    return localStorage.getItem(KEY) === '1'
  } catch {
    return false
  }
}

export function FilterProvider({ children }: { children: ReactNode }) {
  const [onlyAvailable, set] = useState(readInitial)
  const setOnlyAvailable = (v: boolean) => {
    set(v)
    try {
      localStorage.setItem(KEY, v ? '1' : '0')
    } catch {
      /* storage unavailable — keep in-memory value */
    }
  }
  const apply = <T extends CardMovie>(items: T[]): T[] => items.filter((i) => passesAvailability(i, onlyAvailable))
  return <FilterContext.Provider value={{ onlyAvailable, setOnlyAvailable, apply }}>{children}</FilterContext.Provider>
}

export function useFilter(): FilterValue {
  const v = useContext(FilterContext)
  if (!v) throw new Error('useFilter outside FilterProvider')
  return v
}
