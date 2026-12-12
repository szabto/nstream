import { apiUrl } from './apiBase.ts'
import { clientIdentity } from './clientId.ts'
import type { CardMovie, GenreTile, GridPage, HomePage, Row } from '../../src/api/browse.ts'
import type { ReleasesPayload } from '../../src/api/movies.ts'
import type { TorrentsPayload } from '../../src/api/torrents.ts'
import type { DownloadRowPayload } from '../../src/api/downloads.ts'
import type { DownloadBadge, DownloadInfo, DownloadState } from '../../src/playback/downloads.ts'
import type { Availability } from '../../src/library/availability.ts'
import type { Progress } from '../../src/library/progress.ts'
import type { ActiveSession, LiveTorrent, PlaybackStatus, SeedingTorrent, SessionInfo, StartRequest } from '../../src/playback/manager.ts'
import type { StorageMode, StorageStats } from '../../src/torrent/engine.ts'
import type { WindowInfo } from '../../src/torrent/rolling.ts'
import type { Settings } from '../../src/settings/settings.ts'
import type { MovieDetails } from '../../src/tmdb/client.ts'
import type { EpisodeRelease, EpisodeReleasesPayload, EpisodeRow, NextEpisode, SeasonPage, ShowPage } from '../../src/api/shows.ts'
import type { EpisodeProgress } from '../../src/series/progress.ts'
import type { Episode, SeasonDetails, ShowDetails } from '../../src/tmdb/client.ts'

export type { DownloadBadge, DownloadInfo, DownloadRowPayload, DownloadState }
export type { Episode, SeasonDetails, ShowDetails, ShowPage }
export type { EpisodeProgress, EpisodeRelease, EpisodeReleasesPayload, EpisodeRow, NextEpisode, SeasonPage }
export type { GenreTile, GridPage, HomePage, CardMovie, Row, ReleasesPayload, Progress, PlaybackStatus, SessionInfo, Settings, MovieDetails, TorrentsPayload, ActiveSession, LiveTorrent, SeedingTorrent, StorageMode, StorageStats, WindowInfo, Availability }
export type { Release } from '../../src/ncore/types.ts'
export type { ReleaseGroup } from '../../src/ncore/ranking.ts'
export type { AudioTrack, SubtitleTrack } from '../../src/transcode/probe.ts'
export type { RankedCandidate as SubtitleCandidate } from '../../src/subtitles/service.ts'
import type { RankedCandidate } from '../../src/subtitles/service.ts'
import type { SubtitleTrack as SubTrack } from '../../src/transcode/probe.ts'
export type { MediaSummary, OutputSummary, ReleaseSummary } from '../../src/playback/summary.ts'
export type { Encoder } from '../../src/transcode/encoders.ts'

export interface MoviePage {
  movie: MovieDetails
  releases: ReleasesPayload
  progress: Progress | null
  availability: Availability | null
  download: DownloadBadge | null
  imdb: { rating: number; votes: number } | null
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
  availability: (items: { kind: 'movie' | 'show'; id: number }[]) =>
    request<{ known: Record<string, { available: boolean; bestSeeders: number; checkedAt: number }>; pending: number }>('POST', '/api/availability', { items }),
  subtitleSearch: (sessionId: string) => request<{ configured: boolean; results: RankedCandidate[] }>('GET', `/api/sessions/${sessionId}/subtitles/search`),
  downloadSubtitle: (sessionId: string, c: Pick<RankedCandidate, 'fileId' | 'release' | 'language' | 'hashMatch'>) =>
    request<{ track: SubTrack; subtitles: SubTrack[] }>('POST', `/api/sessions/${sessionId}/subtitles`, { fileId: c.fileId, release: c.release, language: c.language, hashMatch: c.hashMatch }),
  removeSubtitle: (sessionId: string, trackId: string) => request<{ subtitles: SubTrack[] }>('DELETE', `/api/sessions/${sessionId}/subtitles/${trackId}`),
  saveOpenSubtitles: (body: { apiKey: string | null; user?: string | null; pass?: string | null }) => request<{ ok: true }>('PUT', '/api/settings/opensubtitles', body),
  home: (offset = 0) => request<HomePage>('GET', `/api/browse/home?offset=${offset}`),
  grid: (kind: string, id: string, page: number) => request<GridPage>('GET', `/api/browse/grid/${encodeURIComponent(kind)}/${encodeURIComponent(id)}?page=${page}`),
  genres: () => request<{ movie: GenreTile[]; tv: GenreTile[] }>('GET', '/api/browse/genres'),
  trailer: (id: number, kind: 'movie' | 'show' = 'movie') => request<{ key: string | null }>('GET', `/api/browse/trailer/${id}${kind === 'show' ? '?kind=show' : ''}`),
  show: (id: number) => request<ShowPage>('GET', `/api/shows/${id}`),
  season: (id: number, n: number) => request<SeasonPage>('GET', `/api/shows/${id}/season/${n}`),
  episodeReleases: (id: number, s: number, e: number) => request<EpisodeReleasesPayload>('GET', `/api/shows/${id}/episode/${s}/${e}/releases`),
  nextEpisode: (id: number, s: number, e: number, torrentId: string) => request<{ next: NextEpisode | null }>('GET', `/api/shows/${id}/episode/${s}/${e}/next?torrent=${encodeURIComponent(torrentId)}`),
  setEpisodeWatched: (id: number, s: number, e: number, watched: boolean) => request<EpisodeProgress>('POST', `/api/shows/${id}/episode/${s}/${e}/watched`, { watched }),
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
  downloads: () => request<DownloadRowPayload[]>('GET', '/api/downloads'),
  /** 409 `exists`; 507 `cache_full` (message says how much space is free). */
  addDownload: (tmdbId: number, torrentId: string) => request<DownloadInfo>('POST', '/api/downloads', { tmdbId, torrentId }),
  pauseDownload: (torrentId: string) => request<{ ok: true }>('POST', `/api/downloads/${encodeURIComponent(torrentId)}/pause`),
  resumeDownload: (torrentId: string) => request<{ ok: true }>('POST', `/api/downloads/${encodeURIComponent(torrentId)}/resume`),
  /** `files`: delete the downloaded files too (409 `active` while someone watches it). */
  removeDownload: (torrentId: string, files: boolean) =>
    request<{ ok: true }>('DELETE', `/api/downloads/${encodeURIComponent(torrentId)}?files=${files}`),
}
