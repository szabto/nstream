import crypto from 'node:crypto'
import path from 'node:path'
import { NotFoundError, TranscodeLimitError } from '../errors.ts'
import type { ProgressStore } from '../library/progress.ts'
import type { ReleaseService } from '../library/releases.ts'
import type { EpisodeProgressStore } from '../series/progress.ts'
import type { NcoreClient } from '../ncore/client.ts'
import type { Lang } from '../ncore/types.ts'
import { srtToVtt } from '../shared/vtt.ts'
import { HEAD_TAIL_BYTES, isVideoFile } from '../torrent/engine.ts'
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
import type { CacheIndex, EvictionGuard } from './cacheIndex.ts'
import { KeyedQueue } from './keyedQueue.ts'
import { DownloadQueue } from './downloads.ts'
import type { DownloadStore } from './downloads.ts'
import { readFileKeyframes } from './keyframes.ts'
import { subtitlesForFile } from './subtitleFiles.ts'
import { liveTorrentRows, seedingRows, sessionRows } from './status.ts'
import type { ActiveSession, HlsLike, LiveSession, LiveTorrent, SeedingTorrent } from './status.ts'
import { encodedAheadSec, mediaSummary, releaseSummary } from './summary.ts'
import type { MediaSummary, ReleaseSummary } from './summary.ts'
import { SEED_USER, TorrentPool, downloadUser, fileCache, isBackgroundUser } from './torrentPool.ts'
import type { PoolEntry } from './torrentPool.ts'

export type { MediaSummary, OutputSummary, ReleaseSummary } from './summary.ts'
export type { ActiveSession, HlsLike, LiveTorrent, SeedingTorrent } from './status.ts'
export type { DownloadBadge, DownloadInfo, DownloadState } from './downloads.ts'

export interface StartRequest {
  tmdbId: number
  torrentId: string
  /** The torrent file to play (season packs); default: the torrent's video file. */
  fileIndex?: number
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
  /** An episode of the show `tmdbId` (a TMDB TV id); the server picks its file in the release. */
  episode?: { season: number; number: number }
}

export interface SessionInfo {
  sessionId: string
  tmdbId: number
  torrentId: string
  fileIndex: number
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
  /** The episode this session plays (null: a movie). */
  episode: { season: number; number: number } | null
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

export interface WindowSettings {
  memoryLimitMb?: number
  readAheadSec?: number
  keepBehindSec?: number
  storageMode?: StorageMode
  /** Concurrent transcode sessions allowed (default 3); direct/remux don't count. */
  maxTranscodes?: number
  /** Background downloads running at once (default 3). */
  maxActiveDownloads?: number
}

export interface ManagerDeps {
  releases: Pick<ReleaseService, 'downloadUrl' | 'find'>
  ncore: Pick<NcoreClient, 'downloadTorrent'>
  engine: Pick<TorrentEngine, 'open' | 'close'>
  progress: ProgressStore
  cache: CacheIndex
  /** Background downloads (persisted queue). */
  downloadStore: DownloadStore
  hlsDir: string
  internalBaseUrl: string
  getSettings: () => { lang: Lang; cacheLimitGb: number } & WindowSettings
  probe?: (input: string) => Promise<MediaInfo>
  /**
   * Video keyframe times (raw container timestamps) from the file's index; null when the file has
   * no usable index (cached). A rejection (e.g. timeout) is transient: not cached, retried next start.
   */
  readKeyframes?: (file: StreamableFile, info: MediaInfo) => Promise<number[] | null>
  /** Episode → file of series releases (absent: episode starts are 404). */
  series?: { fileFor(torrentId: string, season: number, number: number): number | null }
  /** Per-episode progress (absent: episode progress is not kept). */
  episodes?: Pick<EpisodeProgressStore, 'get' | 'save'>
  createSession?: (opts: HlsSessionOptions) => HlsLike
  /** Subtitles downloaded from OpenSubtitles, kept per torrent file (`dl-<id>` tracks). */
  downloadedSubtitles?: { list(torrentId: string, fileIndex: number): SubtitleTrack[]; read(torrentId: string, fileIndex: number, trackId: string): string }
  idleMs?: number
  maxHeight?: number
  now?: () => number
  /** Transcode backend (stats only); defaults to the one detected at startup. */
  encoder?: () => Encoder
  /** Background failures (seeding / download restore, downloads, idle sweep). */
  onError?: (msg: string, err: unknown) => void
}

type Session = LiveSession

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

function externalSubtitleTracks(t: OpenedTorrent, fileIndex: number): SubtitleTrack[] {
  const mine = new Set(subtitlesForFile(t.files, t.subtitles.map((s) => s.index), fileIndex))
  return t.subtitles
    .filter((s) => mine.has(s.index) && /\.(srt|vtt)$/i.test(s.name))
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
  private readonly readKeyframes: (file: StreamableFile, info: MediaInfo) => Promise<number[] | null>
  private readonly createSession: (opts: HlsSessionOptions) => HlsLike
  private readonly now: () => number
  private readonly pool: TorrentPool
  private readonly live = new Map<string, Session>()
  /** clientId → its current session id. */
  private readonly byClient = new Map<string, string>()
  /** Start/end of one client run in order; different clients run concurrently. */
  private readonly clients = new KeyedQueue()
  /** Sessions whose idle end is queued (a stuck client queue must not pile up more ends). */
  private readonly ending = new Set<string>()
  /** Background downloads (spec §16.2), sharing the torrent pool with the sessions. */
  readonly downloads: DownloadQueue

  constructor(deps: ManagerDeps) {
    this.deps = deps
    this.probeFn = deps.probe ?? ((input) => realProbe(input))
    this.readKeyframes = deps.readKeyframes ?? ((f, info) => readFileKeyframes(f, info.container))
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
    this.downloads = new DownloadQueue({
      store: deps.downloadStore,
      pool: this.pool,
      cache: deps.cache,
      release: (id) => deps.releases.find(id),
      fetchTorrent: (id) => this.fetchTorrent(id),
      releaseUserLocked: (id, user) => this.releaseLocked(id, user),
      removeFiles: (id) => this.removeCached(id),
      evict: async () => void (await deps.cache.evict(deps.getSettings().cacheLimitGb * GB, this.evictionGuard())),
      getSettings: () => deps.getSettings(),
      now: this.now,
      onError: deps.onError,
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
    let settings: ReturnType<ManagerDeps['getSettings']>
    let wantFull: boolean
    let entry: PoolEntry
    let fileIndex: number
    try {
      // Inside the try: a throw here must release the claim like any other failure.
      settings = this.deps.getSettings()
      // Episodes always stream (rolling): full mode would download and seed the pack's default
      // file, and per-episode downloads/seeding are not built yet.
      wantFull = !req.episode && (req.storageMode ?? settings.storageMode ?? 'rolling') === 'full'
      const prevId = this.byClient.get(clientId)
      const prev = prevId ? this.live.get(prevId) : undefined
      // Same torrent: our claim keeps it open; another one: it closes if nobody else uses it.
      if (prev) await this.endSession(prev)
      entry = await this.pool.withLock(req.torrentId, () => this.acquire(req.torrentId, id, wantFull))
      fileIndex = this.sessionFile(entry, req.episode ? this.episodeFile(req.torrentId, req.episode) : req.fileIndex)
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
      fileIndex,
      episode: req.episode ?? null,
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

  /** The file of an episode in a release (from its .torrent file list); 404 when it has none. */
  private episodeFile(torrentId: string, ep: { season: number; number: number }): number {
    const i = this.deps.series?.fileFor(torrentId, ep.season, ep.number) ?? null
    if (i === null) throw new NotFoundError(`S${ep.season}E${ep.number} is not in this release`)
    return i
  }

  /** The file a start asked for (default: the torrent's video file); must be a video file of it. */
  private sessionFile(entry: PoolEntry, requested: number | undefined): number {
    const t = entry.torrent
    if (requested === undefined || requested === t.videoIndex) return t.videoIndex
    const f = t.files[requested]
    if (!f || !isVideoFile(f.name) || /sample/i.test(f.path)) throw new NotFoundError(`No video file #${requested} in this release`)
    t.ensureFile(requested)
    return requested
  }

  /** Opens the torrent for a start (or joins the open one). Runs under the torrent's lock. */
  private async acquire(torrentId: string, sessionId: string, wantFull: boolean): Promise<PoolEntry> {
    const open = this.pool.get(torrentId)
    if (open) {
      // Readers = every pool user that is a session (also a start still queued behind its
      // client's previous end), not just live sessions; seeding / downloads never read.
      if (wantFull && open.torrent.mode === 'rolling' && !this.pool.hasReaders(torrentId, sessionId)) {
        // "Download & seed" turned on for a torrent playing from the memory window: the store
        // can't be swapped under WebTorrent, so reopen it on disk. With other viewers reading it,
        // it stays rolling and switches (and seeds) once the last of them leaves (see release()).
        await this.pool.reopen(torrentId, 'full')
      }
      return open
    }
    const buf = await this.fetchTorrent(torrentId)
    // Data already in the disk cache (an earlier full download, or a pre-rolling cache entry)
    // is reused from disk rather than fetched again into memory.
    const cached = this.deps.cache.all().find((e) => e.torrentId === torrentId)
    const onDisk = !!cached && (cached.bytes > 0 || cached.seeding)
    return this.pool.open(torrentId, buf, wantFull || onDisk ? 'full' : 'rolling')
  }

  private async prepare(session: Session, req: StartRequest, settings: ReturnType<ManagerDeps['getSettings']>, wantFull: boolean): Promise<SessionInfo> {
    const { id, entry } = session
    const media = await this.mediaInfo(entry, session.fileIndex, `${this.deps.internalBaseUrl}/internal/file/${id}`)
    session.info = media
    session.subtitles = [
      ...media.subtitles,
      ...externalSubtitleTracks(entry.torrent, session.fileIndex),
      ...(this.deps.downloadedSubtitles?.list(session.torrentId, session.fileIndex) ?? []),
    ]

    const audioIndex = req.audioIndex !== undefined ? req.audioIndex : pickAudio(media.audio, settings.lang)
    const chosenSub = req.subtitleId ? session.subtitles.find((s) => s.id === req.subtitleId) : undefined
    const burn = chosenSub && chosenSub.kind === 'image' && !chosenSub.external ? chosenSub : null

    // Forced transcode never needs the index — don't spend a (possibly slow) read on it.
    const keyframes = req.forceTranscode === true ? fileCache(entry, session.fileIndex).keyframes : await this.keyframesFor(entry, session.fileIndex, media)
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

    const startAt = req.startAt ?? this.resumePosition(session, media.duration)
    session.playhead = startAt
    entry.torrent.setWindow(startAt, media.duration, id, session.fileIndex)
    if (choice.mode !== 'direct') session.hls.prewarm(session.hls.segmentAt(startAt))
    const releaseName = this.deps.releases.find(req.torrentId)?.release.name
    this.deps.cache.touch(req.torrentId, entry.torrent.dir, 0, { name: releaseName, tmdbId: session.episode ? undefined : req.tmdbId, sizeBytes: entry.torrent.file(session.fileIndex).length })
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
      fileIndex: session.fileIndex,
      episode: session.episode,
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
        videoBytes: entry.torrent.file(session.fileIndex).length,
        maxHeight: this.deps.maxHeight ?? 2160,
        encoder: (this.deps.encoder ?? (() => activeEncoder().encoder))(),
        choice,
        fallback: hlsChoice,
      }),
      release: releaseSummary(this.deps.releases.find(req.torrentId)?.release),
    }
  }

  /** The release's .torrent from nCore. */
  private fetchTorrent(torrentId: string): Promise<Buffer> {
    const url = this.deps.releases.downloadUrl(torrentId)
    if (!url) return Promise.reject(new NotFoundError(`Unknown release ${torrentId}`))
    return this.deps.ncore.downloadTorrent(url)
  }

  /** The file's probe, shared by concurrent starts; a failure is not cached. */
  private mediaInfo(entry: PoolEntry, fileIndex: number, input: string): Promise<MediaInfo> {
    const c = fileCache(entry, fileIndex)
    if (!c.info) {
      const p = this.probeFn(input)
      c.info = p
      p.catch(() => {
        if (c.info === p) c.info = null
      })
    }
    return c.info
  }

  /**
   * The file's keyframe index, read once per open torrent (shared by concurrent starts). A
   * rejection (e.g. timeout) is transient: not cached, retried by the next start.
   */
  private keyframesFor(entry: PoolEntry, fileIndex: number, media: MediaInfo): Promise<number[] | null | undefined> {
    const c = fileCache(entry, fileIndex)
    if (c.keyframes !== undefined) return Promise.resolve(c.keyframes)
    if (!c.keyframesRead) {
      const p = this.readKeyframes(entry.torrent.file(fileIndex), media).then(
        (k) => (c.keyframes = k),
        () => undefined,
      )
      c.keyframesRead = p
      void p.then(() => {
        if (c.keyframesRead === p) c.keyframesRead = null
      })
    }
    return c.keyframesRead
  }

  file(sessionId: string): StreamableFile {
    // The internal file route is hit by ffprobe/ffmpeg, not the viewer: it must not refresh lastSeen.
    const s = this.get(sessionId, false)
    return s.entry.torrent.file(s.fileIndex)
  }

  /**
   * The original video file for direct play. Viewer traffic: refreshes the idle timer. A range
   * request moves the session's rolling window when it lands outside it (a seek).
   */
  directFile(sessionId: string, rangeStart?: number): StreamableFile {
    const s = this.get(sessionId)
    const video = s.entry.torrent.file(s.fileIndex)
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
    if (track.id.startsWith('dl-')) {
      if (!this.deps.downloadedSubtitles) throw new NotFoundError(`Unknown subtitle ${subId}`)
      return this.deps.downloadedSubtitles.read(s.torrentId, s.fileIndex, track.id)
    }
    const raw = (await s.entry.torrent.readFile(track.index)).toString('utf8')
    return track.codec === 'webvtt' ? raw : srtToVtt(raw)
  }

  /** What the subtitle search needs about the session's video (the file for its OpenSubtitles hash). */
  subtitleContext(sessionId: string): { tmdbId: number; torrentId: string; fileIndex: number; episode: { season: number; number: number } | null; file: StreamableFile; releaseName: string | null } {
    const s = this.get(sessionId)
    return {
      tmdbId: s.tmdbId,
      torrentId: s.torrentId,
      fileIndex: s.fileIndex,
      episode: s.episode,
      file: s.entry.torrent.file(s.fileIndex),
      releaseName: this.deps.releases.find(s.torrentId)?.release.name ?? null,
    }
  }

  /** A freshly downloaded subtitle joins the session's track list (replacing one with the same id). */
  addSubtitle(sessionId: string, track: SubtitleTrack): SubtitleTrack[] {
    const s = this.get(sessionId)
    s.subtitles = [...s.subtitles.filter((t) => t.id !== track.id), track]
    return s.subtitles
  }

  removeSubtitle(sessionId: string, trackId: string): SubtitleTrack[] {
    const s = this.get(sessionId)
    s.subtitles = s.subtitles.filter((t) => t.id !== trackId)
    return s.subtitles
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
    s.entry.torrent.setWindow(position, s.info?.duration || duration, s.id, s.fileIndex)
    // Per movie, last writer wins (two viewers of one movie overwrite each other's position).
    if (s.episode) {
      this.deps.episodes?.save({ showId: s.tmdbId, season: s.episode.season, number: s.episode.number, torrentId: s.torrentId, fileIndex: s.fileIndex, position, duration })
      return
    }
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
    await this.deps.cache.evict(this.deps.getSettings().cacheLimitGb * GB, this.evictionGuard())
  }

  private release(torrentId: string, user: string): Promise<void> {
    return this.pool.withLock(torrentId, () => this.releaseLocked(torrentId, user))
  }

  /**
   * Drops a user of a torrent, under its lock. The last one closes it (files stay on disk in full
   * mode); a torrent still used (other viewers, seeding, a download) stays open — a rolling one
   * left with only a download is reopened on disk to finish it. Records the transfer either way.
   */
  private async releaseLocked(torrentId: string, user: string): Promise<void> {
    this.pool.removeUser(torrentId, user)
    const entry = this.pool.get(torrentId)
    if (!entry) return // a start that failed before its torrent opened
    const t = entry.torrent
    // The row may not exist yet (start() failed before its touch, e.g. probe): create it first
    // so this session's transfer isn't dropped by addTransfer().
    this.deps.cache.touch(torrentId, t.dir, 0)
    if (this.pool.usersOf(torrentId).size > 0) {
      if (t.mode === 'rolling' && !this.pool.hasReaders(torrentId)) {
        // A download waited for the last viewer of the memory window (see DownloadQueue).
        try {
          await this.pool.reopen(torrentId, 'full')
        } catch (err) {
          // Closed but not reopened: let the download open it afresh (or record the error) once this lock is free.
          this.deps.onError?.(`reopening ${torrentId} on disk failed`, err)
          void this.downloads.reconcile(torrentId)
          return
        }
        if (this.deps.cache.seedingIds().includes(torrentId)) this.pool.addUser(torrentId, SEED_USER)
      } else {
        this.pool.flush(torrentId)
      }
      this.deps.cache.touch(torrentId, entry.torrent.dir, await diskUsage(entry.torrent.dir))
      return
    }
    await this.pool.close(torrentId)
    this.deps.cache.touch(torrentId, t.dir, await diskUsage(t.dir))
    // Seeding was switched on while this played from the memory window.
    if (this.deps.cache.seedingIds().includes(torrentId)) {
      void this.openSeed(torrentId, t.torrentFile).catch((err) => this.deps.onError?.('seeding start failed', err))
    }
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
    s.entry.torrent.setWindow(t, duration, s.id, s.fileIndex)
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
    const buf = torrentFile ?? (await this.fetchTorrent(torrentId))
    this.pool.addUser(torrentId, SEED_USER)
    try {
      await this.pool.open(torrentId, buf, 'full')
    } catch (err) {
      this.pool.removeUser(torrentId, SEED_USER)
      throw err
    }
  }

  /** Reopens persisted active downloads and starts queued ones (server start, after restoreSeeding()). Never throws. */
  restoreDownloads(): Promise<void> {
    return this.downloads.restore()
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

  seedingTorrents(): SeedingTorrent[] {
    return seedingRows(this.pool, this.deps.cache, this.activeTorrentIds())
  }

  /** Every live session (Torrents page cards), oldest first. Must not refresh the idle timer. */
  sessions(): ActiveSession[] {
    return sessionRows(this.live.values())
  }

  /** Live stats of every torrent some session plays, with its viewer count. Must not refresh the idle timer. */
  liveTorrents(): LiveTorrent[] {
    return liveTorrentRows(this.live.values(), this.pool, this.deps.releases)
  }

  /**
   * Live on-disk usage for every open torrent (their `cache_entries.bytes` rows are only refreshed
   * on end()/pause, so they'd read 0 / stale while open). Must not refresh the idle timer.
   */
  async liveDiskUsage(): Promise<{ torrentId: string; bytes: number }[]> {
    return Promise.all(this.pool.openEntries().map(async (e) => ({ torrentId: e.torrentId, bytes: await diskUsage(e.torrent.dir) })))
  }

  /**
   * Deletes a cached torrent nobody watches. A torrent a session reads (or a start in flight) can't
   * be removed (VIP, no hit-and-run); a seeding one stops seeding and a download is forgotten
   * first. Under the torrent's lock.
   */
  async removeCached(torrentId: string): Promise<'removed' | 'active' | 'not_found'> {
    const result = await this.pool.withLock(torrentId, async () => {
      if (this.pool.hasReaders(torrentId)) return 'active'
      const hadDownload = this.downloads.forget(torrentId)
      this.pool.removeUser(torrentId, SEED_USER)
      this.pool.removeUser(torrentId, downloadUser(torrentId))
      if (this.pool.get(torrentId)) await this.pool.close(torrentId)
      return (await this.deps.cache.remove(torrentId)) || hadDownload ? 'removed' : 'not_found'
    })
    if (result === 'removed') this.downloads.pump()
    return result
  }

  /**
   * Persists the transfer totals of torrents kept open by seeding / downloads, then ends every
   * session idle for longer than `idleMs` on its own client's queue. Those ends are not awaited:
   * one client's stuck queue must not hold up the sweep (failures go to onError).
   */
  async sweepIdle(): Promise<void> {
    for (const e of this.pool.openEntries()) {
      if ([...this.pool.usersOf(e.torrentId)].some(isBackgroundUser)) this.pool.flush(e.torrentId)
    }
    const idleMs = this.deps.idleMs ?? 120_000
    const stale = (s: Session) => this.live.get(s.id) === s && this.now() - s.lastSeen > idleMs
    for (const s of [...this.live.values()].filter(stale)) {
      if (this.ending.has(s.id)) continue
      this.ending.add(s.id)
      this.clients
        .run(s.clientId, async () => {
          // Re-checked on the queue: a start of the same client may have replaced it, or it was used since.
          if (stale(s)) await this.endSession(s)
        })
        .catch((err: unknown) => this.deps.onError?.('idle session end failed', err))
        .finally(() => this.ending.delete(s.id))
    }
  }

  /** Torrents some session is playing. */
  activeTorrentIds(): Set<string> {
    return new Set([...this.live.values()].map((s) => s.torrentId))
  }

  /**
   * Torrents whose files must not be deleted: every one with a pool user (sessions, starts in
   * flight, seeding, active downloads) and every download (queued / paused / complete too).
   */
  private protectedIds(): Set<string> {
    return new Set([...this.pool.inUse(), ...this.downloads.ids()])
  }

  /** Protection checked live before each deletion, under the torrent's lock (see EvictionGuard). */
  private evictionGuard(): EvictionGuard {
    return { isProtected: (id) => this.protectedIds().has(id), lock: (id, fn) => this.pool.withLock(id, fn) }
  }

  clearCache(): Promise<string[]> {
    return this.deps.cache.clear(this.evictionGuard())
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

  private resumePosition(s: Session, duration: number): number {
    const p = s.episode
      ? this.deps.episodes?.get({ showId: s.tmdbId, season: s.episode.season, number: s.episode.number })
      : this.deps.progress.get(s.tmdbId)
    if (!p || p.watched || p.position > duration - 60) return 0
    return p.position
  }
}
