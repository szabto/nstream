export type Lang = 'hu' | 'en'
export type Resolution = '2160p' | '1080p' | '720p' | 'SD'

export const NCORE_MOVIE_CATEGORIES = ['hd_hun', 'hd', 'xvid_hun', 'xvid'] as const
export const NCORE_SERIES_CATEGORIES = ['hdser_hun', 'hdser', 'xvidser_hun', 'xvidser'] as const

/** Raw row of nCore's `torrents.php?...&jsons=true` response. Numbers arrive as strings. */
export interface NcoreResult {
  torrent_id: string
  category: string
  release_name: string
  details_url: string
  download_url: string
  freeleech: boolean
  imdb_id: string | false
  imdb_rating: string | null
  size: string
  type: string
  leechers: string
  seeders: string
}

export interface ParsedRelease {
  resolution: Resolution
  source: string | null
  videoCodec: string | null
  hdr: string[]
  audio: string[]
  flags: string[]
  foreignLanguage: string | null
  group: string | null
  year: number | null
  discImage: boolean
}

/** Browser-safe release (no download URL / passkey). */
export interface Release {
  torrentId: string
  name: string
  category: string
  lang: Lang
  sizeBytes: number
  seeders: number
  leechers: number
  freeleech: boolean
  imdbId: string | null
  parsed: ParsedRelease
}
