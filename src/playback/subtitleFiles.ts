import { isVideoFile } from '../torrent/engine.ts'

const EPISODE = /s(\d{1,2})[ ._-]?e(\d{1,3})|(\d{1,2})x(\d{2})/i

function episodeKey(s: string): string | null {
  const m = EPISODE.exec(s)
  if (!m) return null
  return `${Number(m[1] ?? m[3])}x${Number(m[2] ?? m[4])}`
}

const dirOf = (p: string) => p.slice(0, p.lastIndexOf('/') + 1)
const stem = (name: string) => name.replace(/\.[^.]+$/, '').toLowerCase()

/**
 * External subtitle files that belong to the played video. A movie torrent (one video) keeps all
 * of them; in a pack, a subtitle belongs to an episode when it carries the video's base name or
 * its SxxEyy, or sits in a folder holding only that video.
 */
export function subtitlesForFile(files: { name: string; path: string }[], subtitleIndexes: number[], videoIndex: number): number[] {
  const videos = files.filter((f) => isVideoFile(f.name) && !/sample/i.test(f.path))
  if (videos.length <= 1) return subtitleIndexes
  const video = files[videoIndex]
  const base = stem(video.name)
  const ep = episodeKey(video.path)
  const dir = dirOf(video.path)
  const aloneInDir = videos.filter((v) => dirOf(v.path) === dir).length === 1
  return subtitleIndexes.filter((i) => {
    const s = files[i]
    const sName = s.name.toLowerCase()
    if (sName.startsWith(base)) return true
    const sEp = episodeKey(s.path)
    if (sEp) return sEp === ep
    return aloneInDir && dirOf(s.path) === dir
  })
}
