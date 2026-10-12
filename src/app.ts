import fs from 'node:fs'
import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'
import fastifyStatic from '@fastify/static'
import type { Config } from './config.ts'
import { registerHealthRoutes } from './api/health.ts'
import { registerSetupRoutes } from './api/setup.ts'
import type { SetupDeps } from './api/setup.ts'
import { registerBrowseRoutes } from './api/browse.ts'
import type { BrowseDeps } from './api/browse.ts'
import { registerMovieRoutes } from './api/movies.ts'
import type { MoviesDeps } from './api/movies.ts'
import { registerSessionRoutes } from './api/sessions.ts'
import { registerTorrentRoutes } from './api/torrents.ts'
import type { TorrentsDeps } from './api/torrents.ts'
import { NcoreAuthError, NotConfiguredError, NotFoundError, TmdbAuthError, TranscodeError } from './errors.ts'
import { redact } from './log.ts'
import type { PlaybackManager } from './playback/manager.ts'

export interface AppDeps {
  config: Config
  setup: SetupDeps
  browse: BrowseDeps
  movies: MoviesDeps
  playback: { manager: PlaybackManager }
  torrents: TorrentsDeps
}

export function registerStatic(app: FastifyInstance, dist: string): void {
  app.register(fastifyStatic, { root: dist, wildcard: false })
  app.setNotFoundHandler((req, reply) => {
    const isApp = req.method === 'GET' && !/^\/(api|stream|internal)\//.test(req.url)
    if (isApp) return reply.type('text/html').sendFile('index.html')
    return reply.code(404).send({ error: 'not_found' })
  })
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({ logger: { level: 'info' } })

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof NcoreAuthError) return reply.code(401).send({ error: 'ncore_auth', message: err.message })
    if (err instanceof TmdbAuthError) return reply.code(401).send({ error: 'tmdb_auth', message: err.message })
    if (err instanceof NotConfiguredError) return reply.code(409).send({ error: 'not_configured', message: err.message })
    if (err instanceof TranscodeError) return reply.code(500).send({ error: 'transcode', message: err.message })
    if (err instanceof NotFoundError) return reply.code(404).send({ error: 'not_found', message: err.message })
    const status = (err as unknown as { statusCode?: number }).statusCode ?? 500
    req.log.error({ err: redact(String((err as unknown as Error).stack ?? (err as unknown as Error).message)) }, 'request failed')
    return reply.code(status).send({ error: 'internal', message: redact((err as unknown as Error).message) })
  })

  registerHealthRoutes(app)
  registerSetupRoutes(app, deps.setup)
  registerBrowseRoutes(app, deps.browse)
  registerMovieRoutes(app, deps.movies)
  registerSessionRoutes(app, deps.playback)
  registerTorrentRoutes(app, deps.torrents)
  if (fs.existsSync(deps.config.webDist)) registerStatic(app, deps.config.webDist)
  return app
}
