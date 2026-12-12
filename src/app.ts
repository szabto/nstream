import fs from 'node:fs'
import os from 'node:os'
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
import { registerShowRoutes } from './api/shows.ts'
import type { ShowsDeps } from './api/shows.ts'
import type { MoviesDeps } from './api/movies.ts'
import { registerSessionRoutes } from './api/sessions.ts'
import { registerSubtitleRoutes } from './api/subtitles.ts'
import type { SubtitlesDeps } from './api/subtitles.ts'
import { registerTorrentRoutes } from './api/torrents.ts'
import { registerDownloadRoutes } from './api/downloads.ts'
import { registerEmbedRoutes } from './api/embed.ts'
import type { DownloadsDeps } from './api/downloads.ts'
import type { TorrentsDeps } from './api/torrents.ts'
import { CacheFullError, NcoreAuthError, NotConfiguredError, NotFoundError, TmdbAuthError, TranscodeError, TranscodeLimitError } from './errors.ts'
import { redact } from './log.ts'
import type { PlaybackManager } from './playback/manager.ts'

export interface AppDeps {
  config: Config
  setup: SetupDeps
  browse: BrowseDeps
  movies: MoviesDeps
  shows: ShowsDeps
  playback: { manager: PlaybackManager }
  torrents: TorrentsDeps
  downloads: DownloadsDeps
  subtitles?: SubtitlesDeps
}

// A Tizen TV loads these assets from file://, but the browser build is still served by this
// server, so the Mac process may keep running across a `npm run build` that changes asset
// filenames (content-hashed). `wildcard: true` (the @fastify/static default) checks the
// filesystem on every request instead of snapshotting it at registration time, so a rebuilt
// asset is found immediately and a now-missing one correctly calls reply.callNotFound()
// instead of silently matching a stale pre-registered route.
export function registerStatic(app: FastifyInstance, dist: string): void {
  app.register(fastifyStatic, { root: dist, wildcard: true })
  app.setNotFoundHandler((req, reply) => {
    const url = req.url.split('?')[0]
    const looksLikeAsset = url.startsWith('/assets/') || /\.[a-zA-Z0-9]+$/.test(url)
    const isApp = req.method === 'GET' && !looksLikeAsset && !/^\/(api|stream|internal|embed)\//.test(url)
    if (isApp) return reply.type('text/html').sendFile('index.html')
    return reply.code(404).send({ error: 'not_found' })
  })
}

/** Maps domain errors to their HTTP status and `{ error, message }` body. */
export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof NcoreAuthError) return reply.code(401).send({ error: 'ncore_auth', message: err.message })
    if (err instanceof TmdbAuthError) return reply.code(401).send({ error: 'tmdb_auth', message: err.message })
    if (err instanceof NotConfiguredError) return reply.code(409).send({ error: 'not_configured', message: err.message })
    if (err instanceof TranscodeLimitError) return reply.code(429).send({ error: 'transcode_limit', message: err.message })
    if (err instanceof CacheFullError) return reply.code(507).send({ error: 'cache_full', message: err.message })
    if (err instanceof TranscodeError) return reply.code(500).send({ error: 'transcode', message: err.message })
    if (err instanceof NotFoundError) return reply.code(404).send({ error: 'not_found', message: err.message })
    const status = (err as unknown as { statusCode?: number }).statusCode ?? 500
    req.log.error({ err: redact(String((err as unknown as Error).stack ?? (err as unknown as Error).message)) }, 'request failed')
    return reply.code(status).send({ error: 'internal', message: redact((err as unknown as Error).message) })
  })
}

// Strips the port (and, for a bracketed IPv6 literal, the brackets) from a `Host` header,
// lowercased. "[::1]:8090" -> "::1", "nStream.LAN:8090" -> "nstream.lan", "localhost" -> "localhost".
export function hostnameOf(hostHeader: string): string {
  const h = hostHeader.trim()
  if (h.startsWith('[')) {
    const end = h.indexOf(']')
    return (end === -1 ? h.slice(1) : h.slice(1, end)).toLowerCase()
  }
  const idx = h.lastIndexOf(':')
  return (idx === -1 ? h : h.slice(0, idx)).toLowerCase()
}

function extraAllowedHosts(): string[] {
  return (process.env.ALLOWED_HOSTS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
}

function systemHostnames(): Set<string> {
  const names = new Set<string>(['localhost', '127.0.0.1', '::1'])
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const addr of addrs ?? []) names.add(addr.address.toLowerCase())
  }
  const hostname = os.hostname().toLowerCase()
  names.add(hostname)
  names.add(`${hostname}.local`)
  return names
}

// DNS rebinding defence: a request's `Host` header is attacker-controlled (that's the whole
// point of rebinding — a DNS name the attacker owns gets rebound to this machine's IP, so the
// browser believes it's talking to e.g. evil.example even though the TCP connection goes to the
// Mac), so `isAllowedOrigin`'s same-origin check (Origin == http://<Host>) is only meaningful if
// the Host itself is one this server actually expects to be reached as. Checked on every route,
// including GET and /internal/*, before anything else runs.
export function isAllowedHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false
  const name = hostnameOf(hostHeader)
  if (systemHostnames().has(name)) return true
  return extraAllowedHosts().includes(name)
}

export function registerHostGuard(app: FastifyInstance): void {
  app.addHook('onRequest', async (req, reply) => {
    if (!isAllowedHost(req.headers.host)) {
      reply.code(421).send({ error: 'bad_host' })
    }
  })
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'DELETE'])

function extraAllowedOrigins(): string[] {
  return (process.env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean)
}

// No CORS plugin here: on-device testing (Tizen 9.0 web runtime) showed the TV app's fetch
// requests carry no Origin header at all and no preflight, so reflecting an origin
// (`origin: true`, or allowlisting `file://`/`null`) would do nothing for the TV while opening
// this local server's responses to any other page a browser happens to have open — `null` in
// particular is also the Origin of a sandboxed iframe on literally any website. The actual
// defence is this server-side check for state-changing requests: same-origin (Origin matches
// the request's own Host — browsers attach Origin even to same-origin requests) or no Origin
// header at all (not a browser request) is allowed; anything else needs an explicit entry in
// ALLOWED_ORIGINS. GET requests are unaffected (nothing here relies on hiding read responses),
// and `/internal/*` is loopback-IP-gated separately (see registerSessionRoutes).
export function isAllowedOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (!origin) return true
  if (host && origin === `http://${host}`) return true
  return extraAllowedOrigins().includes(origin)
}

export function registerOriginGuard(app: FastifyInstance): void {
  app.addHook('onRequest', async (req, reply) => {
    const origin = req.headers.origin
    if (!origin || !MUTATING_METHODS.has(req.method) || !req.url.startsWith('/api/')) return
    if (!isAllowedOrigin(origin, req.headers.host)) {
      reply.code(403).send({ error: 'forbidden_origin' })
    }
  })
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({ logger: { level: 'info' } })

  registerHostGuard(app)
  registerOriginGuard(app)

  registerErrorHandler(app)

  registerHealthRoutes(app)
  registerSetupRoutes(app, deps.setup)
  registerBrowseRoutes(app, deps.browse)
  registerMovieRoutes(app, deps.movies)
  registerShowRoutes(app, deps.shows)
  registerSessionRoutes(app, deps.playback)
  registerTorrentRoutes(app, deps.torrents)
  registerDownloadRoutes(app, deps.downloads)
  if (deps.subtitles) registerSubtitleRoutes(app, deps.subtitles)
  registerEmbedRoutes(app)
  if (fs.existsSync(deps.config.webDist)) registerStatic(app, deps.config.webDist)
  return app
}
