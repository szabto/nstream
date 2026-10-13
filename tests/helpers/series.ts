import type { NcoreResult } from '../../src/ncore/types.ts'

export const got = { id: 1399, imdbId: 'tt0944947', title: 'Trónok harca', originalTitle: 'Game of Thrones' }

export function res(id: string, name: string, seeders = 10, category = 'hdser', imdb: string | false = 'tt0944947'): NcoreResult {
  return {
    torrent_id: id, category, release_name: name, details_url: `https://ncore.pro/torrents.php?action=details&id=${id}`,
    download_url: `https://ncore.pro/torrents.php?action=download&id=${id}&key=secret`, freeleech: false,
    imdb_id: imdb, imdb_rating: '9.2', size: '1000', type: 'hdser', leechers: '1', seeders: String(seeders),
  }
}
