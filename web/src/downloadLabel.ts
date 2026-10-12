import type { DownloadBadge, DownloadState } from '../../src/playback/downloads.ts'

const pct = (p: number) => `${Math.floor(Math.min(1, Math.max(0, p)) * 100)}%`

/** Movie card badge: "⬇ 45%" while queued/downloading, "Downloaded" when complete; null without a download. */
export function downloadBadge(d: DownloadBadge | null): string | null {
  if (!d) return null
  if (d.state === 'complete') return 'Downloaded'
  if (d.state === 'error') return '⬇ failed'
  return `⬇ ${pct(d.progress)}${d.state === 'paused' ? ' · paused' : ''}`
}

/** A download's state for the movie page / Torrents page. */
export function downloadStateText(d: { state: DownloadState; progress: number; waiting?: boolean }): string {
  if (d.state === 'active' && d.waiting) return 'Waiting — reopens on disk when playback ends'
  switch (d.state) {
    case 'queued':
      return 'Queued'
    case 'active':
      return `Downloading · ${pct(d.progress)}`
    case 'paused':
      return `Paused · ${pct(d.progress)}`
    case 'complete':
      return 'Downloaded · seeding'
    case 'error':
      return 'Failed'
  }
}

/** "3h 25m" / "12m" / "1m"; "—" when unknown. */
export function formatEta(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec)) return '—'
  const min = Math.max(1, Math.ceil(sec / 60))
  const h = Math.floor(min / 60)
  return h > 0 ? `${h}h ${min % 60}m` : `${min}m`
}
