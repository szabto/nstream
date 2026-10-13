import { NcoreAuthError } from '../errors.ts'
import { NCORE_MOVIE_CATEGORIES } from './types.ts'
import type { NcoreResult } from './types.ts'

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export interface NcoreCredentials {
  user: string
  pass: string
}

export interface NcoreClientOptions {
  baseUrl?: string
  fetch?: FetchLike
  loadCookies: () => string | null
  saveCookies: (cookies: string) => void
  getCredentials: () => Promise<NcoreCredentials | null>
}

interface RawResponse {
  status: number
  location: string
  contentType: string
  body: Buffer
}

function parseCookieHeader(header: string): Map<string, string> {
  const jar = new Map<string, string>()
  for (const part of header.split(';')) {
    const i = part.indexOf('=')
    if (i > 0) jar.set(part.slice(0, i).trim(), part.slice(i + 1).trim())
  }
  return jar
}

function serializeCookies(jar: Map<string, string>): string {
  return [...jar].map(([k, v]) => `${k}=${v}`).join('; ')
}

export class NcoreClient {
  private readonly baseUrl: string
  private readonly fetchFn: FetchLike
  private readonly opts: NcoreClientOptions
  private readonly jar: Map<string, string>

  constructor(opts: NcoreClientOptions) {
    this.opts = opts
    this.baseUrl = opts.baseUrl ?? 'https://ncore.pro'
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init))
    this.jar = parseCookieHeader(opts.loadCookies() ?? '')
  }

  async login(user: string, pass: string): Promise<void> {
    this.jar.clear()
    const body = new URLSearchParams({ set_lang: 'hu', submitted: '1', nev: user, pass, ne_leptessen_ki: '1' })
    const res = await this.request('/login.php', {
      method: 'POST',
      body: body.toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    })
    const redirected = res.status >= 300 && res.status < 400
    if (!redirected || res.location.includes('login.php')) throw new NcoreAuthError()
    this.opts.saveCookies(serializeCookies(this.jar))
  }

  async search(query: string, by: 'imdb' | 'name', categories: readonly string[] = NCORE_MOVIE_CATEGORIES): Promise<NcoreResult[]> {
    const params = new URLSearchParams({
      mire: query,
      miben: by,
      tipus: 'kivalasztottak_kozott',
      kivalasztott_tipus: categories.join(','),
      jsons: 'true',
    })
    const res = await this.authed(`/torrents.php?${params}`)
    let data: unknown
    try {
      data = JSON.parse(res.body.toString('utf8'))
    } catch {
      return []
    }
    const results = (data as { results?: unknown }).results
    return Array.isArray(results) ? (results as NcoreResult[]) : []
  }

  async downloadTorrent(downloadUrl: string): Promise<Buffer> {
    const url = new URL(downloadUrl)
    if (url.host !== new URL(this.baseUrl).host) throw new Error('Refusing to download a torrent from a non-nCore host')
    const res = await this.authed(url.pathname + url.search)
    if (res.body[0] !== 0x64) throw new Error('nCore did not return a torrent file')
    return res.body
  }

  private isLoginResponse(res: RawResponse): boolean {
    if (res.status >= 300 && res.status < 400) return res.location.includes('login.php')
    if (!res.contentType.includes('text/html')) return false
    const text = res.body.toString('utf8')
    return text.includes('name="nev"') && text.includes('login.php')
  }

  private async authed(path: string): Promise<RawResponse> {
    let res = await this.request(path)
    if (this.isLoginResponse(res)) {
      const creds = await this.opts.getCredentials()
      if (!creds) throw new NcoreAuthError('No stored nCore credentials')
      await this.login(creds.user, creds.pass)
      res = await this.request(path)
      if (this.isLoginResponse(res)) throw new NcoreAuthError('nCore session could not be restored')
    }
    if (res.status >= 400) throw new Error(`nCore request failed: HTTP ${res.status}`)
    return res
  }

  private async request(path: string, init: RequestInit = {}): Promise<RawResponse> {
    const headers = new Headers(init.headers)
    if (this.jar.size > 0) headers.set('cookie', serializeCookies(this.jar))
    headers.set('user-agent', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ncore-streamer')
    const res = await this.fetchFn(this.baseUrl + path, { ...init, headers, redirect: 'manual' })
    const setCookies = res.headers.getSetCookie()
    for (const sc of setCookies) {
      const pair = sc.split(';')[0]
      const i = pair.indexOf('=')
      if (i <= 0) continue
      const name = pair.slice(0, i).trim()
      const value = pair.slice(i + 1).trim()
      if (value === '' || value === 'deleted') this.jar.delete(name)
      else this.jar.set(name, value)
    }
    if (setCookies.length > 0) this.opts.saveCookies(serializeCookies(this.jar))
    return {
      status: res.status,
      location: res.headers.get('location') ?? '',
      contentType: res.headers.get('content-type') ?? '',
      body: Buffer.from(await res.arrayBuffer()),
    }
  }
}
