import { SEGMENT_SECONDS } from './ffmpegArgs.ts'

export function segmentCount(duration: number): number {
  return Math.max(1, Math.ceil(duration / SEGMENT_SECONDS - 1e-6))
}

export function buildVodPlaylist(duration: number, segmentUrl: (n: number) => string): string {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${SEGMENT_SECONDS + 1}`, '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD']
  const count = segmentCount(duration)
  for (let n = 0; n < count; n++) {
    const d = Math.min(SEGMENT_SECONDS, duration - n * SEGMENT_SECONDS)
    lines.push(`#EXTINF:${d.toFixed(3)},`, segmentUrl(n))
  }
  lines.push('#EXT-X-ENDLIST', '')
  return lines.join('\n')
}
