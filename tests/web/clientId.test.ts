import { describe, it, expect } from 'vitest'
import { clientName, getClientId, randomId } from '../../web/src/clientId.ts'

function fakeStorage(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init))
  return {
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    setItem: (k: string, v: string) => void m.set(k, v),
    map: m,
  }
}

const UA = {
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
  safari: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
  edge: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0',
  firefox: 'Mozilla/5.0 (X11; Linux x86_64; rv:142.0) Gecko/20100101 Firefox/142.0',
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1',
  android: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36',
  tizen: 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 9.0) AppleWebKit/537.36 (KHTML, like Gecko) 120.0.6099.5/9.0 TV Safari/537.36',
}

describe('clientName', () => {
  it('names the TV app "Samsung TV" (by UA or by the Tizen runtime)', () => {
    expect(clientName(UA.tizen, false)).toBe('Samsung TV')
    expect(clientName(UA.mac, true)).toBe('Samsung TV')
  })

  it('names browsers "<Browser> on <OS>"', () => {
    expect(clientName(UA.mac, false)).toBe('Chrome on Mac')
    expect(clientName(UA.safari, false)).toBe('Safari on Mac')
    expect(clientName(UA.edge, false)).toBe('Edge on Windows')
    expect(clientName(UA.firefox, false)).toBe('Firefox on Linux')
    expect(clientName(UA.iphone, false)).toBe('Safari on iPhone')
    expect(clientName(UA.android, false)).toBe('Chrome on Android')
    expect(clientName('curl/8', false)).toBe('Browser')
  })
})

describe('getClientId', () => {
  it('creates a random id once and persists it under nstream.clientId', () => {
    const storage = fakeStorage()
    const id = getClientId(storage)
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(storage.map.get('nstream.clientId')).toBe(id)
    expect(getClientId(storage)).toBe(id)
    expect(getClientId(fakeStorage({ 'nstream.clientId': 'kept' }))).toBe('kept')
  })

  it('without (working) storage, still returns one stable id for this page load', () => {
    const broken = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') } }
    const a = getClientId(broken)
    expect(a).toMatch(/^[0-9a-f-]{36}$/)
    expect(getClientId(broken)).toBe(a)
    expect(getClientId(null)).toBe(a)
  })

  it('randomId works without crypto.randomUUID (plain-http LAN pages are not a secure context)', () => {
    const ids = new Set(Array.from({ length: 50 }, () => randomId({ getRandomValues: <T extends ArrayBufferView>(a: T) => crypto.getRandomValues(a as unknown as Uint8Array) as unknown as T })))
    expect(ids.size).toBe(50)
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })
})
