import { it, expect, describe, beforeEach, afterEach } from 'vitest'
import { apiUrl, getApiBase, isTizen, setApiBase } from '../../web/src/apiBase.ts'

interface Extras {
  window?: unknown
  localStorage?: unknown
}

function fakeStorage() {
  const m = new Map<string, string>()
  return {
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    setItem: (k: string, v: string) => { m.set(k, v) },
    removeItem: (k: string) => { m.delete(k) },
    clear: () => m.clear(),
  }
}

const g = globalThis as unknown as Extras
let savedWindow: unknown
let savedStorage: unknown

beforeEach(() => {
  savedWindow = g.window
  savedStorage = g.localStorage
  g.localStorage = fakeStorage()
  g.window = undefined
})

afterEach(() => {
  g.window = savedWindow
  g.localStorage = savedStorage
})

describe('isTizen', () => {
  it('is false when there is no window', () => {
    expect(isTizen()).toBe(false)
  })

  it('is false when window exists but has no tizen global', () => {
    g.window = {}
    expect(isTizen()).toBe(false)
  })

  it('is true when window.tizen is defined', () => {
    g.window = { tizen: {} }
    expect(isTizen()).toBe(true)
  })
})

describe('getApiBase', () => {
  it('is "" when not running under Tizen, even if localStorage has a value', () => {
    ;(g.localStorage as ReturnType<typeof fakeStorage>).setItem('nstream.apiBase', 'http://10.0.0.5:8090')
    expect(getApiBase()).toBe('')
  })

  it('is "" on Tizen when nothing was saved', () => {
    g.window = { tizen: {} }
    expect(getApiBase()).toBe('')
  })
})

describe('setApiBase normalisation', () => {
  it('trims whitespace, strips a trailing slash, and adds http:// when no scheme is given', () => {
    g.window = { tizen: {} }
    setApiBase('  10.1.1.209:8090/  ')
    expect(getApiBase()).toBe('http://10.1.1.209:8090')
  })

  it('keeps an explicit scheme as-is', () => {
    g.window = { tizen: {} }
    setApiBase('https://example.com/')
    expect(getApiBase()).toBe('https://example.com')
  })

  it('strips multiple trailing slashes', () => {
    g.window = { tizen: {} }
    setApiBase('http://10.1.1.209:8090///')
    expect(getApiBase()).toBe('http://10.1.1.209:8090')
  })

  it('does nothing when not running under Tizen (no window.tizen)', () => {
    setApiBase('10.1.1.209:8090')
    expect(getApiBase()).toBe('')
  })
})

describe('apiUrl', () => {
  it('prefixes the path with the saved base on Tizen', () => {
    g.window = { tizen: {} }
    setApiBase('http://10.1.1.209:8090')
    expect(apiUrl('/api/health')).toBe('http://10.1.1.209:8090/api/health')
  })

  it('returns the bare path when there is no base (browser build)', () => {
    expect(apiUrl('/api/health')).toBe('/api/health')
  })
})
