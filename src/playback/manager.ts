import crypto from 'node:crypto'
import path from 'node:path'
import { NotFoundError } from '../errors.ts'
import type { ProgressStore } from '../library/progress.ts'
import type { ReleaseService } from '../library/releases.ts'
import type { NcoreClient } from '../ncore/client.ts'
import type { Lang } from '../ncore/types.ts'
import { srtToVtt } from '../shared/vtt.ts'
import { HEAD_TAIL_BYTES } from '../torrent/engine.ts'
import type { OpenOptions, OpenedTorrent, StorageMode, StorageStats, StreamableFile, TorrentEngine } from '../torrent/engine.ts'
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
import { diskUsage } from './cacheIndex.ts'
import type { CacheIndex } from './cacheIndex.ts'
import { readFileKeyframes } from './keyframes.ts'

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
}

export interface PlaybackStatus {
  sessionId: string
  peers: number
  downloadSpeed: number
  progress: number
  encoding: boolean
  paused: boolean
  segmentsDone: number
  lastError: string | null
}

export interface ActiveTorrent {
  sessionId: string
  torrentId: string
  tmdbId: number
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
  encoding: boolean
  paused: boolean
  segmentsDone: number
  /** Media duration (s) once probed; 0 before. */
  durationSec: number
  storage: StorageStats
  /** Keeps seeding after the session ends (full mode). */
  seeding: boolean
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
  /** Currently playing as well. */
  active: boolean
}

export interface WindowSettings {
  memoryLimitMb?: number
  readAheadSec?: number
  keepBehindSec?: number
  storageMode?: StorageMode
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
  /** Background failures (seeding restore). */
  onError?: (msg: string, err: unknown) => void
}

interface Active {
  id: string
  tmdbId: number
  torrentId: string
  torrent: OpenedTorrent
  info: MediaInfo | null
  /** undefined = not read yet; null = no usable index. Cached with `info` for the torrent's lifetime. */
  keyframes: number[] | null | undefined
  subtitles: SubtitleTrack[]
  hls: HlsLike | null
  lastSeen: number
  /** Movie time the rolling window is centred on (null until known). */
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

export class PlaybackManager {
  private readonly deps: ManagerDeps
  private readonly probeFn: (input: string) => Promise<MediaInfo>
  private readonly readKeyframes: (torrent: OpenedTorrent, info: MediaInfo) => Promise<number[] | null>
  private readonly createSession: (opts: HlsSessionOptions) => HlsLike
  private readonly now: () => number
  private active: Active | null = null
  private startQueue: Promise<unknown> = Promise.resolve()
  /** Full-mode torrents kept open and seeding (persisted as cache_entries.seeding). */
  private readonly seeding = new Map<string, OpenedTorrent>()
  /** Per open torrent: the received/uploaded counters already added to the lifetime totals. */
  private readonly accounted = new Map<string, { received: number; uploaded: number }>()

  constructor(deps: ManagerDeps) {
    this.deps = deps
    this.probeFn = deps.probe ?? ((input) => realProbe(input))
    this.readKeyframes = deps.readKeyframes ?? ((t, info) => readFileKeyframes(t.video, info.container))
    this.createSession = deps.createSession ?? ((opts) => new HlsSession(opts))
    this.now = deps.now ?? Date.now
  }

  // Overlapping start() calls (double click, rapid track/quality switch) must not both read
  // `this.active` before either has assigned it — that would orphan the loser's opened torrent
  // and HLS session. Serialize: each call runs its body only once the previous one has settled
  // (success or failure), and a rejection never breaks the chain for the next caller.
  // removeCached() shares this queue too: without it, a removeCached() for a torrent that's
  // mid-start() (engine.open() resolved but `this.active` not assigned yet) could delete the
  // directory a start() is about to hand out.
  start(req: StartRequest): Promise<SessionInfo> {
    return this.enqueue(() => this.startInner(req))
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.startQueue.then(fn)
    this.startQueue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  private async startInner(req: StartRequest): Promise<SessionInfo> {
    const prev = this.active
    const settings = this.deps.getSettings()
    const wantFull = (req.storageMode ?? settings.storageMode ?? 'rolling') === 'full'
    let torrent: OpenedTorrent
    let info: MediaInfo | null = null
    let keyframes: number[] | null | undefined
    if (prev && prev.torrentId === req.torrentId) {
      torrent = prev.torrent
      info = prev.info
      keyframes = prev.keyframes
      await prev.hls?.stop()
      this.active = null
      if (wantFull && torrent.mode === 'rolling') {
        // "Download & seed" turned on for the torrent that is playing from the memory window:
        // the store can't be swapped under WebTorrent, so reopen it on disk.
        this.flushTransfer(req.torrentId, torrent)
        await this.closeTorrent(req.torrentId)
        torrent = await this.deps.engine.open(torrent.torrentFile, req.torrentId, this.openOptions('full'))
      }
    } else {
      // The requested torrent may be cached on disk (possibly the LRU one): never evict it here.
      if (prev) await this.endInner(prev.id, req.torrentId)
      const url = this.deps.releases.downloadUrl(req.torrentId)
      if (!url) throw new NotFoundError(`Unknown release ${req.torrentId}`)
      const buf = await this.deps.ncore.downloadTorrent(url)
      // Data already in the disk cache (an earlier full download, or a pre-rolling cache entry)
      // is reused from disk rather than fetched again into memory.
      const cached = this.deps.cache.all().find((e) => e.torrentId === req.torrentId)
      const onDisk = !!cached && (cached.bytes > 0 || cached.seeding)
      torrent = await this.deps.engine.open(buf, req.torrentId, this.openOptions(wantFull || onDisk ? 'full' : 'rolling'))
    }

    const id = crypto.randomUUID()
    const entry: Active = {
      id,
      tmdbId: req.tmdbId,
      torrentId: req.torrentId,
      torrent,
      info,
      keyframes,
      subtitles: [],
      hls: null,
      lastSeen: this.now(),
      playhead: null,
      segmentStarts: null,
    }
    this.active = entry

    if (!entry.info) {
      try {
        entry.info = await this.probeFn(`${this.deps.internalBaseUrl}/internal/file/${id}`)
      } catch (err) {
        // Leave no half-initialised (hls: null) entry behind: tear it down like end() would.
        await this.endInner(id)
        throw err
      }
    }
    const media = entry.info
    entry.subtitles = [...media.subtitles, ...externalSubtitleTracks(torrent)]

    const audioIndex = req.audioIndex !== undefined ? req.audioIndex : pickAudio(media.audio, settings.lang)
    const chosenSub = req.subtitleId ? entry.subtitles.find((s) => s.id === req.subtitleId) : undefined
    const burn = chosenSub && chosenSub.kind === 'image' && !chosenSub.external ? chosenSub : null

    // Forced transcode never needs the index — don't spend a (possibly slow) read on it.
    if (entry.keyframes === undefined && req.forceTranscode !== true) {
      entry.keyframes = await this.readKeyframes(torrent, media).catch(() => undefined)
    }
    const plan = remuxPlan(entry.keyframes, media)
    const caps = req.caps ?? BROWSER_DEFAULT_CAPS
    const modeOpts = { audioIndex, burnImageSub: burn !== null, forceTranscode: req.forceTranscode === true, hasKeyframes: plan !== null }
    const choice = choosePlayback(media, caps, modeOpts)
    // Direct play still gets an HLS session (never pre-warmed) as the fallback behind playlistUrl.
    const hlsChoice: PlaybackChoice = choice.mode === 'direct' ? choosePlayback(media, { ...caps, containers: [] }, modeOpts) : choice

    entry.hls = this.createSession({
      input: `${this.deps.internalBaseUrl}/internal/file/${id}`,
      info: { ...media, subtitles: media.subtitles.filter((s) => !s.external) },
      audioIndex,
      burnSubtitleIndex: burn ? burn.index : null,
      dir: path.join(this.deps.hlsDir, id),
      maxHeight: this.deps.maxHeight ?? 2160,
      kind: hlsChoice.mode === 'remux' ? 'remux' : 'transcode',
      ...(hlsChoice.mode === 'remux' && plan ? { remux: { plan, audio: hlsChoice.audio } } : {}),
    })
    entry.segmentStarts = hlsChoice.mode === 'remux' && plan ? plan.starts : null

    const startAt = req.startAt ?? this.resumePosition(req.tmdbId, media.duration)
    entry.playhead = startAt
    torrent.setWindow(startAt, media.duration)
    if (choice.mode !== 'direct') entry.hls.prewarm(entry.hls.segmentAt(startAt))
    const releaseName = this.deps.releases.find(req.torrentId)?.release.name
    this.deps.cache.touch(req.torrentId, torrent.dir, 0, { name: releaseName, tmdbId: req.tmdbId, sizeBytes: torrent.video.length })
    if (wantFull && torrent.mode === 'full') {
      this.deps.cache.setSeeding(req.torrentId, true)
      this.seeding.set(req.torrentId, torrent)
    }

    return {
      sessionId: id,
      tmdbId: req.tmdbId,
      torrentId: req.torrentId,
      duration: media.duration,
      audio: media.audio,
      subtitles: entry.subtitles,
      audioIndex,
      burnedSubtitleId: burn ? burn.id : null,
      startAt,
      playlistUrl: `/stream/${id}/index.m3u8`,
      mode: choice.mode,
      modeReason: choice.reason,
      audioMode: choice.audio,
      directUrl: choice.mode === 'direct' ? `/stream/${id}/file` : null,
      hlsTimeOffset: hlsChoice.mode === 'remux' ? REMUX_TS_OFFSET : 0,
    }
  }

  file(sessionId: string): StreamableFile {
    // The internal file route is hit by ffprobe/ffmpeg, not the viewer: it must not refresh lastSeen.
    return this.get(sessionId, false).torrent.video
  }

  /**
   * The original video file for direct play. Viewer traffic: refreshes the idle timer. A range
   * request moves the rolling window when it lands outside it (a seek).
   */
  directFile(sessionId: string, rangeStart?: number): StreamableFile {
    const a = this.get(sessionId)
    const len = a.torrent.video.length
    // Header / index reads (served by the pinned head and tail pieces) say nothing about the playhead.
    if (rangeStart !== undefined && a.info && a.info.duration > 0 && rangeStart >= HEAD_TAIL_BYTES && rangeStart < len - HEAD_TAIL_BYTES) {
      this.noteDemand(a, (rangeStart / len) * a.info.duration)
    }
    return a.torrent.video
  }

  playlist(sessionId: string): string {
    return this.hls(sessionId).playlist((n) => `seg/${n}.ts`)
  }

  segment(sessionId: string, n: number): Promise<string> {
    const hls = this.hls(sessionId)
    const a = this.get(sessionId)
    this.noteDemand(a, a.segmentStarts?.[n] ?? n * SEGMENT_SECONDS)
    return hls.getSegment(n)
  }

  async subtitle(sessionId: string, subId: string): Promise<string> {
    const a = this.get(sessionId)
    const track = a.subtitles.find((s) => s.id === subId && s.kind === 'text')
    if (!track) throw new NotFoundError(`Unknown subtitle ${subId}`)
    if (!track.external) return this.hls(sessionId).subtitleVtt(track.index)
    const raw = (await a.torrent.readFile(track.index)).toString('utf8')
    return track.codec === 'webvtt' ? raw : srtToVtt(raw)
  }

  status(sessionId: string): PlaybackStatus {
    const a = this.get(sessionId)
    const t = a.torrent.stats()
    const h = this.hls(sessionId).status()
    return {
      sessionId,
      peers: t.peers,
      downloadSpeed: t.downloadSpeed,
      progress: t.progress,
      encoding: h.encoding,
      paused: h.paused,
      segmentsDone: h.segmentsDone,
      lastError: h.lastError,
    }
  }

  reportProgress(sessionId: string, position: number, duration: number): void {
    const a = this.get(sessionId)
    a.playhead = position
    a.torrent.setWindow(position, a.info?.duration || duration)
    this.deps.progress.save({ tmdbId: a.tmdbId, torrentId: a.torrentId, imdbId: this.deps.releases.find(a.torrentId)?.release.imdbId ?? null, position, duration })
  }

  /**
   * Ends a session (viewer DELETE, idle sweep). Shares the start() queue: run immediately, it could
   * close the torrent a queued/in-flight same-torrent start() is about to reuse.
   */
  end(sessionId: string): Promise<void> {
    return this.enqueue(() => this.endInner(sessionId))
  }

  /** Unqueued: only from code already running on the queue (startInner) or at shutdown. */
  private async endInner(sessionId: string, keepTorrentId?: string): Promise<void> {
    const a = this.active
    if (!a || a.id !== sessionId) return
    this.active = null
    await a.hls?.stop()
    // The row may not exist yet (start() failed before its touch, e.g. probe): create it first so
    // this session's transfer isn't dropped by addTransfer().
    this.deps.cache.touch(a.torrentId, a.torrent.dir, 0)
    this.flushTransfer(a.torrentId, a.torrent)
    if (this.seeding.has(a.torrentId)) {
      // Full mode: the torrent stays open, finishing its download and seeding.
      this.deps.cache.touch(a.torrentId, a.torrent.dir, await diskUsage(a.torrent.dir))
    } else {
      await this.closeTorrent(a.torrentId)
      this.deps.cache.touch(a.torrentId, a.torrent.dir, await diskUsage(a.torrent.dir))
      // Seeding was switched on from the status page while this played from the memory window.
      if (this.deps.cache.seedingIds().includes(a.torrentId)) {
        const buf = a.torrent.torrentFile
        void this.openSeed(a.torrentId, buf).catch((err) => this.deps.onError?.('seeding start failed', err))
      }
    }
    const keep = this.protectedIds()
    if (keepTorrentId) keep.add(keepTorrentId)
    await this.deps.cache.evict(this.deps.getSettings().cacheLimitGb * GB, keep)
  }

  /**
   * Adds the bytes transferred since the last flush to the torrent's lifetime totals. Wire-level
   * `received` is used, not `downloaded` (disk-verified, inflated to the full size on a reopen with
   * nothing re-fetched). A seeding torrent stays open across sessions, so only deltas are added.
   */
  private flushTransfer(torrentId: string, torrent: OpenedTorrent): void {
    const s = torrent.stats()
    const base = this.accounted.get(torrentId) ?? { received: 0, uploaded: 0 }
    const dr = Math.max(0, s.received - base.received)
    const du = Math.max(0, s.uploaded - base.uploaded)
    if (dr > 0 || du > 0) this.deps.cache.addTransfer(torrentId, dr, du)
    this.accounted.set(torrentId, { received: s.received, uploaded: s.uploaded })
  }

  /** Lifetime totals including what has not been flushed yet. */
  private lifetime(torrentId: string, torrent: OpenedTorrent): { downloaded: number; uploaded: number } {
    const entry = this.deps.cache.all().find((e) => e.torrentId === torrentId)
    const s = torrent.stats()
    const base = this.accounted.get(torrentId) ?? { received: 0, uploaded: 0 }
    return {
      downloaded: (entry?.downloadedBytes ?? 0) + Math.max(0, s.received - base.received),
      uploaded: (entry?.uploadedBytes ?? 0) + Math.max(0, s.uploaded - base.uploaded),
    }
  }

  private async closeTorrent(torrentId: string): Promise<void> {
    await this.deps.engine.close(torrentId)
    this.accounted.delete(torrentId)
  }

  private openOptions(mode: StorageMode): OpenOptions {
    const s = this.deps.getSettings()
    return {
      mode,
      memoryLimitBytes: (s.memoryLimitMb ?? 2048) * MB,
      readAheadSec: s.readAheadSec ?? 60,
      keepBehindSec: s.keepBehindSec ?? 60,
    }
  }

  /**
   * A segment / byte-range request for movie time `t`. Inside [playhead − 1 s, playhead +
   * read-ahead] it is ordinary buffering ahead and changes nothing; outside it is a seek and the
   * rolling window moves there (progress reports keep it on the real playhead afterwards).
   */
  private noteDemand(a: Active, t: number): void {
    const duration = a.info?.duration ?? 0
    if (!(duration > 0) || !Number.isFinite(t)) return
    // The torrent's own window read-ahead (captured at open), not the live setting.
    const ahead = a.torrent.readAheadSec
    if (a.playhead !== null && t >= a.playhead - 1 && t <= a.playhead + ahead) return
    a.playhead = t
    a.torrent.setWindow(t, duration)
  }

  /** Opens a torrent in full mode to seed (and finish downloading) it in the background. */
  private async openSeed(torrentId: string, torrentFile?: Buffer, requireFlag = true): Promise<void> {
    let buf = torrentFile
    if (!buf) {
      const url = this.deps.releases.downloadUrl(torrentId)
      if (!url) throw new NotFoundError(`Unknown release ${torrentId}`)
      buf = await this.deps.ncore.downloadTorrent(url)
    }
    const t = await this.deps.engine.open(buf, torrentId, this.openOptions('full'))
    if (t.mode !== 'full') return // playing from the memory window right now; picked up at end()
    if (requireFlag && !this.deps.cache.seedingIds().includes(torrentId)) {
      // paused while it was opening
      if (this.active?.torrentId !== torrentId) await this.closeTorrent(torrentId)
      return
    }
    this.seeding.set(torrentId, t)
  }

  /** Reopens every torrent persisted as seeding (server start). Failures are reported, not thrown. */
  async restoreSeeding(): Promise<void> {
    for (const id of this.deps.cache.seedingIds()) {
      if (this.seeding.has(id)) continue
      try {
        await this.openSeed(id)
      } catch (err) {
        this.deps.onError?.(`could not resume seeding ${id}`, err)
      }
    }
  }

  /**
   * Pauses (closes; files stay in the cache and become LRU-evictable) or resumes (reopens in full
   * mode) seeding a cached torrent. Shares the start() queue.
   */
  setSeeding(torrentId: string, enabled: boolean): Promise<'ok' | 'not_found'> {
    return this.enqueue(async () => {
      if (!this.deps.cache.all().some((e) => e.torrentId === torrentId)) return 'not_found'
      const isActive = this.active?.torrentId === torrentId
      if (!enabled) {
        this.deps.cache.setSeeding(torrentId, false)
        const t = this.seeding.get(torrentId)
        this.seeding.delete(torrentId)
        if (t && !isActive) {
          this.flushTransfer(torrentId, t)
          await this.closeTorrent(torrentId)
          this.deps.cache.touch(torrentId, t.dir, await diskUsage(t.dir))
        }
        return 'ok'
      }
      if (this.seeding.has(torrentId) || isActive) {
        // Active + full: seed from now on. Active + rolling: switched to full when the session ends.
        if (isActive && this.active!.torrent.mode === 'full') this.seeding.set(torrentId, this.active!.torrent)
        this.deps.cache.setSeeding(torrentId, true)
        return 'ok'
      }
      // Persist the flag only once the torrent is actually open (a failure leaves it unflagged).
      await this.openSeed(torrentId, undefined, false)
      this.deps.cache.setSeeding(torrentId, true)
      return 'ok'
    })
  }

  seedingTorrents(): SeedingTorrent[] {
    const entries = new Map(this.deps.cache.all().map((e) => [e.torrentId, e]))
    return [...this.seeding].map(([torrentId, t]) => {
      const s = t.stats()
      const life = this.lifetime(torrentId, t)
      const entry = entries.get(torrentId)
      return {
        torrentId,
        tmdbId: entry?.tmdbId ?? null,
        name: entry?.name ?? null,
        sizeBytes: t.video.length,
        progress: s.progress,
        peers: s.peers,
        downloadSpeed: s.downloadSpeed,
        uploadSpeed: s.uploadSpeed,
        lifetimeDownloaded: life.downloaded,
        lifetimeUploaded: life.uploaded,
        ratio: life.uploaded / Math.max(life.downloaded, 1),
        active: this.active?.torrentId === torrentId,
      }
    })
  }

  /** Snapshot of the one live torrent for the status page. Must not refresh the idle timer. */
  activeTorrent(): ActiveTorrent | null {
    const a = this.active
    if (!a) return null
    const t = a.torrent.stats()
    const h = a.hls?.status()
    // See flushTransfer(): lifetime accounting uses wire-level `received`, not disk-verified `downloaded`.
    const { downloaded: lifetimeDownloaded, uploaded: lifetimeUploaded } = this.lifetime(a.torrentId, a.torrent)
    return {
      sessionId: a.id,
      torrentId: a.torrentId,
      tmdbId: a.tmdbId,
      name: this.deps.releases.find(a.torrentId)?.release.name ?? null,
      sizeBytes: a.torrent.video.length,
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
      encoding: h?.encoding ?? false,
      paused: h?.paused ?? false,
      segmentsDone: h?.segmentsDone ?? 0,
      durationSec: a.info?.duration ?? 0,
      storage: t.storage,
      seeding: this.seeding.has(a.torrentId),
    }
  }

  /**
   * Live on-disk usage for the active and the seeding torrents (their `cache_entries.bytes` rows
   * are only refreshed on end()/pause, so they'd read 0 / stale while open). Must not refresh the
   * idle timer.
   */
  async liveDiskUsage(): Promise<{ torrentId: string; bytes: number }[]> {
    const open = new Map(this.seeding)
    if (this.active) open.set(this.active.torrentId, this.active.torrent)
    return Promise.all([...open].map(async ([torrentId, t]) => ({ torrentId, bytes: await diskUsage(t.dir) })))
  }

  /**
   * Deletes a non-active cached torrent. The active torrent can't be removed (VIP, no hit-and-run).
   * Shares the start() queue — see the comment on start() for why.
   */
  removeCached(torrentId: string): Promise<'removed' | 'active' | 'not_found'> {
    return this.enqueue(async () => {
      if (this.active?.torrentId === torrentId) return 'active'
      // Deleting a seeding torrent stops seeding it first.
      const seeding = this.seeding.get(torrentId)
      if (seeding) {
        this.flushTransfer(torrentId, seeding)
        this.seeding.delete(torrentId)
        await this.closeTorrent(torrentId)
      }
      return (await this.deps.cache.remove(torrentId)) ? 'removed' : 'not_found'
    })
  }

  sweepIdle(): Promise<void> {
    return this.enqueue(async () => {
      const a = this.active
      if (a && this.now() - a.lastSeen > (this.deps.idleMs ?? 120_000)) await this.endInner(a.id)
      // Seeding torrents stay open indefinitely: persist their transfer totals periodically.
      for (const [id, t] of this.seeding) this.flushTransfer(id, t)
    })
  }

  activeTorrentIds(): Set<string> {
    return new Set(this.active ? [this.active.torrentId] : [])
  }

  /** Torrents whose files must not be deleted: the playing one and every seeding one. */
  private protectedIds(): Set<string> {
    return new Set([...this.activeTorrentIds(), ...this.seeding.keys()])
  }

  clearCache(): Promise<string[]> {
    return this.deps.cache.clear(this.protectedIds())
  }

  async shutdown(): Promise<void> {
    // Not queued: a start() stuck on nCore/peers must not hold up process exit.
    if (this.active) await this.endInner(this.active.id)
    for (const [id, t] of this.seeding) this.flushTransfer(id, t)
  }

  private get(sessionId: string, touch = true): Active {
    const a = this.active
    if (!a || a.id !== sessionId) throw new NotFoundError('Playback session not found')
    if (touch) a.lastSeen = this.now()
    return a
  }

  private hls(sessionId: string): HlsLike {
    const a = this.get(sessionId)
    if (!a.hls) throw new NotFoundError('Playback session is not ready')
    return a.hls
  }

  private resumePosition(tmdbId: number, duration: number): number {
    const p = this.deps.progress.get(tmdbId)
    if (!p || p.watched || p.position > duration - 60) return 0
    return p.position
  }
}
