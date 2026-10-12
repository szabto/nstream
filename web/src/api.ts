import { apiUrl } from './apiBase.ts'
import { clientIdentity } from './clientId.ts'
import type { CardMovie, Row } from '../../src/api/browse.ts'
import type { ReleasesPayload } from '../../src/api/movies.ts'
import type { TorrentsPayload } from '../../src/api/torrents.ts'
import type { Availability } from '../../src/library/availability.ts'
import type { Progress } from '../../src/library/progress.ts'
import type { ActiveSession, LiveTorrent, PlaybackStatus, SeedingTorrent, SessionInfo, StartRequest } from '../../src/playback/manager.ts'
import type { StorageMode, StorageStats } from '../../src/torrent/engine.ts'
import type { WindowInfo } from '../../src/torrent/rolling.ts'
import type { Settings } from '../../src/settings/settings.ts'
import type { MovieDetails } from '../../src/tmdb/client.ts'

export type { CardMovie, Row, ReleasesPayload, Progress, PlaybackStatus, SessionInfo, Settings, MovieDetails, TorrentsPayload, ActiveSession, LiveTorrent, SeedingTorrent, StorageMode, StorageStats, WindowInfo, Availability }
export type { Release } from '../../src/ncore/types.ts'
export type { ReleaseGroup } from '../../src/ncore/ranking.ts'
export type { AudioTrack, SubtitleTrack } from '../../src/transcode/probe.ts'
export type { MediaSummary, OutputSummary, ReleaseSummary } from '../../src/playback/summary.ts'
export type { Encoder } from '../../src/transcode/encoders.ts'

export interface MoviePage {
  movie: MovieDetails
  releases: ReleasesPayload
  progress: Progress | null
  availability: Availability | null
}

export class ApiError extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

const AUTH_CODES = new Set(['ncore_auth', 'tmdb_auth', 'not_configured'])

async function request<T>(method: string, path: string, body?: unknown, keepalive = false): Promise<T> {
  const res = await fetch(apiUrl(path), {
    method,
    keepalive,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new ApiError(res.status, data.error ?? 'error', data.message ?? res.statusText)
    if (AUTH_CODES.has(err.code)) window.dispatchEvent(new CustomEvent('auth-required'))
    throw err
  }
  return data as T
}

export const api = {
  status: () => request<{ configured: boolean; ncoreUser: string | null }>('GET', '/api/status'),
  setup: (body: { ncoreUser: string; ncorePass: string; tmdbKey: string; lang: 'hu' | 'en' }) => request<{ ok: true }>('POST', '/api/setup', body),
  settings: () => request<Settings>('GET', '/api/settings'),
  saveSettings: (patch: Partial<Settings>) => request<Settings>('PUT', '/api/settings', patch),
  logout: () => request<{ ok: true }>('POST', '/api/logout'),
  clearCache: () => request<{ removed: string[] }>('POST', '/api/cache/clear'),
  home: () => request<{ hero: CardMovie | null; rows: Row[] }>('GET', '/api/browse/home'),
  search: (q: string) => request<{ results: CardMovie[]; recent: string[] }>('GET', `/api/search?q=${encodeURIComponent(q)}`),
  recordSearch: (q: string) => request<{ ok: true }>('POST', '/api/search/history', { q }),
  movie: (id: number) => request<MoviePage>('GET', `/api/movies/${id}`),
  refreshReleases: (id: number) => request<ReleasesPayload>('GET', `/api/movies/${id}/releases`),
  setWatched: (id: number, watched: boolean) => request<Progress>('POST', `/api/movies/${id}/watched`, { watched }),
  /** Sends this client's id/name: the server replaces only this client's previous session. */
  startSession: (req: Omit<StartRequest, 'clientId' | 'clientName'>) => request<SessionInfo>('POST', '/api/sessions', { ...req, ...clientIdentity() }),
  sessionStatus: (id: string) => request<PlaybackStatus>('GET', `/api/sessions/${id}/status`),
  /** `keepalive`: the final report on leaving the player, so it survives page teardown. */
  reportProgress: (id: string, position: number, duration: number, keepalive = false) =>
    request<{ ok: true }>('POST', `/api/sessions/${id}/progress`, { position, duration }, keepalive),
  endSession: (id: string) => {
    void fetch(apiUrl(`/api/sessions/${id}`), { method: 'DELETE', keepalive: true }).catch(() => {})
  },
  torrents: () => request<TorrentsPayload>('GET', '/api/torrents'),
  deleteTorrent: (torrentId: string) => request<{ ok: true }>('DELETE', `/api/torrents/${encodeURIComponent(torrentId)}`),
  setSeeding: (torrentId: string, enabled: boolean) =>
    request<{ ok: true }>('POST', `/api/torrents/${encodeURIComponent(torrentId)}/seeding`, { enabled }),
}
