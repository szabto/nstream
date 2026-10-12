import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'
import type { Config } from './config.ts'
import { registerHealthRoutes } from './api/health.ts'
import { registerSetupRoutes } from './api/setup.ts'
import type { SetupDeps } from './api/setup.ts'
import { registerBrowseRoutes } from './api/browse.ts'
import type { BrowseDeps } from './api/browse.ts'
import { registerMovieRoutes } from './api/movies.ts'
import type { MoviesDeps } from './api/movies.ts'
import { NcoreAuthError, NotConfiguredError, TmdbAuthError, TranscodeError } from './errors.ts'
import { redact } from './log.ts'

export interface AppDeps {
  config: Config
  setup: SetupDeps
  browse: BrowseDeps
  movies: MoviesDeps
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({ logger: { level: 'info' } })

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof NcoreAuthError) return reply.code(401).send({ error: 'ncore_auth', message: err.message })
    if (err instanceof TmdbAuthError) return reply.code(401).send({ error: 'tmdb_auth', message: err.message })
    if (err instanceof NotConfiguredError) return reply.code(409).send({ error: 'not_configured', message: err.message })
    if (err instanceof TranscodeError) return reply.code(500).send({ error: 'transcode', message: err.message })
    const status = (err as unknown as { statusCode?: number }).statusCode ?? 500
    req.log.error({ err: redact(String((err as unknown as Error).stack ?? (err as unknown as Error).message)) }, 'request failed')
    return reply.code(status).send({ error: 'internal', message: redact((err as unknown as Error).message) })
  })

  registerHealthRoutes(app)
  registerSetupRoutes(app, deps.setup)
  registerBrowseRoutes(app, deps.browse)
  registerMovieRoutes(app, deps.movies)
  return app
}
