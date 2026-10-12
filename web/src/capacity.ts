/** Typical video bitrates (Mbit/s) the settings page sizes the memory window against (spec §15.2). */
export const BITRATE_PRESETS: { label: string; mbps: number }[] = [
  { label: '4K remux', mbps: 80 },
  { label: '4K WEB', mbps: 25 },
  { label: '1080p', mbps: 12 },
  { label: '720p', mbps: 5 },
]

/** Minutes of playback a memory window of `memMb` MB holds at `mbps` Mbit/s. */
export function capacityMinutes(memMb: number, mbps: number): number {
  if (!(memMb > 0) || !(mbps > 0)) return 0
  return (memMb * 8) / (mbps * 60)
}

/** A release's average bitrate in Mbit/s (size ÷ duration), or null when either is unknown. */
export function releaseMbps(sizeBytes: number, durationSec: number): number | null {
  if (!(sizeBytes > 0) || !(durationSec > 0)) return null
  return (sizeBytes * 8) / durationSec / 1e6
}

export function formatMinutes(min: number): string {
  if (min >= 90) return `${(min / 60).toFixed(1)} h`
  if (min >= 10) return `${Math.round(min)} min`
  return `${min.toFixed(1)} min`
}
