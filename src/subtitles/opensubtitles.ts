import type { Readable } from 'node:stream'
import type { StreamableFile } from '../torrent/engine.ts'

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

const BASE = 'https://api.opensubtitles.com/api/v1'
const USER_AGENT = 'nStream v1.0'
const CHUNK = 64 * 1024

export class SubtitleProviderError extends Error {
  readonly code: 'not_configured' | 'auth' | 'quota' | 'failed'
  constructor(code: SubtitleProviderError['code'], message: string) {
    super(message)
    this.code = code
  }
}

export interface SubtitleQuery {
  /** The movie's (or the episode's show's) IMDb id, "tt…". */
  imdbId: string | null
  /** OpenSubtitles hash of the exact video file. */
  moviehash: string | null
  /** Episodes: the show is `imdbId`, plus season/episode. */
  episode?: { season: number; number: number } | null
  /** Fallback when no IMDb id is known. */
  query?: string
  languages: string[]
}

export interface SubtitleCandidate {
  fileId: number
  release: string
  language: string
  downloads: number
  hashMatch: boolean
  hearingImpaired: boolean
  machineTranslated: boolean
  trusted: boolean
  fps: number | null
  fileName: string | null
}

interface RawSubtitle {
  attributes?: {
    language?: string
    release?: string
    download_count?: number
    moviehash_match?: boolean
    hearing_impaired?: boolean
    ai_translated?: boolean
    machine_translated?: boolean
    from_trusted?: boolean
    fps?: number
    files?: { file_id: number; file_name?: string }[]
  }
}

export interface OpenSubtitlesOptions {
  getApiKey: () => string | null
  /** Optional account: higher daily download quota than anonymous. */
  getCredentials?: () => Promise<{ user: string; pass: string } | null>
  fetch?: FetchLike
}

/** OpenSubtitles.com REST API: search by file hash / IMDb id, download as SRT. */
export class OpenSubtitlesClient {
  private readonly opts: OpenSubtitlesOptions
  private readonly fetchFn: FetchLike
  private token: { value: string; base: string; key: string } | null = null

  constructor(opts: OpenSubtitlesOptions) {
    this.opts = opts
    this.fetchFn = opts.fetch ?? ((i, init) => fetch(i, init))
  }

  configured(): boolean {
    return Boolean(this.opts.getApiKey())
  }

  async search(q: SubtitleQuery): Promise<SubtitleCandidate[]> {
    const params: Record<string, string> = { languages: q.languages.join(',') }
    const imdb = q.imdbId?.replace(/^tt0*/i, '')
    if (q.episode && imdb) {
      params.parent_imdb_id = imdb
      params.season_number = String(q.episode.season)
      params.episode_number = String(q.episode.number)
    } else if (imdb) {
      params.imdb_id = imdb
    } else if (q.query) {
      params.query = q.query.toLowerCase()
    }
    if (q.moviehash) params.moviehash = q.moviehash
    // The API redirects unless parameters are sorted and lower-case.
    const qs = Object.keys(params).sort().map((k) => `${k}=${encodeURIComponent(params[k]).toLowerCase()}`).join('&')
    const res = await this.call('GET', `/subtitles?${qs}`)
    const data = (await res.json()) as { data?: RawSubtitle[] }
    const out: SubtitleCandidate[] = []
    for (const d of data.data ?? []) {
      const a = d.attributes ?? {}
      const file = a.files?.[0]
      if (!file) continue
      out.push({
        fileId: file.file_id,
        release: a.release ?? file.file_name ?? '',
        language: a.language ?? '',
        downloads: a.download_count ?? 0,
        hashMatch: a.moviehash_match === true,
        hearingImpaired: a.hearing_impaired === true,
        machineTranslated: a.machine_translated === true || a.ai_translated === true,
        trusted: a.from_trusted === true,
        fps: a.fps ?? null,
        fileName: file.file_name ?? null,
      })
    }
    return out
  }

  /** Subtitle text (SRT), decoded to a JS string. */
  async download(fileId: number): Promise<string> {
    const res = await this.call('POST', '/download', { file_id: fileId, sub_format: 'srt' }, true)
    const info = (await res.json()) as { link?: string; remaining?: number; message?: string }
    if (!info.link) throw new SubtitleProviderError('quota', info.message ?? 'OpenSubtitles returned no download link')
    const file = await this.fetchFn(info.link, { headers: { 'user-agent': USER_AGENT } })
    if (!file.ok) throw new SubtitleProviderError('failed', `Subtitle download failed: HTTP ${file.status}`)
    return decodeSubtitle(Buffer.from(await file.arrayBuffer()))
  }

  private async call(method: 'GET' | 'POST', path: string, body?: unknown, wantAuth = false, retried = false): Promise<Response> {
    const key = this.opts.getApiKey()
    if (!key) throw new SubtitleProviderError('not_configured', 'No OpenSubtitles API key configured (Settings)')
    const auth = wantAuth ? await this.login(key) : null
    const headers: Record<string, string> = { 'api-key': key, 'user-agent': USER_AGENT, accept: 'application/json' }
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (auth) headers.authorization = `Bearer ${auth.value}`
    const base = auth ? `https://${auth.base}/api/v1` : BASE
    const res = await this.fetchFn(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    if (res.ok) return res
    const text = await res.text().catch(() => '')
    let message = text.slice(0, 200)
    try {
      message = (JSON.parse(text) as { message?: string; errors?: string[] }).message ?? (JSON.parse(text) as { errors?: string[] }).errors?.join(', ') ?? message
    } catch {
      /* not JSON */
    }
    if (res.status === 401 && auth && !retried) {
      this.token = null
      return this.call(method, path, body, wantAuth, true)
    }
    if (res.status === 401 || res.status === 403) throw new SubtitleProviderError('auth', `OpenSubtitles rejected the API key or login: ${message}`)
    if (res.status === 406 || res.status === 429) throw new SubtitleProviderError('quota', `OpenSubtitles download limit reached: ${message}`)
    throw new SubtitleProviderError('failed', `OpenSubtitles HTTP ${res.status}: ${message}`)
  }

  private async login(key: string): Promise<{ value: string; base: string } | null> {
    if (this.token && this.token.key === key) return this.token
    const creds = await this.opts.getCredentials?.()
    if (!creds) return null
    const res = await this.fetchFn(`${BASE}/login`, {
      method: 'POST',
      headers: { 'api-key': key, 'user-agent': USER_AGENT, accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ username: creds.user, password: creds.pass }),
    })
    if (!res.ok) throw new SubtitleProviderError('auth', `OpenSubtitles login failed (HTTP ${res.status})`)
    const data = (await res.json()) as { token?: string; base_url?: string }
    if (!data.token) throw new SubtitleProviderError('auth', 'OpenSubtitles login returned no token')
    this.token = { value: data.token, base: data.base_url || 'api.opensubtitles.com', key }
    return this.token
  }
}

/** UTF-8 (with or without BOM / UTF-16 BOM), else Windows-1250 — the usual encoding of Hungarian SRTs. */
export function decodeSubtitle(buf: Buffer): string {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf)
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^﻿/, '')
  } catch {
    return new TextDecoder('windows-1250').decode(buf)
  }
}

/** OpenSubtitles hash: file size + the 64-bit little-endian word sums of the first and last 64 KiB. */
export async function movieHash(file: StreamableFile): Promise<string | null> {
  if (file.length < CHUNK * 2) return null
  const [head, tail] = await Promise.all([
    readAll(file.createReadStream({ start: 0, end: CHUNK - 1 })),
    readAll(file.createReadStream({ start: file.length - CHUNK, end: file.length - 1 })),
  ])
  return movieHashOf(file.length, head, tail)
}

export function movieHashOf(size: number, head: Buffer, tail: Buffer): string {
  const MASK = (1n << 64n) - 1n
  let h = BigInt(size)
  for (const b of [head, tail]) for (let i = 0; i + 8 <= b.length; i += 8) h = (h + b.readBigUInt64LE(i)) & MASK
  return h.toString(16).padStart(16, '0')
}

async function readAll(stream: Readable): Promise<Buffer> {
  const parts: Buffer[] = []
  for await (const c of stream) parts.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array))
  return Buffer.concat(parts)
}
