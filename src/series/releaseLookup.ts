import type { ReleaseService } from '../library/releases.ts'
import type { SeriesReleaseService } from './releases.ts'

/** Movie releases first, then series releases — the playback manager's `.torrent` / name lookup. */
export function combinedReleases(
  movies: Pick<ReleaseService, 'downloadUrl' | 'find'>,
  series: Pick<SeriesReleaseService, 'downloadUrl' | 'find'>,
): Pick<ReleaseService, 'downloadUrl' | 'find'> {
  return {
    downloadUrl: (id) => movies.downloadUrl(id) ?? series.downloadUrl(id),
    find: (id) => {
      const m = movies.find(id)
      if (m) return m
      const s = series.find(id)
      return s ? { tmdbId: s.showId, release: s.release } : null
    },
  }
}
