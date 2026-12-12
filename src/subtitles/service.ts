import fs from 'node:fs'
import path from 'node:path'
import { NotFoundError } from '../errors.ts'
import { srtToVtt } from '../shared/vtt.ts'
import type { TmdbClient } from '../tmdb/client.ts'
import type { StreamableFile } from '../torrent/engine.ts'
import type { SubtitleTrack } from '../transcode/probe.ts'
import { movieHash, SubtitleProviderError } from './opensubtitles.ts'
import type { OpenSubtitlesClient, SubtitleCandidate } from './opensubtitles.ts'

/** What a playback session knows about the video it plays. */
export interface SubtitleContext {
  tmdbId: number
  torrentId: string
  fileIndex: number
  episode: { season: number; number: number } | null
  file: StreamableFile
  /** The nCore release name (best match signal after the file hash). */
  releaseName: string | null
}

export interface RankedCandidate extends SubtitleCandidate {
  /** 0–100: how well the subtitle's release name matches the playing release. */
  score: number
  /** Already saved for this file. */
  saved: boolean
}

interface Meta {
  fileId: number
  release: string
  language: string
  hashMatch: boolean
  savedAt: number
}

export interface SubtitleServiceOptions {
  dir: string
  provider: Pick<OpenSubtitlesClient, 'search' | 'download' | 'configured'>
  tmdb: Pick<TmdbClient, 'details' | 'showDetails'>
  /** ISO 639-1 codes to search, e.g. ['hu']. */
  languages?: () => string[]
  hash?: (file: StreamableFile) => Promise<string | null>
}

const LANG3: Record<string, string> = { hu: 'hun', en: 'eng' }
const safe = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '_')

/** Release-name tokens that identify an encode: group, source, resolution, codec, edition. */
function tokens(name: string): Set<string> {
  const base = name.replace(/\.[a-z0-9]{2,4}$/i, '').toLowerCase()
  return new Set(base.split(/[^a-z0-9]+/).filter((t) => t.length > 1 && !/^(19|20)\d\d$/.test(t)))
}

const SOURCES = ['bluray', 'bdrip', 'brrip', 'remux', 'web', 'webrip', 'webdl', 'hdtv', 'dvdrip', 'hdrip', 'amzn', 'nf', 'dsnp', 'hmax', 'atvp', 'itunes', 'it']

export function releaseScore(sub: string, release: string | null): number {
  if (!release) return 0
  const a = tokens(sub)
  const b = tokens(release.replace(/web-dl/gi, 'webdl'))
  if (a.size === 0 || b.size === 0) return 0
  a.forEach((t) => { if (t === 'dl' && a.has('web')) a.add('webdl') })
  let score = 0
  // Release group (last token of a scene name) is the strongest signal: same group = same cut.
  const group = release.replace(/\.[a-z0-9]{2,4}$/i, '').split(/[-.\s]/).pop()?.toLowerCase()
  if (group && group.length > 1 && a.has(group)) score += 50
  const shared = [...b].filter((t) => a.has(t))
  score += Math.min(30, shared.filter((t) => SOURCES.includes(t)).length * 15)
  score += Math.min(20, Math.round((shared.length / b.size) * 20))
  return Math.min(100, score)
}

/** Hash match first (frame-exact timing), then release similarity, human over machine translation, popularity. */
export function rankCandidates(list: SubtitleCandidate[], release: string | null): (SubtitleCandidate & { score: number })[] {
  return list
    .map((c) => ({ ...c, score: c.hashMatch ? 100 : releaseScore(c.release, release) }))
    .sort((x, y) =>
      Number(y.hashMatch) - Number(x.hashMatch) ||
      Number(x.machineTranslated) - Number(y.machineTranslated) ||
      y.score - x.score ||
      Number(y.trusted) - Number(x.trusted) ||
      y.downloads - x.downloads,
    )
}

export class SubtitleService {
  private readonly o: SubtitleServiceOptions
  private readonly hashes = new Map<string, Promise<string | null>>()

  constructor(opts: SubtitleServiceOptions) {
    this.o = opts
  }

  configured(): boolean {
    return this.o.provider.configured()
  }

  private folder(torrentId: string, fileIndex: number): string {
    return path.join(this.o.dir, safe(torrentId), String(fileIndex))
  }

  /** Subtitles downloaded earlier for this exact file, as player tracks (`dl-<fileId>`). */
  list(torrentId: string, fileIndex: number): SubtitleTrack[] {
    const dir = this.folder(torrentId, fileIndex)
    let names: string[]
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'))
    } catch {
      return []
    }
    const metas = names.flatMap((n) => {
      try {
        return [JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')) as Meta]
      } catch {
        return []
      }
    })
    return metas.sort((a, b) => a.savedAt - b.savedAt).map(toTrack)
  }

  read(torrentId: string, fileIndex: number, trackId: string): string {
    const m = /^dl-(\d+)$/.exec(trackId)
    if (!m) throw new NotFoundError(`Unknown subtitle ${trackId}`)
    try {
      return fs.readFileSync(path.join(this.folder(torrentId, fileIndex), `${m[1]}.vtt`), 'utf8')
    } catch {
      throw new NotFoundError(`Subtitle ${trackId} is not downloaded`)
    }
  }

  async search(ctx: SubtitleContext): Promise<RankedCandidate[]> {
    if (!this.configured()) throw new SubtitleProviderError('not_configured', 'Add an OpenSubtitles API key in Settings to search for subtitles')
    const [imdbId, hash] = await Promise.all([this.imdbOf(ctx), this.hashOf(ctx)])
    const languages = this.o.languages?.() ?? ['hu']
    let found = await this.o.provider.search({ imdbId, moviehash: hash, episode: ctx.episode, languages })
    // Nothing for the title (wrong/missing IMDb id on their side): one more try by hash alone.
    if (found.length === 0 && hash && imdbId) found = await this.o.provider.search({ imdbId: null, moviehash: hash, languages })
    const saved = new Set(this.list(ctx.torrentId, ctx.fileIndex).map((t) => t.index))
    const seen = new Set<number>()
    return rankCandidates(found, ctx.releaseName ?? ctx.file.name)
      .filter((c) => !seen.has(c.fileId) && seen.add(c.fileId))
      .slice(0, 40)
      .map((c) => ({ ...c, saved: saved.has(c.fileId) }))
  }

  /** Downloads one subtitle for this file, converts it to WebVTT and keeps it next to the others. */
  async download(ctx: SubtitleContext, candidate: Pick<SubtitleCandidate, 'fileId' | 'release' | 'language' | 'hashMatch'>): Promise<SubtitleTrack> {
    const dir = this.folder(ctx.torrentId, ctx.fileIndex)
    const vttPath = path.join(dir, `${candidate.fileId}.vtt`)
    if (!fs.existsSync(vttPath)) {
      const srt = await this.o.provider.download(candidate.fileId)
      const vtt = /^WEBVTT/.test(srt.trimStart()) ? srt : srtToVtt(srt)
      if (!/-->/.test(vtt)) throw new SubtitleProviderError('failed', 'The downloaded subtitle has no cues')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(vttPath, vtt)
    }
    const meta: Meta = { fileId: candidate.fileId, release: candidate.release, language: candidate.language, hashMatch: candidate.hashMatch, savedAt: Date.now() }
    fs.writeFileSync(path.join(dir, `${candidate.fileId}.json`), JSON.stringify(meta))
    return toTrack(meta)
  }

  remove(torrentId: string, fileIndex: number, trackId: string): void {
    const m = /^dl-(\d+)$/.exec(trackId)
    if (!m) throw new NotFoundError(`Unknown subtitle ${trackId}`)
    const dir = this.folder(torrentId, fileIndex)
    for (const ext of ['vtt', 'json']) fs.rmSync(path.join(dir, `${m[1]}.${ext}`), { force: true })
  }

  private async imdbOf(ctx: SubtitleContext): Promise<string | null> {
    const d = ctx.episode ? await this.o.tmdb.showDetails(ctx.tmdbId) : await this.o.tmdb.details(ctx.tmdbId)
    return d.imdbId ?? null
  }

  private hashOf(ctx: SubtitleContext): Promise<string | null> {
    const key = `${ctx.torrentId}/${ctx.fileIndex}`
    let p = this.hashes.get(key)
    if (!p) {
      // Head and tail are pinned by the torrent engine, so this is normally instant; never block the search on it.
      p = withTimeout((this.o.hash ?? movieHash)(ctx.file), 20_000).catch(() => null)
      this.hashes.set(key, p)
      void p.then((h) => { if (h === null) this.hashes.delete(key) })
    }
    return p
  }
}

function toTrack(m: Meta): SubtitleTrack {
  const lang = LANG3[m.language] ?? (m.language || null)
  return {
    id: `dl-${m.fileId}`,
    index: m.fileId,
    lang,
    codec: 'webvtt',
    title: `${m.hashMatch ? '✓ ' : ''}${m.release || 'OpenSubtitles'} (downloaded)`,
    forced: false,
    kind: 'text',
    external: true,
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms)
    p.then((v) => { clearTimeout(t); resolve(v) }, (e) => { clearTimeout(t); reject(e) })
  })
}
