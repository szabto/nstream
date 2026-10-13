import type { FastifyInstance } from 'fastify'
import type { Db } from '../db/index.ts'
import { NcoreAuthError } from '../errors.ts'
import { getAvailability } from '../library/availability.ts'
import type { ProgressStore } from '../library/progress.ts'
import type { ReleaseService, ReleaseSnapshot } from '../library/releases.ts'
import { groupByResolution, pickDefault } from '../ncore/ranking.ts'
import { downloadBadges } from '../playback/downloads.ts'
import type { RankPrefs, ReleaseGroup } from '../ncore/ranking.ts'
import type { TmdbClient } from '../tmdb/client.ts'
import type { ImdbScores } from '../library/imdbScores.ts'

export interface ReleasesPayload {
  groups: ReleaseGroup[]
  defaultTorrentId: string | null
  fetchedAt: number | null
  error?: 'refresh_failed'
}

export interface MoviesDeps {
  tmdb: Pick<TmdbClient, 'details'>
  releases: ReleaseService
  progress: ProgressStore
  db: Db
  getPrefs: () => RankPrefs
  imdb?: Pick<ImdbScores, 'forImdb' | 'remember'>
}

function payload(snap: ReleaseSnapshot, prefs: RankPrefs): ReleasesPayload {
  return {
    groups: groupByResolution(snap.releases, prefs),
    defaultTorrentId: pickDefault(snap.releases, prefs)?.torrentId ?? null,
    fetchedAt: snap.fetchedAt,
  }
}

export function registerMovieRoutes(app: FastifyInstance, deps: MoviesDeps): void {
  const { tmdb, releases, progress, db, getPrefs } = deps

  app.get<{ Params: { id: string } }>('/api/movies/:id', async (req) => {
    const id = Number(req.params.id)
    const movie = await tmdb.details(id)
    deps.imdb?.remember(id, movie.imdbId)
    const score = deps.imdb?.forImdb(movie.imdbId) ?? null
    return {
      movie,
      releases: payload(releases.cached(id), getPrefs()),
      progress: progress.get(id),
      availability: getAvailability(db, [id]).get(id) ?? null,
      imdb: score ? { rating: score.rating, votes: score.votes } : null,
      download: downloadBadges(db, [id]).get(id) ?? null,
    }
  })

  app.get<{ Params: { id: string } }>('/api/movies/:id/releases', async (req) => {
    const id = Number(req.params.id)
    const movie = await tmdb.details(id)
    try {
      const snap = await releases.refresh({ tmdbId: id, imdbId: movie.imdbId, title: movie.title, originalTitle: movie.originalTitle, year: movie.year })
      return payload(snap, getPrefs())
    } catch (err) {
      if (err instanceof NcoreAuthError) throw err
      req.log.warn({ err: String(err) }, 'nCore refresh failed')
      return { ...payload(releases.cached(id), getPrefs()), error: 'refresh_failed' }
    }
  })

  app.post<{ Params: { id: string }; Body: { watched: boolean } }>(
    '/api/movies/:id/watched',
    { schema: { body: { type: 'object', required: ['watched'], properties: { watched: { type: 'boolean' } } } } },
    async (req) => progress.setWatched(Number(req.params.id), req.body.watched),
  )
}
