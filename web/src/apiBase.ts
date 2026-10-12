const KEY = 'nstream.apiBase'

type TizenWindow = Window & { tizen?: unknown }

export function isTizen(): boolean {
  return typeof window !== 'undefined' && (window as TizenWindow).tizen !== undefined
}

function normalize(url: string): string {
  let v = url.trim().replace(/\/+$/, '')
  if (v && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(v)) v = `http://${v}`
  return v
}

export function getApiBase(): string {
  if (!isTizen()) return ''
  try {
    return localStorage.getItem(KEY) ?? ''
  } catch {
    return ''
  }
}

export function setApiBase(url: string): void {
  if (!isTizen()) return
  try {
    localStorage.setItem(KEY, normalize(url))
  } catch {
    /* storage unavailable — base won't persist across launches, but still usable this session */
  }
}

export function apiUrl(path: string): string {
  return getApiBase() + path
}
