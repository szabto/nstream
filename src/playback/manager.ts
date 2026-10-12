import crypto from 'node:crypto'
import path from 'node:path'
import { NotFoundError, TranscodeLimitError } from '../errors.ts'
import type { ProgressStore } from '../library/progress.ts'
import type { ReleaseService } from '../library/releases.ts'
import type { NcoreClient } from '../ncore/client.ts'
import type { Lang } from '../ncore/types.ts'
import { srtToVtt } from '../shared/vtt.ts'
import { HEAD_TAIL_BYTES } from '../torrent/engine.ts'
import type { OpenOptions, OpenedTorrent, StorageMode, StorageStats, StreamableFile, TorrentEngine } from '../torrent/engine.ts'
import type { WindowInfo } from '../torrent/rolling.ts'
import { SEGMENT_SECONDS } from '../transcode/ffmpegArgs.ts'
import { HlsSession } from '../transcode/hlsSession.ts'
import type { HlsSessionOptions } from '../transcode/hlsSession.ts'
import { BROWSER_DEFAULT_CAPS, choosePlayback } from '../transcode/modes.ts'
import type { AudioMode, ClientCaps, PlaybackChoice, PlaybackMode } from '../transcode/modes.ts'
import { probe as realProbe } from '../transcode/probe.ts'
import type { AudioTrack, MediaInfo, SubtitleTrack } from '../transcode/probe.ts'
import { planSegments, REMUX_TS_OFFSET } from '../transcode/remuxArgs.ts'
import type { RemuxPlan } from '../transcode/remuxArgs.ts'
import { pickAudio } from '../transcode/tracks.ts'
import { activeEncoder } from '../transcode/encoders.ts'
import type { Encoder } from '../transcode/encoders.ts'
import { diskUsage } from './cacheIndex.ts'
import type { CacheIndex } from './cacheIndex.ts'
import { KeyedQueue } from './keyedQueue.ts'
import { readFileKeyframes } from './keyframes.ts'
import { encodedAheadSec, mediaSummary, releaseSummary } from './summary.ts'
import type { MediaSummary, ReleaseSummary } from './summary.ts'
import { SEED_USER, TorrentPool } from './torrentPool.ts'
import type { PoolEntry } from './torrentPool.ts'

export type { MediaSummary, OutputSummary, ReleaseSummary } from './summary.ts'

export interface StartRequest {
  tmdbId: number
  torrentId: string
  audioIndex?: number | null
  subtitleId?: string | null
  startAt?: number
  /** What the client can play; missing → BROWSER_DEFAULT_CAPS (H.264 + AAC/MP3 over HLS). */
  caps?: ClientCaps
  forceTranscode?: boolean
  /** Per-start override of the default storage mode ("Download & seed this one" = 'full'). */
  storageMode?: StorageMode
  /**
   * The viewer (browser profile / TV app): starting replaces only this client's previous session.
   * Missing (old clients) → 'default', so those keep replacing each other.
   */
  clientId?: string
  /** Display name for the Torrents page ("Samsung TV", "Chrome on Mac"). */
  clientName?: string
}

export interface SessionInfo {
  sessionId: string
  tmdbId: number
  torrentId: string
  duration: number
  audio: AudioTrack[]
  subtitles: SubtitleTrack[]
  audioIndex: number | null
  burnedSubtitleId: string | null
  startAt: number
  /** HLS playlist — always valid (in direct mode it is a not-yet-started remux/transcode fallback). */
  playlistUrl: string
  mode: PlaybackMode
  modeReason: string
  audioMode: AudioMode
  /** Original file over HTTP byte ranges; only in direct mode. */
  directUrl: string | null
  /**
   * Seconds the playlist's media timestamps run ahead of the movie timeline (remux segments carry
   * a constant REMUX_TS_OFFSET; transcode segments none). hls.js hides it; a player that reports
   * raw stream time (possibly AVPlay) subtracts it. Does not apply to `directUrl`.
   */
  hlsTimeOffset: number
  /** This viewer's display name (as the Torrents page shows it). */
  clientName: string
  /** Source file and chosen output (player stats panel). */
  media: MediaSummary
  /** The nCore release as last listed (seeders/leechers from that search); null when unknown. */
  release: ReleaseSummary | null
}

export interface PlaybackStatus {
  sessionId: string
  peers: number
  downloadSpeed: number
  uploadSpeed: number
  progress: number
  encoding: boolean
  paused: boolean
  segmentsDone: number
  lastError: string | null
  /** Seconds of finished HLS segments ahead of the last known playhead; null when unknown (e.g. direct play). */
  encodedAheadSec: number | null
  /** Storage mode and (rolling) memory use of the torrent. */
  storage: Pick<StorageStats, 'mode' | 'memoryBytes' | 'memoryLimitBytes' | 'spilledBytes'>
  /** This session's rolling window (null in full mode / before a position is known). */
  window: WindowInfo | null
}

/** One live playback session (Torrents page card). */
export interface ActiveSession {
  sessionId: string
  clientName: string
  tmdbId: number
  torrentId: string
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

export interface WindowSettings {
  memoryLimitMb?: number
  readAheadSec?: number
  keepBehindSec?: number
  storageMode?: StorageMode
  /** Concurrent transcode sessions allowed (default 3); direct/remux don't count. */
  maxTranscodes?: number
}

export type HlsLike = Pick<HlsSession, 'playlist' | 'segmentAt' | 'prewarm' | 'getSegment' | 'subtitleVtt' | 'status' | 'stop'>

export interface ManagerDeps {
  releases: Pick<ReleaseService, 'downloadUrl' | 'find'>
  ncore: Pick<NcoreClient, 'downloadTorrent'>
  engine: Pick<TorrentEngine, 'open' | 'close'>
  progress: ProgressStore
  cache: CacheIndex
  hlsDir: string
  internalBaseUrl: string
  getSettings: () => { lang: Lang; cacheLimitGb: number } & WindowSettings
  probe?: (input: string) => Promise<MediaInfo>
  /**
   * Video keyframe times (raw container timestamps) from the file's index; null when the file has
   * no usable index (cached). A rejection (e.g. timeout) is transient: not cached, retried next start.
   */
  readKeyframes?: (torrent: OpenedTorrent, info: MediaInfo) => Promise<number[] | null>
  createSession?: (opts: HlsSessionOptions) => HlsLike
  idleMs?: number
  maxHeight?: number
  now?: () => number
  /** Transcode backend (stats only); defaults to the one detected at startup. */
  encoder?: () => Encoder
  /** Background failures (seeding restore). */
  onError?: (msg: string, err: unknown) => void
}

interface Session {
  id: string
  clientId: string
  clientName: string
  tmdbId: number
  torrentId: string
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

const GB = 1024 ** 3
const MB = 1024 ** 2
/** A keyframe index whose plan has longer segments than this is too sparse to remux with. */
const MAX_REMUX_SEGMENT = 20

/** Remux plan on the -start_at_zero timeline, or null when the index is missing or too sparse. */
function remuxPlan(keyframes: number[] | null | undefined, info: MediaInfo): RemuxPlan | null {
  if (!keyframes || keyframes.length === 0) return null
  const kf = keyframes.map((t) => t - info.startTime).filter((t) => t > -0.001).map((t) => Math.max(0, t))
  if (kf.length === 0) return null
  const starts = planSegments(kf, info.duration)
  const longest = Math.max(...starts.map((s, i) => (i + 1 < starts.length ? starts[i + 1] : info.duration) - s))
  return longest > MAX_REMUX_SEGMENT ? null : { starts, firstKeyframe: kf[0] }
}

function externalSubtitleTracks(t: OpenedTorrent): SubtitleTrack[] {
  return t.subtitles
    .filter((s) => /\.(srt|vtt)$/i.test(s.name))
    .map((s) => ({
      id: `ext-${s.index}`,
      index: s.index,
      lang: /[._-](hun|hu|magyar)[._-]/i.test(s.name) ? 'hun' : /[._-](eng|en|english)[._-]/i.test(s.name) ? 'eng' : null,
      codec: s.name.toLowerCase().endsWith('.vtt') ? 'webvtt' : 'subrip',
      title: s.name,
      forced: /forced/i.test(s.name),
      kind: 'text' as const,
      external: true,
    }))
}

const DEFAULT_CLIENT = 'default'

export class PlaybackManager {
  private readonly deps: ManagerDeps
  private readonly probeFn: (input: string) => Promise<MediaInfo>
  private readonly readKeyframes: (torrent: OpenedTorrent, info: MediaInfo) => Promise<number[] | null>
  private readonly createSession: (opts: HlsSessionOptions) => HlsLike
  private readonly now: () => number
  private readonly pool: TorrentPool
  private readonly live = new Map<string, Session>()
  /** clientId → its current session id. */
  private readonly byClient = new Map<string, string>()
  /** Start/end of one client run in order; different clients run concurrently. */
  private readonly clients = new KeyedQueue()

  constructor(deps: ManagerDeps) {
    this.deps = deps
    this.probeFn = deps.probe ?? ((input) => realProbe(input))
    this.readKeyframes = deps.readKeyframes ?? ((t, info) => readFileKeyframes(t.video, info.container))
    this.createSession = deps.createSession ?? ((opts) => new HlsSession(opts))
    this.now = deps.now ?? Date.now
    this.pool = new TorrentPool({
      engine: deps.engine,
      cache: deps.cache,
      openOptions: (mode) => {
        const s = deps.getSettings()
        return { mode, readAheadSec: s.readAheadSec ?? 60, keepBehindSec: s.keepBehindSec ?? 60 }
      },
      memoryTotalBytes: () => (deps.getSettings().memoryLimitMb ?? 2048) * MB,
    })
  }

  /**
   * Starts playback for a client, ending only that client's previous session. Starts and ends of
   * one client are serialized (double click, rapid track/quality switch: the loser must not orphan
   * its HLS session); other clients play on. The torrent is claimed for the new session id right
   * away, before queueing, so a concurrent removeCached()/eviction already sees it in use.
   */
  start(req: StartRequest): Promise<SessionInfo> {
    const clientId = req.clientId || DEFAULT_CLIENT
    const id = crypto.randomUUID()
    this.pool.addUser(req.torrentId, id)
    return this.clients.run(clientId, () => this.startInner(req, clientId, id))
  }

  private async startInner(req: StartRequest, clientId: string, id: string): Promise<SessionInfo> {
    const settings = this.deps.getSettings()
    const wantFull = (req.storageMode ?? settings.storageMode ?? 'rolling') === 'full'

    const prevId = this.byClient.get(clientId)
    const prev = prevId ? this.live.get(prevId) : undefined
    let entry: PoolEntry
    try {
      // Same torrent: our claim keeps it open; another one: it closes if nobody else uses it.
      if (prev) await this.endSession(prev)
      entry = await this.pool.withLock(req.torrentId, () => this.acquire(req.torrentId, id, wantFull))
    } catch (err) {
      // Never leave the claim behind: it would pin the torrent as "in use" forever.
      await this.release(req.torrentId, id)
      throw err
    }

    const session: Session = {
      id,
      clientId,
      clientName: req.clientName?.trim() || 'Unknown device',
      tmdbId: req.tmdbId,
      torrentId: req.torrentId,
      entry,
      info: null,
      subtitles: [],
      hls: null,
      mode: null,
      lastSeen: this.now(),
      playhead: null,
      segmentStarts: null,
    }
    this.live.set(id, session)
    this.byClient.set(clientId, id)

    try {
      return await this.prepare(session, req, settings, wantFull)
    } catch (err) {
      // Leave no half-initialised (hls: null) session behind: tear it down like end() would.
      await this.endSession(session)
      throw err
    }
  }

  /** Opens the torrent for a start (or joins the open one). Runs under the torrent's lock. */
  private async acquire(torrentId: string, sessionId: string, wantFull: boolean): Promise<PoolEntry> {
    const open = this.pool.get(torrentId)
    if (open) {
      const othersReading = [...this.live.values()].some((s) => s.torrentId === torrentId && s.id !== sessionId)
      if (wantFull && open.torrent.mode === 'rolling' && !othersReading) {
        // "Download & seed" turned on for a torrent playing from the memory window: the store
        // can't be swapped under WebTorrent, so reopen it on disk. With other viewers reading it,
        // it stays rolling and switches (and seeds) once the last of them leaves (see release()).
        await this.pool.reopen(torrentId, 'full')
      }
      return open
    }
    const url = this.deps.releases.downloadUrl(torrentId)
    if (!url) throw new NotFoundError(`Unknown release ${torrentId}`)
    const buf = await this.deps.ncore.downloadTorrent(url)
    // Data already in the disk cache (an earlier full download, or a pre-rolling cache entry)
    // is reused from disk rather than fetched again into memory.
    const cached = this.deps.cache.all().find((e) => e.torrentId === torrentId)
    const onDisk = !!cached && (cached.bytes > 0 || cached.seeding)
    return this.pool.open(torrentId, buf, wantFull || onDisk ? 'full' : 'rolling')
  }

  private async prepare(session: Session, req: StartRequest, settings: ReturnType<ManagerDeps['getSettings']>, wantFull: boolean): Promise<SessionInfo> {
    const { id, entry } = session
    const media = await this.mediaInfo(entry, `${this.deps.internalBaseUrl}/internal/file/${id}`)
    session.info = media
    session.subtitles = [...media.subtitles, ...externalSubtitleTracks(entry.torrent)]

    const audioIndex = req.audioIndex !== undefined ? req.audioIndex : pickAudio(media.audio, settings.lang)
    const chosenSub = req.subtitleId ? session.subtitles.find((s) => s.id === req.subtitleId) : undefined
    const burn = chosenSub && chosenSub.kind === 'image' && !chosenSub.external ? chosenSub : null

    // Forced transcode never needs the index — don't spend a (possibly slow) read on it.
    const keyframes = req.forceTranscode === true ? entry.keyframes : await this.keyframesFor(entry, media)
    const plan = remuxPlan(keyframes, media)
    const caps = req.caps ?? BROWSER_DEFAULT_CAPS
    const modeOpts = { audioIndex, burnImageSub: burn !== null, forceTranscode: req.forceTranscode === true, hasKeyframes: plan !== null }
    const choice = choosePlayback(media, caps, modeOpts)
    // Direct play still gets an HLS session (never pre-warmed) as the fallback behind playlistUrl.
    const hlsChoice: PlaybackChoice = choice.mode === 'direct' ? choosePlayback(media, { ...caps, containers: [] }, modeOpts) : choice

    // Check and claim the transcode slot in one synchronous step (no await in between), so two
    // clients starting at once can't both take the last one.
    if (choice.mode === 'transcode') {
      const max = settings.maxTranscodes ?? 3
      const running = [...this.live.values()].filter((s) => s.mode === 'transcode' && s.id !== id && s.clientId !== session.clientId).length
      if (running >= max) {
        const way = req.forceTranscode === true ? ', or play the original quality' : burn ? ', or turn off the burned-in subtitles' : ''
        throw new TranscodeLimitError(
          `${running} transcoded ${running === 1 ? 'stream is' : 'streams are'} already playing (limit ${max}). Stop one and try again${way}.`,
        )
      }
    }
    session.mode = choice.mode

    session.hls = this.createSession({
      input: `${this.deps.internalBaseUrl}/internal/file/${id}`,
      info: { ...media, subtitles: media.subtitles.filter((s) => !s.external) },
      audioIndex,
      burnSubtitleIndex: burn ? burn.index : null,
      dir: path.join(this.deps.hlsDir, id),
      maxHeight: this.deps.maxHeight ?? 2160,
      kind: hlsChoice.mode === 'remux' ? 'remux' : 'transcode',
      ...(hlsChoice.mode === 'remux' && plan ? { remux: { plan, audio: hlsChoice.audio } } : {}),
    })
    session.segmentStarts = hlsChoice.mode === 'remux' && plan ? plan.starts : null

    const startAt = req.startAt ?? this.resumePosition(req.tmdbId, media.duration)
    session.playhead = startAt
    entry.torrent.setWindow(startAt, media.duration, id)
    if (choice.mode !== 'direct') session.hls.prewarm(session.hls.segmentAt(startAt))
    const releaseName = this.deps.releases.find(req.torrentId)?.release.name
    this.deps.cache.touch(req.torrentId, entry.torrent.dir, 0, { name: releaseName, tmdbId: req.tmdbId, sizeBytes: entry.torrent.video.length })
    if (wantFull) {
      // Full: seeds from now on. Still rolling (another viewer reads the memory window): the flag
      // makes the last viewer's exit reopen it on disk to finish and seed it.
      this.deps.cache.setSeeding(req.torrentId, true)
      if (entry.torrent.mode === 'full') this.pool.addUser(req.torrentId, SEED_USER)
    }

    return {
      sessionId: id,
      tmdbId: req.tmdbId,
      torrentId: req.torrentId,
      duration: media.duration,
      audio: media.audio,
      subtitles: session.subtitles,
      audioIndex,
      burnedSubtitleId: burn ? burn.id : null,
      startAt,
      playlistUrl: `/stream/${id}/index.m3u8`,
      mode: choice.mode,
      modeReason: choice.reason,
      audioMode: choice.audio,
      directUrl: choice.mode === 'direct' ? `/stream/${id}/file` : null,
      hlsTimeOffset: hlsChoice.mode === 'remux' ? REMUX_TS_OFFSET : 0,
      clientName: session.clientName,
      media: mediaSummary({
        info: media,
        audioIndex,
        videoBytes: entry.torrent.video.length,
        maxHeight: this.deps.maxHeight ?? 2160,
        encoder: (this.deps.encoder ?? (() => activeEncoder().encoder))(),
        choice,
        fallback: hlsChoice,
      }),
      release: releaseSummary(this.deps.releases.find(req.torrentId)?.release),
    }
  }

  /** The torrent's probe, shared by concurrent starts; a failure is not cached. */
  private mediaInfo(entry: PoolEntry, input: string): Promise<MediaInfo> {
    if (!entry.info) {
      const p = this.probeFn(input)
      entry.info = p
      p.catch(() => {
        if (entry.info === p) entry.info = null
      })
    }
    return entry.info
  }

  /**
   * The keyframe index, read once per open torrent (shared by concurrent starts). A rejection
   * (e.g. timeout) is transient: not cached, retried by the next start.
   */
  private keyframesFor(entry: PoolEntry, media: MediaInfo): Promise<number[] | null | undefined> {
    if (entry.keyframes !== undefined) return Promise.resolve(entry.keyframes)
    if (!entry.keyframesRead) {
      const p = this.readKeyframes(entry.torrent, media).then(
        (k) => (entry.keyframes = k),
        () => undefined,
      )
      entry.keyframesRead = p
      void p.then(() => {
        if (entry.keyframesRead === p) entry.keyframesRead = null
      })
    }
    return entry.keyframesRead
  }

  file(sessionId: string): StreamableFile {
    // The internal file route is hit by ffprobe/ffmpeg, not the viewer: it must not refresh lastSeen.
    return this.get(sessionId, false).entry.torrent.video
  }

  /**
   * The original video file for direct play. Viewer traffic: refreshes the idle timer. A range
   * request moves the session's rolling window when it lands outside it (a seek).
   */
  directFile(sessionId: string, rangeStart?: number): StreamableFile {
    const s = this.get(sessionId)
    const video = s.entry.torrent.video
    const len = video.length
    // Header / index reads (served by the pinned head and tail pieces) say nothing about the playhead.
    if (rangeStart !== undefined && s.info && s.info.duration > 0 && rangeStart >= HEAD_TAIL_BYTES && rangeStart < len - HEAD_TAIL_BYTES) {
      this.noteDemand(s, (rangeStart / len) * s.info.duration)
    }
    return video
  }

  playlist(sessionId: string): string {
    return this.hls(sessionId).playlist((n) => `seg/${n}.ts`)
  }

  segment(sessionId: string, n: number): Promise<string> {
    const hls = this.hls(sessionId)
    const s = this.get(sessionId)
    this.noteDemand(s, s.segmentStarts?.[n] ?? n * SEGMENT_SECONDS)
    return hls.getSegment(n)
  }

  async subtitle(sessionId: string, subId: string): Promise<string> {
    const s = this.get(sessionId)
    const track = s.subtitles.find((t) => t.id === subId && t.kind === 'text')
    if (!track) throw new NotFoundError(`Unknown subtitle ${subId}`)
    if (!track.external) return this.hls(sessionId).subtitleVtt(track.index)
    const raw = (await s.entry.torrent.readFile(track.index)).toString('utf8')
    return track.codec === 'webvtt' ? raw : srtToVtt(raw)
  }

  status(sessionId: string): PlaybackStatus {
    const s = this.get(sessionId)
    const t = s.entry.torrent.stats()
    const h = this.hls(sessionId).status()
    const { mode, memoryBytes, memoryLimitBytes, spilledBytes } = t.storage
    return {
      sessionId,
      peers: t.peers,
      downloadSpeed: t.downloadSpeed,
      uploadSpeed: t.uploadSpeed,
      progress: t.progress,
      encoding: h.encoding,
      paused: h.paused,
      segmentsDone: h.segmentsDone,
      lastError: h.lastError,
      encodedAheadSec: encodedAheadSec({ highestDone: h.highestDone, playhead: s.playhead, starts: s.segmentStarts, duration: s.info?.duration ?? 0 }),
      storage: { mode, memoryBytes, memoryLimitBytes, spilledBytes },
      window: s.entry.torrent.windowInfo(s.id),
    }
  }

  reportProgress(sessionId: string, position: number, duration: number): void {
    const s = this.get(sessionId)
    s.playhead = position
    s.entry.torrent.setWindow(position, s.info?.duration || duration, s.id)
    // Per movie, last writer wins (two viewers of one movie overwrite each other's position).
    this.deps.progress.save({ tmdbId: s.tmdbId, torrentId: s.torrentId, imdbId: this.deps.releases.find(s.torrentId)?.release.imdbId ?? null, position, duration })
  }

  /**
   * Ends a session (viewer DELETE, idle sweep). Runs on its client's queue: run immediately, it
   * could race a queued/in-flight start of the same client.
   */
  end(sessionId: string): Promise<void> {
    const s = this.live.get(sessionId)
    if (!s) return Promise.resolve()
    return this.clients.run(s.clientId, () => this.endSession(s))
  }

  /** Unqueued: only from code already running on the client's queue, or at shutdown. */
  private async endSession(s: Session): Promise<void> {
    if (this.live.get(s.id) !== s) return
    this.live.delete(s.id)
    if (this.byClient.get(s.clientId) === s.id) this.byClient.delete(s.clientId)
    try {
      await s.hls?.stop()
    } finally {
      s.entry.torrent.clearWindow(s.id)
      await this.release(s.torrentId, s.id)
    }
    await this.deps.cache.evict(this.deps.getSettings().cacheLimitGb * GB, this.protectedIds())
  }

  /**
   * Drops a user of a torrent. The last one closes it (files stay on disk in full mode); a
   * torrent still used (other viewers, seeding) stays open. Records the transfer either way.
   */
  private release(torrentId: string, user: string): Promise<void> {
    return this.pool.withLock(torrentId, async () => {
      this.pool.removeUser(torrentId, user)
      const entry = this.pool.get(torrentId)
      if (!entry) return // a start that failed before its torrent opened
      const t = entry.torrent
      // The row may not exist yet (start() failed before its touch, e.g. probe): create it first
      // so this session's transfer isn't dropped by addTransfer().
      this.deps.cache.touch(torrentId, t.dir, 0)
      if (this.pool.usersOf(torrentId).size > 0) {
        this.pool.flush(torrentId)
        this.deps.cache.touch(torrentId, t.dir, await diskUsage(t.dir))
        return
      }
      await this.pool.close(torrentId)
      this.deps.cache.touch(torrentId, t.dir, await diskUsage(t.dir))
      // Seeding was switched on while this played from the memory window.
      if (this.deps.cache.seedingIds().includes(torrentId)) {
        void this.openSeed(torrentId, t.torrentFile).catch((err) => this.deps.onError?.('seeding start failed', err))
      }
    })
  }

  /**
   * A segment / byte-range request for movie time `t`. Inside [playhead − 1 s, playhead +
   * read-ahead] it is ordinary buffering ahead and changes nothing; outside it is a seek and the
   * session's rolling window moves there (progress reports keep it on the real playhead afterwards).
   */
  private noteDemand(s: Session, t: number): void {
    const duration = s.info?.duration ?? 0
    if (!(duration > 0) || !Number.isFinite(t)) return
    // The torrent's own window read-ahead (captured at open), not the live setting.
    const ahead = s.entry.torrent.readAheadSec
    if (s.playhead !== null && t >= s.playhead - 1 && t <= s.playhead + ahead) return
    s.playhead = t
    s.entry.torrent.setWindow(t, duration, s.id)
  }

  /** Opens a torrent in full mode to seed (and finish downloading) it in the background. */
  private openSeed(torrentId: string, torrentFile?: Buffer, requireFlag = true): Promise<void> {
    return this.pool.withLock(torrentId, () => this.openSeedLocked(torrentId, torrentFile, requireFlag))
  }

  private async openSeedLocked(torrentId: string, torrentFile?: Buffer, requireFlag = true): Promise<void> {
    // Paused (setSeeding(false)) since this was scheduled: nothing to do.
    if (requireFlag && !this.deps.cache.seedingIds().includes(torrentId)) return
    const open = this.pool.get(torrentId)
    if (open) {
      // Rolling (someone streams it from memory): picked up when the last viewer leaves.
      if (open.torrent.mode === 'full') this.pool.addUser(torrentId, SEED_USER)
      return
    }
    let buf = torrentFile
    if (!buf) {
      const url = this.deps.releases.downloadUrl(torrentId)
      if (!url) throw new NotFoundError(`Unknown release ${torrentId}`)
      buf = await this.deps.ncore.downloadTorrent(url)
    }
    this.pool.addUser(torrentId, SEED_USER)
    try {
      await this.pool.open(torrentId, buf, 'full')
    } catch (err) {
      this.pool.removeUser(torrentId, SEED_USER)
      throw err
    }
  }

  /** Reopens every torrent persisted as seeding (server start). Failures are reported, not thrown. */
  async restoreSeeding(): Promise<void> {
    for (const id of this.deps.cache.seedingIds()) {
      if (this.pool.hasUser(id, SEED_USER)) continue
      try {
        await this.openSeed(id)
      } catch (err) {
        this.deps.onError?.(`could not resume seeding ${id}`, err)
      }
    }
  }

  /**
   * Pauses (closes unless someone plays it; files stay in the cache and become LRU-evictable) or
   * resumes (reopens in full mode) seeding a cached torrent. Under the torrent's lock.
   */
  setSeeding(torrentId: string, enabled: boolean): Promise<'ok' | 'not_found'> {
    return this.pool.withLock(torrentId, async () => {
      if (!this.deps.cache.all().some((e) => e.torrentId === torrentId)) return 'not_found'
      const open = this.pool.get(torrentId)
      if (!enabled) {
        this.deps.cache.setSeeding(torrentId, false)
        if (!this.pool.hasUser(torrentId, SEED_USER)) return 'ok'
        this.pool.removeUser(torrentId, SEED_USER)
        if (open && this.pool.usersOf(torrentId).size === 0) {
          await this.pool.close(torrentId)
          this.deps.cache.touch(torrentId, open.torrent.dir, await diskUsage(open.torrent.dir))
        }
        return 'ok'
      }
      if (open) {
        // Playing in full mode: seed from now on. Rolling: switched to full when the last viewer leaves.
        if (open.torrent.mode === 'full') this.pool.addUser(torrentId, SEED_USER)
        this.deps.cache.setSeeding(torrentId, true)
        return 'ok'
      }
      // Persist the flag only once the torrent is actually open (a failure leaves it unflagged).
      await this.openSeedLocked(torrentId, undefined, false)
      this.deps.cache.setSeeding(torrentId, true)
      return 'ok'
    })
  }

  private seedingEntries(): PoolEntry[] {
    return this.pool.openEntries().filter((e) => this.pool.hasUser(e.torrentId, SEED_USER))
  }

  seedingTorrents(): SeedingTorrent[] {
    const rows = new Map(this.deps.cache.all().map((e) => [e.torrentId, e]))
    const playing = this.activeTorrentIds()
    return this.seedingEntries().map(({ torrentId, torrent: t }) => {
      const s = t.stats()
      const life = this.pool.lifetime(torrentId)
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

  /** Every live session (Torrents page cards), oldest first. Must not refresh the idle timer. */
  sessions(): ActiveSession[] {
    return [...this.live.values()].map((s) => {
      const h = s.hls?.status()
      return {
        sessionId: s.id,
        clientName: s.clientName,
        tmdbId: s.tmdbId,
        torrentId: s.torrentId,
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

  /** Live stats of every torrent some session plays, with its viewer count. Must not refresh the idle timer. */
  liveTorrents(): LiveTorrent[] {
    const viewers = new Map<string, Session[]>()
    for (const s of this.live.values()) viewers.set(s.torrentId, [...(viewers.get(s.torrentId) ?? []), s])
    return [...viewers].map(([torrentId, sessions]) => {
      const first = sessions[0]
      const t = first.entry.torrent.stats()
      // See TorrentPool.flush(): lifetime accounting uses wire-level `received`, not disk-verified `downloaded`.
      const { downloaded: lifetimeDownloaded, uploaded: lifetimeUploaded } = this.pool.lifetime(torrentId)
      return {
        torrentId,
        tmdbId: first.tmdbId,
        name: this.deps.releases.find(torrentId)?.release.name ?? null,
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
        seeding: this.pool.hasUser(torrentId, SEED_USER),
        viewers: sessions.length,
      }
    })
  }

  /**
   * Live on-disk usage for every open torrent (their `cache_entries.bytes` rows are only refreshed
   * on end()/pause, so they'd read 0 / stale while open). Must not refresh the idle timer.
   */
  async liveDiskUsage(): Promise<{ torrentId: string; bytes: number }[]> {
    return Promise.all(this.pool.openEntries().map(async (e) => ({ torrentId: e.torrentId, bytes: await diskUsage(e.torrent.dir) })))
  }

  /**
   * Deletes a cached torrent nobody plays. A torrent in use (a session, or a start in flight) can't
   * be removed (VIP, no hit-and-run); a seeding one stops seeding first. Under the torrent's lock.
   */
  removeCached(torrentId: string): Promise<'removed' | 'active' | 'not_found'> {
    return this.pool.withLock(torrentId, async () => {
      if ([...this.pool.usersOf(torrentId)].some((u) => u !== SEED_USER)) return 'active'
      if (this.pool.get(torrentId)) {
        this.pool.removeUser(torrentId, SEED_USER)
        await this.pool.close(torrentId)
      }
      return (await this.deps.cache.remove(torrentId)) ? 'removed' : 'not_found'
    })
  }

  /** Ends every session idle for longer than `idleMs`, each on its own client's queue. */
  async sweepIdle(): Promise<void> {
    const idleMs = this.deps.idleMs ?? 120_000
    const stale = (s: Session) => this.live.get(s.id) === s && this.now() - s.lastSeen > idleMs
    await Promise.all(
      [...this.live.values()].filter(stale).map((s) =>
        this.clients.run(s.clientId, async () => {
          // Re-checked on the queue: a start of the same client may have replaced it, or it was used since.
          if (stale(s)) await this.endSession(s)
        }),
      ),
    )
    // Seeding torrents stay open indefinitely: persist their transfer totals periodically.
    for (const e of this.seedingEntries()) this.pool.flush(e.torrentId)
  }

  /** Torrents some session is playing. */
  activeTorrentIds(): Set<string> {
    return new Set([...this.live.values()].map((s) => s.torrentId))
  }

  /** Torrents whose files must not be deleted: every one with a pool user (sessions, starts in flight, seeding). */
  private protectedIds(): Set<string> {
    return this.pool.inUse()
  }

  clearCache(): Promise<string[]> {
    return this.deps.cache.clear(this.protectedIds())
  }

  /**
   * Not queued or locked: a start stuck on nCore/peers must not hold up process exit. Stops every
   * encoder and records every open torrent's transfer and disk usage (the engine is destroyed next).
   */
  async shutdown(): Promise<void> {
    const sessions = [...this.live.values()]
    this.live.clear()
    this.byClient.clear()
    await Promise.all(sessions.map((s) => s.hls?.stop()))
    for (const e of this.pool.openEntries()) {
      this.deps.cache.touch(e.torrentId, e.torrent.dir, 0)
      this.pool.flush(e.torrentId)
      this.deps.cache.touch(e.torrentId, e.torrent.dir, await diskUsage(e.torrent.dir))
    }
  }

  private get(sessionId: string, touch = true): Session {
    const s = this.live.get(sessionId)
    if (!s) throw new NotFoundError('Playback session not found')
    if (touch) s.lastSeen = this.now()
    return s
  }

  private hls(sessionId: string): HlsLike {
    const s = this.get(sessionId)
    if (!s.hls) throw new NotFoundError('Playback session is not ready')
    return s.hls
  }

  private resumePosition(tmdbId: number, duration: number): number {
    const p = this.deps.progress.get(tmdbId)
    if (!p || p.watched || p.position > duration - 60) return 0
    return p.position
  }
}
