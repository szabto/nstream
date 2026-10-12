import { isTizen } from './apiBase.ts'

/**
 * Who is watching: every browser profile / TV app has its own random id (so starting playback
 * replaces only this client's previous session on the server) and a display name for the
 * Torrents page.
 */

const KEY = 'nstream.clientId'

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem'>
type RandomSource = Pick<Crypto, 'getRandomValues'>

/** RFC 4122 v4 id. `crypto.randomUUID` needs a secure context — a plain-http LAN page isn't one. */
export function randomId(source: RandomSource = crypto): string {
  const b = source.getRandomValues(new Uint8Array(16))
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

/** Used when storage is unavailable (private mode, denied): stable for this page load at least. */
let fallbackId: string | null = null

function defaultStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

export function getClientId(storage: Storage | null = defaultStorage()): string {
  try {
    const saved = storage?.getItem(KEY)
    if (saved) return saved
  } catch {
    /* unreadable storage: fall through */
  }
  const id = fallbackId ?? randomId()
  try {
    storage?.setItem(KEY, id)
  } catch {
    /* not persisted: this page load keeps the in-memory id */
  }
  fallbackId = id
  return id
}

const BROWSERS: [RegExp, string][] = [
  [/Edg(e|A|iOS)?\//, 'Edge'],
  [/OPR\/|Opera/, 'Opera'],
  [/Firefox\/|FxiOS\//, 'Firefox'],
  [/SamsungBrowser\//, 'Samsung Internet'],
  [/Chrome\/|CriOS\//, 'Chrome'],
  [/Safari\//, 'Safari'],
]

const SYSTEMS: [RegExp, string][] = [
  [/iPhone/, 'iPhone'],
  [/iPad/, 'iPad'],
  [/Android/, 'Android'],
  [/CrOS/, 'ChromeOS'],
  [/Mac OS X|Macintosh/, 'Mac'],
  [/Windows/, 'Windows'],
  [/Linux|X11/, 'Linux'],
]

/** "Samsung TV" for the Tizen app, else "<Browser> on <OS>" ("Chrome on Mac"). */
export function clientName(ua: string, tizen: boolean): string {
  if (tizen || /Tizen|SMART-TV/i.test(ua)) return 'Samsung TV'
  const browser = BROWSERS.find(([re]) => re.test(ua))?.[1] ?? 'Browser'
  const os = SYSTEMS.find(([re]) => re.test(ua))?.[1]
  return os && browser !== 'Browser' ? `${browser} on ${os}` : browser
}

/** Identity sent with every session start. */
export function clientIdentity(): { clientId: string; clientName: string } {
  return { clientId: getClientId(), clientName: clientName(typeof navigator === 'undefined' ? '' : navigator.userAgent, isTizen()) }
}
