import type { FastifyInstance } from 'fastify'
import type { DownloadInfo, DownloadQueue } from '../playback/downloads.ts'
import type { TmdbClient } from '../tmdb/client.ts'

export interface DownloadsDeps {
  downloads: Pick<DownloadQueue, 'add' | 'pause' | 'resume' | 'remove' | 'list'>
  tmdb: Pick<TmdbClient, 'details'>
}

export type DownloadRowPayload = DownloadInfo & { title: string | null }

const addSchema = {
  body: {
    type: 'object',
    required: ['tmdbId', 'torrentId'],
    additionalProperties: false,
    properties: { tmdbId: { type: 'integer' }, torrentId: { type: 'string', minLength: 1 } },
  },
} as const

const removeSchema = {
  querystring: { type: 'object', properties: { files: { type: 'string', enum: ['true', 'false'] } } },
} as const

/** Background downloads (spec §16.2). CacheFullError → 507 `cache_full` (app error handler). */
export function registerDownloadRoutes(app: FastifyInstance, deps: DownloadsDeps): void {
  const { downloads, tmdb } = deps

  app.get('/api/downloads', async (): Promise<DownloadRowPayload[]> => {
    const titles = new Map<number, Promise<string | null>>()
    const titleFor = (id: number) => {
      let t = titles.get(id)
      if (!t) titles.set(id, (t = tmdb.details(id).then((d) => d.title, () => null)))
      return t
    }
    return Promise.all(downloads.list().map(async (d) => ({ ...d, title: await titleFor(d.tmdbId) })))
  })

  app.post<{ Body: { tmdbId: number; torrentId: string } }>('/api/downloads', { schema: addSchema }, async (req, reply) => {
    const result = downloads.add({ tmdbId: req.body.tmdbId, torrentId: req.body.torrentId })
    if (result === 'exists') return reply.code(409).send({ error: 'exists', message: 'This release is already in the downloads.' })
    if (result === 'tmdb_mismatch') return reply.code(400).send({ error: 'tmdb_mismatch', message: 'That release belongs to another movie.' })
    if (result === 'size_unknown') {
      return reply.code(409).send({ error: 'size_unknown', message: 'The size of this release is unknown, so it can’t be checked against the cache limit. Refresh the versions list and try again.' })
    }
    return result
  })

  for (const action of ['pause', 'resume'] as const) {
    app.post<{ Params: { torrentId: string } }>(`/api/downloads/:torrentId/${action}`, async (req, reply) => {
      const result = await downloads[action](req.params.torrentId)
      if (result === 'not_found') return reply.code(404).send({ error: 'not_found' })
      if (result === 'invalid_state') return reply.code(409).send({ error: 'invalid_state', message: `This download can't be ${action === 'pause' ? 'paused' : 'resumed'} now.` })
      return { ok: true }
    })
  }

  app.delete<{ Params: { torrentId: string }; Querystring: { files?: 'true' | 'false' } }>(
    '/api/downloads/:torrentId',
    { schema: removeSchema },
    async (req, reply) => {
      const result = await downloads.remove(req.params.torrentId, req.query.files === 'true')
      if (result === 'not_found') return reply.code(404).send({ error: 'not_found' })
      if (result === 'active') return reply.code(409).send({ error: 'active', message: 'Someone is watching it: its files can’t be deleted now.' })
      return { ok: true }
    },
  )
}
