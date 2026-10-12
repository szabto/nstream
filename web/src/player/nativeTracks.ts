import type { AudioTrack, SubtitleTrack } from '../api.ts'
import type { AvTrack } from './avplay.ts'

/*
 * AVPlay numbers tracks itself and doesn't expose the container's stream indices, so a server
 * track (ffprobe stream index) is matched to an AVPlay track by its position among tracks of the
 * same type. That is only trusted when both sides list the same number of tracks.
 */

const byIndex = <T extends { index: number }>(a: T[]): T[] => [...a].sort((x, y) => x.index - y.index)

/** AVPlay AUDIO index for the server's audio track `audioIndex`, or null when it can't be mapped. */
export function avAudioIndex(audio: AudioTrack[], audioIndex: number, av: AvTrack[]): number | null {
  const pos = byIndex(audio).findIndex((t) => t.index === audioIndex)
  if (pos < 0 || av.length !== audio.length) return null
  return byIndex(av)[pos]?.index ?? null
}

/**
 * AVPlay TEXT index for an embedded text subtitle, or null (external / image track, or counts
 * that don't line up). AVPlay may list every embedded subtitle stream, or only the text ones.
 */
export function avTextIndex(subtitles: SubtitleTrack[], id: string, av: AvTrack[]): number | null {
  const track = subtitles.find((t) => t.id === id)
  if (!track || track.external || track.kind !== 'text') return null
  const embedded = byIndex(subtitles.filter((t) => !t.external))
  const embeddedText = embedded.filter((t) => t.kind === 'text')
  const sorted = byIndex(av)
  const list = sorted.length === embedded.length ? embedded : sorted.length === embeddedText.length ? embeddedText : null
  if (!list) return null
  const pos = list.findIndex((t) => t.id === id)
  return pos < 0 ? null : (sorted[pos]?.index ?? null)
}
