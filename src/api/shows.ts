import type { FastifyInstance } from 'fastify'
import { NcoreAuthError, NotFoundError } from '../errors.ts'
import { groupByResolution } from '../ncore/ranking.ts'
import type { RankPrefs } from '../ncore/ranking.ts'
import type { Release, Resolution } from '../ncore/types.ts'
import type { ReleaseKind } from '../series/episodes.ts'
import { nextEpisodeOf, nextUpAired } from '../series/nextUp.ts'
import type { EpisodeProgress, EpisodeProgressStore } from '../series/progress.ts'
import type { SeriesReleaseService } from '../series/releases.ts'
import { pickEpisodeVersion } from '../series/versions.ts'
import type { EpisodeVersion } from '../series/versions.ts'
import type { Episode, SeasonDetails, ShowDetails, TmdbClient } from '../tmdb/client.ts'
import type { ImdbScores } from '../library/imdbScores.ts'

export interface ShowPage {
  show: ShowDetails
  imdb: { rating: number; votes: number } | null
  /** What Play plays (null: the last episode is watched). */
  nextUp: { season: number; number: number; position: number } | null
  /** Season → watched episodes. */
  watchedCounts: Record<number, number>
}

export interface EpisodeRow extends Episode {
  progress: EpisodeProgress | null
  /** A seeded release contains it. */
  available: boolean
  defaultTorrentId: string | null
  /** The default version's episode file size. */
  sizeBytes: number | null
}

export interface SeasonPage extends Omit<SeasonDetails, 'episodes'> {
  episodes: EpisodeRow[]
  error?: 'refresh_failed'
}

export interface EpisodeRelease extends Release {
  fileIndex: number
  packKind: ReleaseKind
}

export interface EpisodeReleasesPayload {
  groups: { resolution: Resolution; releases: EpisodeRelease[] }[]
  defaultTorrentId: string | null
  /** The episode's TMDB title (null: unknown or TMDB unavailable). */
  episodeName: string | null
}

/** The episode after the playing one, and the release to play it from. */
export interface NextEpisode {
  season: number
  number: number
  name: string | null
  torrentId: string
}

export interface ShowsDeps {
  tmdb: Pick<TmdbClient, 'showDetails' | 'season'>
  /** The TV-id IMDb scores (table tmdb_tv_imdb). */
  imdb?: Pick<ImdbScores, 'forImdb' | 'remember'>
  series: Pick<SeriesReleaseService, 'refreshIfStale' | 'prepareSeason' | 'seasonVersions' | 'versions' | 'candidates' | 'readFiles' | 'fileFor'>
  episodes: EpisodeProgressStore
  getPrefs: () => RankPrefs
}

const tmdb404 = <T>(p: Promise<T>, what: string): Promise<T> => p.catch((err: unknown) => {
  if (err instanceof Error && /HTTP 404/.test(err.message)) throw new NotFoundError(`Unknown ${what}`)
  throw err
})

const num = (v: string, what: string): number => {
  if (!/^\d+$/.test(v)) throw new NotFoundError(`Unknown ${what}`)
  return Number(v)
}

/** The release this show was last played from (keeps a pack across episodes). */
const lastTorrent = (history: EpisodeProgress[]): string | null => history.find((p) => p.torrentId)?.torrentId ?? null

const asRelease = (v: EpisodeVersion): EpisodeRelease => ({ ...v.release, sizeBytes: v.sizeBytes, fileIndex: v.fileIndex, packKind: v.kind })

export function registerShowRoutes(app: FastifyInstance, deps: ShowsDeps): void {
  app.get<{ Params: { id: string } }>('/api/shows/:id', async (req): Promise<ShowPage> => {
    const id = num(req.params.id, 'show')
    const show = await tmdb404(deps.tmdb.showDetails(id), 'show')
    deps.imdb?.remember(id, show.imdbId)
    const score = deps.imdb?.forImdb(show.imdbId) ?? null
    return {
      show,
      imdb: score ? { rating: score.rating, votes: score.votes } : null,
      nextUp: await nextUpAired(deps.episodes.forShow(id), show.seasons, (n) => deps.tmdb.season(id, n).then((s) => s.episodes, () => [])),
      watchedCounts: Object.fromEntries(deps.episodes.watchedCounts(id)),
    }
  })

  app.get<{ Params: { id: string; n: string } }>('/api/shows/:id/season/:n', async (req): Promise<SeasonPage> => {
    const id = num(req.params.id, 'show')
    const n = num(req.params.n, 'season')
    const [show, season] = await Promise.all([tmdb404(deps.tmdb.showDetails(id), 'show'), tmdb404(deps.tmdb.season(id, n), 'season')])
    let error: 'refresh_failed' | undefined
    try {
      await deps.series.refreshIfStale({ id, imdbId: show.imdbId, title: show.title, originalTitle: show.originalTitle })
      await deps.series.prepareSeason(id, n, deps.getPrefs())
    } catch (err) {
      if (err instanceof NcoreAuthError) throw err
      req.log.warn({ err: String(err) }, 'series releases refresh failed')
      error = 'refresh_failed'
    }
    const prefs = deps.getPrefs()
    const last = lastTorrent(deps.episodes.forShow(id))
    const versions = deps.series.seasonVersions(id, n)
    const progress = deps.episodes.forSeason(id, n)
    const episodes = season.episodes.map((e): EpisodeRow => {
      const best = pickEpisodeVersion(versions.get(e.number) ?? [], prefs, last)
      return { ...e, progress: progress.get(e.number) ?? null, available: best !== null, defaultTorrentId: best?.release.torrentId ?? null, sizeBytes: best?.sizeBytes ?? null }
    })
    return { ...season, episodes, ...(error ? { error } : {}) }
  })

  app.get<{ Params: { id: string; s: string; e: string } }>('/api/shows/:id/episode/:s/:e/releases', async (req): Promise<EpisodeReleasesPayload> => {
    const id = num(req.params.id, 'show')
    const s = num(req.params.s, 'season')
    const e = num(req.params.e, 'episode')
    // The version picker lists every candidate: read the file lists not read yet (cap: 15 per request).
    for (const r of deps.series.candidates(id, s).slice(0, 15)) await deps.series.readFiles(r.release.torrentId)
    const prefs = deps.getPrefs()
    const versions = deps.series.versions(id, s, e)
    const best = pickEpisodeVersion(versions, prefs, lastTorrent(deps.episodes.forShow(id)))
    const byId = new Map(versions.map((v) => [v.release.torrentId, v]))
    const groups = groupByResolution(versions.map((v) => v.release), prefs).map((g) => ({
      resolution: g.resolution,
      releases: g.releases.map((r) => asRelease(byId.get(r.torrentId)!)),
    }))
    const episodeName = await deps.tmdb.season(id, s).then((x) => x.episodes.find((ep) => ep.number === e)?.name ?? null, () => null)
    return { groups, defaultTorrentId: best?.release.torrentId ?? null, episodeName }
  })

  app.post<{ Params: { id: string; s: string; e: string }; Body: { watched: boolean } }>(
    '/api/shows/:id/episode/:s/:e/watched',
    { schema: { body: { type: 'object', required: ['watched'], properties: { watched: { type: 'boolean' } } } } },
    async (req) => deps.episodes.setWatched({ showId: num(req.params.id, 'show'), season: num(req.params.s, 'season'), number: num(req.params.e, 'episode') }, req.body.watched),
  )

  app.get<{ Params: { id: string; s: string; e: string }; Querystring: { torrent?: string } }>('/api/shows/:id/episode/:s/:e/next', async (req): Promise<{ next: NextEpisode | null }> => {
    const id = num(req.params.id, 'show')
    const s = num(req.params.s, 'season')
    const e = num(req.params.e, 'episode')
    const [show, season] = await Promise.all([tmdb404(deps.tmdb.showDetails(id), 'show'), tmdb404(deps.tmdb.season(id, s), 'season')])
    const n = nextEpisodeOf({ season: s, number: e }, season.episodes.map((x) => x.number), show.seasons)
    if (!n) return { next: null }
    const nextSeason = n.season === s ? season : await deps.tmdb.season(id, n.season).catch(() => null)
    const name = nextSeason?.episodes.find((x) => x.number === n.number)?.name ?? null
    // The playing pack first: the next episode continues in the same torrent.
    const current = req.query.torrent
    if (current && deps.series.fileFor(current, n.season, n.number) !== null) return { next: { ...n, name, torrentId: current } }
    try {
      await deps.series.prepareSeason(id, n.season, deps.getPrefs())
    } catch (err) {
      if (err instanceof NcoreAuthError) throw err
      req.log.warn({ err: String(err) }, 'next episode: series file lists')
    }
    const best = pickEpisodeVersion(deps.series.versions(id, n.season, n.number), deps.getPrefs(), lastTorrent(deps.episodes.forShow(id)))
    return { next: best ? { ...n, name, torrentId: best.release.torrentId } : null }
  })
}
