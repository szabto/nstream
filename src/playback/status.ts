import type { ReleaseService } from '../library/releases.ts'
import type { StorageStats } from '../torrent/engine.ts'
import type { WindowInfo } from '../torrent/rolling.ts'
import type { MediaInfo, SubtitleTrack } from '../transcode/probe.ts'
import type { PlaybackMode } from '../transcode/modes.ts'
import type { HlsSession } from '../transcode/hlsSession.ts'
import type { CacheIndex } from './cacheIndex.ts'
import { SEED_USER } from './torrentPool.ts'
import type { PoolEntry, TorrentPool } from './torrentPool.ts'

/**
 * Read-only views of the playback state for the Torrents page (sessions, live torrents, seeding).
 * None of them may refresh a session's idle timer.
 */

export type HlsLike = Pick<HlsSession, 'playlist' | 'segmentAt' | 'prewarm' | 'getSegment' | 'subtitleVtt' | 'status' | 'stop'>

/** One playback session as the manager keeps it. */
export interface LiveSession {
  id: string
  clientId: string
  clientName: string
  tmdbId: number
  torrentId: string
  /** The torrent file this session plays (a movie's video file, or one episode of a pack). */
  fileIndex: number
  /** The episode it plays (null: a movie). */
  episode: { season: number; number: number } | null
  /** The shared open torrent (its `torrent` is replaced in place on a mode switch). */
  entry: PoolEntry
  info: MediaInfo | null
  subtitles: SubtitleTrack[]
  hls: HlsLike | null
  /** Chosen playback mode; null until probed. Transcodes count against `maxTranscodes`. */
  mode: PlaybackMode | null
  lastSeen: number
  /** Movie time this session's rolling window is centred on (null until known). */
  playhead: number | null
  /** Segment start times of a remux session (null: fixed SEGMENT_SECONDS segments). */
  segmentStarts: number[] | null
}

/** One live playback session (Torrents page card). */
export interface ActiveSession {
  sessionId: string
  clientName: string
  tmdbId: number
  torrentId: string
  fileIndex: number
  episode: { season: number; number: number } | null
  /** Null while the start is still probing. */
  mode: PlaybackMode | null
  /** Last known playhead (s). */
  position: number
  duration: number
  encoding: boolean
  paused: boolean
  segmentsDone: number
  /** This session's rolling window (null in full mode / before a position is known). */
  window: WindowInfo | null
}

/** An open torrent that at least one session is playing, with live stats. */
export interface LiveTorrent {
  torrentId: string
  tmdbId: number | null
  name: string | null
  sizeBytes: number
  peers: number
  downloadSpeed: number
  uploadSpeed: number
  progress: number
  downloaded: number
  uploaded: number
  pieceMap: number[]
  lifetimeDownloaded: number
  lifetimeUploaded: number
  ratio: number
  /** Media duration (s) once probed; 0 before. */
  durationSec: number
  storage: StorageStats
  /** Keeps seeding after the sessions end (full mode). */
  seeding: boolean
  /** Sessions playing it. */
  viewers: number
}

export interface SeedingTorrent {
  torrentId: string
  tmdbId: number | null
  name: string | null
  sizeBytes: number
  progress: number
  peers: number
  downloadSpeed: number
  uploadSpeed: number
  lifetimeDownloaded: number
  lifetimeUploaded: number
  ratio: number
  /** Some session is playing it as well. */
  active: boolean
}

/** Every live session, oldest first. */
export function sessionRows(live: Iterable<LiveSession>): ActiveSession[] {
  return [...live].map((s) => {
    const h = s.hls?.status()
    return {
      sessionId: s.id,
      clientName: s.clientName,
      tmdbId: s.tmdbId,
      torrentId: s.torrentId,
      fileIndex: s.fileIndex,
      episode: s.episode,
      mode: s.mode,
      position: s.playhead ?? 0,
      duration: s.info?.duration ?? 0,
      encoding: h?.encoding ?? false,
      paused: h?.paused ?? false,
      segmentsDone: h?.segmentsDone ?? 0,
      window: s.entry.torrent.windowInfo(s.id),
    }
  })
}

/** Live stats of every torrent some session plays, with its viewer count. */
export function liveTorrentRows(live: Iterable<LiveSession>, pool: TorrentPool, releases: Pick<ReleaseService, 'find'>): LiveTorrent[] {
  const viewers = new Map<string, LiveSession[]>()
  for (const s of live) viewers.set(s.torrentId, [...(viewers.get(s.torrentId) ?? []), s])
  return [...viewers].map(([torrentId, sessions]) => {
    const first = sessions[0]
    const t = first.entry.torrent.stats()
    // See TorrentPool.flush(): lifetime accounting uses wire-level `received`, not disk-verified `downloaded`.
    const { downloaded: lifetimeDownloaded, uploaded: lifetimeUploaded } = pool.lifetime(torrentId)
    return {
      torrentId,
      // An episode session's tmdbId is a TV id — never hand it out as a movie id.
      tmdbId: first.episode ? null : first.tmdbId,
      name: releases.find(torrentId)?.release.name ?? null,
      sizeBytes: first.entry.torrent.video.length,
      peers: t.peers,
      downloadSpeed: t.downloadSpeed,
      uploadSpeed: t.uploadSpeed,
      progress: t.progress,
      downloaded: t.downloaded,
      uploaded: t.uploaded,
      pieceMap: t.pieceMap,
      lifetimeDownloaded,
      lifetimeUploaded,
      ratio: lifetimeUploaded / Math.max(lifetimeDownloaded, 1),
      durationSec: sessions.find((s) => s.info)?.info?.duration ?? 0,
      storage: t.storage,
      seeding: pool.hasUser(torrentId, SEED_USER),
      viewers: sessions.length,
    }
  })
}

/** Open torrents kept open to seed. */
export function seedingEntries(pool: TorrentPool): PoolEntry[] {
  return pool.openEntries().filter((e) => pool.hasUser(e.torrentId, SEED_USER))
}

export function seedingRows(pool: TorrentPool, cache: Pick<CacheIndex, 'all'>, playing: Set<string>): SeedingTorrent[] {
  const rows = new Map(cache.all().map((e) => [e.torrentId, e]))
  return seedingEntries(pool).map(({ torrentId, torrent: t }) => {
    const s = t.stats()
    const life = pool.lifetime(torrentId)
    const row = rows.get(torrentId)
    return {
      torrentId,
      tmdbId: row?.tmdbId ?? null,
      name: row?.name ?? null,
      sizeBytes: t.video.length,
      progress: s.progress,
      peers: s.peers,
      downloadSpeed: s.downloadSpeed,
      uploadSpeed: s.uploadSpeed,
      lifetimeDownloaded: life.downloaded,
      lifetimeUploaded: life.uploaded,
      ratio: life.uploaded / Math.max(life.downloaded, 1),
      active: playing.has(torrentId),
    }
  })
}
