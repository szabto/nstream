export function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) sec = 0
  const s = Math.floor(sec)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`
}

export function formatRuntime(min: number | null): string {
  if (!min) return ''
  const h = Math.floor(min / 60)
  const m = min % 60
  return h > 0 ? `${h}h ${m}m` : `${m}m`
}

export function formatBytes(n: number): string {
  const gb = n / 1024 ** 3
  if (gb >= 1) return `${gb.toFixed(1)} GB`
  return `${Math.round(n / 1024 ** 2)} MB`
}

export function formatSpeed(bytesPerSec: number): string {
  const mb = bytesPerSec / 1024 ** 2
  if (mb >= 1) return `${mb.toFixed(1)} MB/s`
  return `${Math.round(bytesPerSec / 1024)} KB/s`
}

export function tmdbImage(path: string | null, size: 'w185' | 'w300' | 'w342' | 'w500' | 'w780' | 'w1280' | 'original'): string | null {
  return path ? `https://image.tmdb.org/t/p/${size}${path}` : null
}

export function formatRelative(ms: number, now: number = Date.now()): string {
  const sec = Math.max(0, Math.floor((now - ms) / 1000))
  if (sec < 60) return 'just now'
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m ago`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr}h ago`
  const day = Math.floor(hr / 24)
  return `${day}d ago`
}

/** IMDb vote counts: compact for cards (2.1M, 512K), full on the movie page (512,341). */
export function formatVotes(votes: number, style: 'compact' | 'full' = 'compact'): string {
  if (style === 'full') return votes.toLocaleString('en-US')
  if (votes >= 1_000_000) return `${(votes / 1_000_000).toFixed(1)}M`
  if (votes >= 1_000) return `${Math.round(votes / 1_000)}K`
  return String(votes)
}
