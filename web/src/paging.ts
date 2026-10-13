import { useCallback, useEffect, useRef, useState } from 'react'

export interface Paging<T> {
  items: T[]
  /** Offset of the next page; null once the server said there is no more. */
  nextOffset: number | null
  done: boolean
}

export interface Page<T> {
  items: T[]
  nextOffset: number | null
}

export function initialPaging<T>(): Paging<T> {
  return { items: [], nextOffset: 0, done: false }
}

/** Appends a page; with `key`, items already shown are skipped (the index can change between requests). */
export function appendPage<T>(s: Paging<T>, page: Page<T>, key?: (item: T) => string): Paging<T> {
  const seen = key ? new Set(s.items.map(key)) : null
  const fresh = seen ? page.items.filter((i) => !seen.has(key!(i))) : page.items
  return { items: [...s.items, ...fresh], nextOffset: page.nextOffset, done: page.nextOffset === null }
}

/**
 * Infinite list: loads the first page, then the next one whenever the returned `sentinel` element
 * scrolls near the viewport. `reset` (e.g. a sort or id) starts over.
 */
export function useInfinite<T>(fetchPage: (offset: number) => Promise<Page<T>>, key: (item: T) => string, reset: unknown) {
  const [state, setState] = useState<Paging<T>>(initialPaging)
  const [error, setError] = useState<string | null>(null)
  const loading = useRef(false)
  const generation = useRef(0)
  const fetchRef = useRef(fetchPage)
  fetchRef.current = fetchPage
  const stateRef = useRef(state)
  stateRef.current = state

  const loadMore = useCallback(() => {
    const s = stateRef.current
    if (loading.current || s.done || s.nextOffset === null) return
    loading.current = true
    const gen = generation.current
    fetchRef.current(s.nextOffset)
      .then((page) => { if (gen === generation.current) setState((cur) => appendPage(cur, page, key)) })
      .catch((e: Error) => { if (gen === generation.current) setError(e.message) })
      .finally(() => { if (gen === generation.current) loading.current = false })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    generation.current++
    loading.current = false
    stateRef.current = initialPaging<T>()
    setState(stateRef.current)
    setError(null)
    loadMore()
  }, [reset, loadMore])

  const observer = useRef<IntersectionObserver | null>(null)
  const sentinel = useCallback((el: HTMLElement | null) => {
    observer.current?.disconnect()
    if (!el) return
    observer.current = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) loadMore() }, { rootMargin: '800px 0px' })
    observer.current.observe(el)
  }, [loadMore])

  // A short first page may not fill the screen: keep loading while the sentinel stays visible.
  useEffect(() => {
    if (!state.done && state.items.length > 0) {
      const t = setTimeout(() => {
        const el = document.querySelector('[data-sentinel]')
        if (el && el.getBoundingClientRect().top < window.innerHeight + 800) loadMore()
      }, 50)
      return () => clearTimeout(t)
    }
  }, [state, loadMore])

  return { items: state.items, done: state.done, error, sentinel }
}
