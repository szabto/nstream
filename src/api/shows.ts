import type { FastifyInstance } from 'fastify'
import { NotFoundError } from '../errors.ts'
import type { ImdbScores } from '../library/imdbScores.ts'
import type { SeasonDetails, ShowDetails, TmdbClient } from '../tmdb/client.ts'

export interface ShowPage {
  show: ShowDetails
  imdb: { rating: number; votes: number } | null
}

export interface ShowsDeps {
  tmdb: Pick<TmdbClient, 'showDetails' | 'season'>
  /** The TV-id IMDb scores (table tmdb_tv_imdb). */
  imdb?: Pick<ImdbScores, 'forImdb' | 'remember'>
}

const idOf = (v: string): number => {
  if (!/^\d+$/.test(v)) throw new NotFoundError('Unknown show')
  return Number(v)
}

export function registerShowRoutes(app: FastifyInstance, deps: ShowsDeps): void {
  app.get<{ Params: { id: string } }>('/api/shows/:id', async (req): Promise<ShowPage> => {
    const id = idOf(req.params.id)
    const show = await deps.tmdb.showDetails(id).catch((err: unknown) => {
      if (err instanceof Error && /HTTP 404/.test(err.message)) throw new NotFoundError('Unknown show')
      throw err
    })
    deps.imdb?.remember(id, show.imdbId)
    const score = deps.imdb?.forImdb(show.imdbId) ?? null
    return { show, imdb: score ? { rating: score.rating, votes: score.votes } : null }
  })

  app.get<{ Params: { id: string; n: string } }>('/api/shows/:id/season/:n', async (req): Promise<SeasonDetails> => {
    const id = idOf(req.params.id)
    if (!/^\d+$/.test(req.params.n)) throw new NotFoundError('Unknown season')
    try {
      return await deps.tmdb.season(id, Number(req.params.n))
    } catch (err) {
      if (err instanceof Error && /HTTP 404/.test(err.message)) throw new NotFoundError('Unknown season')
      throw err
    }
  })
}
