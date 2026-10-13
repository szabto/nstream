import { episodeOf } from '../series/episodes.ts'
import { isVideoFile } from '../torrent/engine.ts'

function episodeKey(path: string): string | null {
  const e = episodeOf(path)
  return e ? `${e.season}x${e.number}` : null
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
    // The base name, then a separator: "episode 1.hun.srt" belongs to "Episode 1", "episode 10.hun.srt" does not.
    if (sName.startsWith(base) && !/[a-z0-9]/.test(sName.charAt(base.length))) return true
    const sEp = episodeKey(s.path)
    if (sEp) return sEp === ep
    return aloneInDir && dirOf(s.path) === dir
  })
}
