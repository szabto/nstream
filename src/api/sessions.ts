import fs from 'node:fs'
import type { FastifyInstance } from 'fastify'
import { NotFoundError } from '../errors.ts'
import type { PlaybackManager, StartRequest } from '../playback/manager.ts'
import { sendRange } from '../torrent/range.ts'

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

const tokenList = { type: 'array', maxItems: 32, items: { type: 'string', minLength: 1, maxLength: 32 } } as const

const capsSchema = {
  type: 'object',
  required: ['client', 'video', 'hdr', 'audio', 'containers'],
  additionalProperties: false,
  properties: {
    client: { type: 'string', enum: ['tizen', 'browser'] },
    video: tokenList,
    hdr: { type: 'boolean' },
    audio: tokenList,
    containers: tokenList,
  },
} as const

const startSchema = {
  body: {
    type: 'object',
    required: ['tmdbId', 'torrentId'],
    additionalProperties: false,
    properties: {
      tmdbId: { type: 'integer' },
      torrentId: { type: 'string', minLength: 1 },
      fileIndex: { type: 'integer', minimum: 0 },
      episode: {
        type: 'object',
        required: ['season', 'number'],
        additionalProperties: false,
        properties: { season: { type: 'integer', minimum: 0 }, number: { type: 'integer', minimum: 1 } },
      },
      audioIndex: { type: ['integer', 'null'] },
      subtitleId: { type: ['string', 'null'] },
      startAt: { type: 'number', minimum: 0 },
      caps: capsSchema,
      forceTranscode: { type: 'boolean' },
      storageMode: { type: 'string', enum: ['rolling', 'full'] },
      clientId: { type: 'string', minLength: 1, maxLength: 64 },
      clientName: { type: 'string', maxLength: 80 },
    },
  },
} as const

const progressSchema = {
  body: {
    type: 'object',
    required: ['position', 'duration'],
    properties: { position: { type: 'number', minimum: 0 }, duration: { type: 'number', minimum: 0 } },
  },
} as const

type Id = { Params: { id: string } }

const VIDEO_TYPES: Record<string, string> = {
  mkv: 'video/x-matroska',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  ts: 'video/mp2t',
  m2ts: 'video/mp2t',
  webm: 'video/webm',
  avi: 'video/x-msvideo',
}

function videoContentType(name: string): string {
  return VIDEO_TYPES[name.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream'
}

export function registerSessionRoutes(app: FastifyInstance, deps: { manager: PlaybackManager }): void {
  const { manager } = deps

  app.post('/api/sessions', { schema: startSchema }, async (req) => manager.start(req.body as StartRequest))

  app.get<Id>('/api/sessions/:id/status', async (req) => manager.status(req.params.id))

  app.post<Id & { Body: { position: number; duration: number } }>('/api/sessions/:id/progress', { schema: progressSchema }, async (req) => {
    manager.reportProgress(req.params.id, req.body.position, req.body.duration)
    return { ok: true }
  })

  app.delete<Id>('/api/sessions/:id', async (req) => {
    await manager.end(req.params.id)
    return { ok: true }
  })

  app.post('/api/cache/clear', async () => ({ removed: await manager.clearCache() }))

  app.get<Id>('/stream/:id/index.m3u8', async (req, reply) => {
    reply.header('cache-control', 'no-store').type('application/vnd.apple.mpegurl')
    return manager.playlist(req.params.id)
  })

  app.get<{ Params: { id: string; file: string } }>('/stream/:id/seg/:file', async (req, reply) => {
    const m = /^(\d+)\.ts$/.exec(req.params.file)
    if (!m) throw new NotFoundError('Bad segment name')
    const file = await manager.segment(req.params.id, Number(m[1]))
    return reply.type('video/mp2t').header('cache-control', 'no-store').send(fs.createReadStream(file))
  })

  // Direct play: the original file over byte ranges (Samsung AVPlay). Viewer traffic — host-guarded
  // like every route, and refreshes the session's idle timer.
  app.get<Id>('/stream/:id/file', (req, reply) => {
    // A range start tells the rolling window where the player is reading (a seek moves it).
    const m = /^bytes=(\d+)-/.exec(req.headers.range ?? '')
    const file = manager.directFile(req.params.id, req.method === 'GET' && m ? Number(m[1]) : undefined)
    return sendRange(reply, file, req.headers.range, videoContentType(file.name))
  })

  app.get<{ Params: { id: string; file: string } }>('/stream/:id/subs/:file', async (req, reply) => {
    const m = /^((?:emb|ext|dl)-\d+)\.vtt$/.exec(req.params.file)
    if (!m) throw new NotFoundError('Bad subtitle name')
    reply.type('text/vtt; charset=utf-8').header('cache-control', 'no-store')
    return manager.subtitle(req.params.id, m[1])
  })

  app.get<Id>('/internal/file/:id', (req, reply) => {
    if (!LOOPBACK.has(req.ip)) return reply.code(403).send({ error: 'forbidden' })
    return sendRange(reply, manager.file(req.params.id), req.headers.range)
  })
}
