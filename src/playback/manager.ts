import crypto from 'node:crypto'
import path from 'node:path'
import { NotFoundError } from '../errors.ts'
import type { ProgressStore } from '../library/progress.ts'
import type { ReleaseService } from '../library/releases.ts'
import type { NcoreClient } from '../ncore/client.ts'
import type { Lang } from '../ncore/types.ts'
import { srtToVtt } from '../shared/vtt.ts'
import type { OpenedTorrent, StreamableFile, TorrentEngine } from '../torrent/engine.ts'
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
  getSettings: () => { lang: Lang; cacheLimitGb: number }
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
}

const GB = 1024 ** 3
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
    let torrent: OpenedTorrent
    let info: MediaInfo | null = null
    let keyframes: number[] | null | undefined
    if (prev && prev.torrentId === req.torrentId) {
      torrent = prev.torrent
      info = prev.info
      keyframes = prev.keyframes
      await prev.hls?.stop()
      this.active = null
    } else {
      if (prev) await this.end(prev.id)
      const url = this.deps.releases.downloadUrl(req.torrentId)
      if (!url) throw new NotFoundError(`Unknown release ${req.torrentId}`)
      const buf = await this.deps.ncore.downloadTorrent(url)
      torrent = await this.deps.engine.open(buf, req.torrentId)
    }

    const id = crypto.randomUUID()
    const entry: Active = { id, tmdbId: req.tmdbId, torrentId: req.torrentId, torrent, info, keyframes, subtitles: [], hls: null, lastSeen: this.now() }
    this.active = entry

    if (!entry.info) {
      try {
        entry.info = await this.probeFn(`${this.deps.internalBaseUrl}/internal/file/${id}`)
      } catch (err) {
        // Leave no half-initialised (hls: null) entry behind: tear it down like end() would.
        await this.end(id)
        throw err
      }
    }
    const media = entry.info
    entry.subtitles = [...media.subtitles, ...externalSubtitleTracks(torrent)]

    const settings = this.deps.getSettings()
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

    const startAt = req.startAt ?? this.resumePosition(req.tmdbId, media.duration)
    if (choice.mode !== 'direct') entry.hls.prewarm(entry.hls.segmentAt(startAt))
    const releaseName = this.deps.releases.find(req.torrentId)?.release.name
    this.deps.cache.touch(req.torrentId, torrent.dir, 0, { name: releaseName, tmdbId: req.tmdbId, sizeBytes: torrent.video.length })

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

  /** The original video file for direct play. Viewer traffic: refreshes the idle timer. */
  directFile(sessionId: string): StreamableFile {
    return this.get(sessionId).torrent.video
  }

  playlist(sessionId: string): string {
    return this.hls(sessionId).playlist((n) => `seg/${n}.ts`)
  }

  segment(sessionId: string, n: number): Promise<string> {
    return this.hls(sessionId).getSegment(n)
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
    this.deps.progress.save({ tmdbId: a.tmdbId, torrentId: a.torrentId, imdbId: this.deps.releases.find(a.torrentId)?.release.imdbId ?? null, position, duration })
  }

  async end(sessionId: string): Promise<void> {
    const a = this.active
    if (!a || a.id !== sessionId) return
    this.active = null
    await a.hls?.stop()
    const stats = a.torrent.stats()
    await this.deps.engine.close(a.torrentId)
    this.deps.cache.touch(a.torrentId, a.torrent.dir, await diskUsage(a.torrent.dir))
    // `stats.downloaded` is disk-verified data (inflated to the full file size on a reopen with
    // nothing re-fetched); `received` is actual wire bytes this session, which is what must be
    // added to the lifetime total to avoid double-counting across close/reopen cycles.
    this.deps.cache.addTransfer(a.torrentId, stats.received, stats.uploaded)
    await this.deps.cache.evict(this.deps.getSettings().cacheLimitGb * GB, this.activeTorrentIds())
  }

  /** Snapshot of the one live torrent for the status page. Must not refresh the idle timer. */
  activeTorrent(): ActiveTorrent | null {
    const a = this.active
    if (!a) return null
    const t = a.torrent.stats()
    const h = a.hls?.status()
    const entry = this.deps.cache.all().find((e) => e.torrentId === a.torrentId)
    // See end(): lifetime accounting uses wire-level `received`, not disk-verified `downloaded`.
    const lifetimeDownloaded = (entry?.downloadedBytes ?? 0) + t.received
    const lifetimeUploaded = (entry?.uploadedBytes ?? 0) + t.uploaded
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
    }
  }

  /**
   * Live on-disk usage for the active torrent (its `cache_entries.bytes` row is only refreshed on
   * end(), so it reads 0 the whole time a torrent is playing). Must not refresh the idle timer.
   */
  async activeDiskUsage(): Promise<{ torrentId: string; bytes: number } | null> {
    const a = this.active
    if (!a) return null
    return { torrentId: a.torrentId, bytes: await diskUsage(a.torrent.dir) }
  }

  /**
   * Deletes a non-active cached torrent. The active torrent can't be removed (VIP, no hit-and-run).
   * Shares the start() queue — see the comment on start() for why.
   */
  removeCached(torrentId: string): Promise<'removed' | 'active' | 'not_found'> {
    return this.enqueue(async () => {
      if (this.active?.torrentId === torrentId) return 'active'
      return (await this.deps.cache.remove(torrentId)) ? 'removed' : 'not_found'
    })
  }

  async sweepIdle(): Promise<void> {
    const a = this.active
    if (a && this.now() - a.lastSeen > (this.deps.idleMs ?? 120_000)) await this.end(a.id)
  }

  activeTorrentIds(): Set<string> {
    return new Set(this.active ? [this.active.torrentId] : [])
  }

  clearCache(): Promise<string[]> {
    return this.deps.cache.clear(this.activeTorrentIds())
  }

  async shutdown(): Promise<void> {
    if (this.active) await this.end(this.active.id)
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
