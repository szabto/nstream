import { isVideoFile } from '../torrent/engine.ts'

// `(?<![\dx])` / `(?!\d)`: a resolution (1920x1080) is not an episode.
const EPISODE = /s(\d{1,2})[ ._-]?e(\d{1,3})|(?<![\dx])(\d{1,2})x(\d{2})(?!\d)/i
export const MIN_EPISODE_BYTES = 50 * 1024 * 1024

export type ReleaseKind = 'episode' | 'season' | 'multi'

export interface EpisodeFile {
  fileIndex: number
  season: number
  number: number
  size: number
  path: string
}

function match(s: string): { season: number; number: number } | null {
  const m = EPISODE.exec(s)
  if (!m) return null
  return { season: Number(m[1] ?? m[3]), number: Number(m[2] ?? m[4]) }
}

/** The episode a file path names: the file name first, then the folders (`Show.S02/2x05.mkv`). */
export function episodeOf(path: string): { season: number; number: number } | null {
  const name = path.slice(path.lastIndexOf('/') + 1)
  return match(name) ?? match(path)
}

/**
 * What a release name says about its seasons — only a hint for which file lists to read.
 * `S02E05` → one episode; `S03` → one season; `S01-S08` / `S01-03` → those seasons;
 * anything else (COMPLETE, no tag at all) → multi with unknown seasons (= all).
 */
export function classifyRelease(name: string): { kind: ReleaseKind; seasons: number[] | null } {
  const ep = /\bs(\d{1,2})[ ._-]?e\d{1,3}\b/i.exec(name)
  if (ep) return { kind: 'episode', seasons: [Number(ep[1])] }
  const span = /\bs(\d{1,2})[ ._]?-[ ._]?s?(\d{1,2})\b/i.exec(name)
  if (span) {
    const a = Number(span[1])
    const b = Number(span[2])
    if (b >= a) return { kind: 'multi', seasons: Array.from({ length: b - a + 1 }, (_, i) => a + i) }
  }
  const one = /\bs(\d{1,2})\b/i.exec(name)
  if (one) return { kind: 'season', seasons: [Number(one[1])] }
  return { kind: 'multi', seasons: null }
}

/** Episode → file map of a torrent's file list (index = position in `files`). */
export function episodeFiles(files: { path: string; length: number }[]): EpisodeFile[] {
  const best = new Map<string, EpisodeFile>()
  files.forEach((f, fileIndex) => {
    if (!isVideoFile(f.path) || /sample/i.test(f.path) || f.length < MIN_EPISODE_BYTES) return
    const ep = episodeOf(f.path)
    if (!ep) return
    const key = `${ep.season}x${ep.number}`
    const prev = best.get(key)
    if (!prev || f.length > prev.size) best.set(key, { fileIndex, season: ep.season, number: ep.number, size: f.length, path: f.path })
  })
  return [...best.values()].sort((a, b) => a.season - b.season || a.number - b.number)
}
