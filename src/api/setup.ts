import type { FastifyInstance } from 'fastify'
import type { Db } from '../db/index.ts'
import type { NcoreClient } from '../ncore/client.ts'
import type { TmdbClient } from '../tmdb/client.ts'
import type { SecretStore } from '../settings/keychain.ts'
import { clearNcoreCookies } from '../settings/settings.ts'
import type { Settings, SettingsStore } from '../settings/settings.ts'

export interface SetupDeps {
  settings: SettingsStore
  secrets: SecretStore
  ncore: Pick<NcoreClient, 'login'>
  tmdb: Pick<TmdbClient, 'validateKey'>
  db: Db
  /** Applies settings that take effect immediately (the global upload limit). */
  onSettingsChanged?: (s: Settings) => void
}

const setupSchema = {
  body: {
    type: 'object',
    required: ['ncoreUser', 'ncorePass', 'tmdbKey', 'lang'],
    properties: {
      ncoreUser: { type: 'string', minLength: 1 },
      ncorePass: { type: 'string', minLength: 1 },
      tmdbKey: { type: 'string', minLength: 1 },
      lang: { type: 'string', enum: ['hu', 'en'] },
    },
  },
} as const

const settingsSchema = {
  body: {
    type: 'object',
    additionalProperties: false,
    properties: {
      tmdbKey: { type: 'string', minLength: 1 },
      lang: { type: 'string', enum: ['hu', 'en'] },
      maxResolution: { type: 'string', enum: ['2160p', '1080p', '720p', 'SD'] },
      cacheLimitGb: { type: 'number', minimum: 5, maximum: 10000 },
      showAllReleases: { type: 'boolean' },
      memoryLimitMb: { type: 'integer', minimum: 128, maximum: 65536 },
      readAheadSec: { type: 'integer', minimum: 10, maximum: 1800 },
      keepBehindSec: { type: 'integer', minimum: 0, maximum: 1800 },
      storageMode: { type: 'string', enum: ['rolling', 'full'] },
      uploadLimitKbps: { type: 'integer', minimum: 0, maximum: 10_000_000 },
      maxTranscodes: { type: 'integer', minimum: 1, maximum: 10 },
      maxActiveDownloads: { type: 'integer', minimum: 1, maximum: 10 },
    },
  },
} as const

function masked(s: Settings): Settings {
  return { ...s, tmdbKey: s.tmdbKey ? `••••${s.tmdbKey.slice(-4)}` : null, opensubtitlesKey: s.opensubtitlesKey ? `••••${s.opensubtitlesKey.slice(-4)}` : null }
}

export function registerSetupRoutes(app: FastifyInstance, deps: SetupDeps): void {
  const { settings, secrets, ncore, tmdb, db } = deps

  app.get('/api/status', async () => {
    const s = settings.get()
    const pass = s.ncoreUser ? await secrets.get(s.ncoreUser) : null
    return { configured: Boolean(s.tmdbKey && s.ncoreUser && pass), ncoreUser: s.ncoreUser }
  })

  app.post('/api/setup', { schema: setupSchema }, async (req, reply) => {
    const { ncoreUser, ncorePass, tmdbKey, lang } = req.body as { ncoreUser: string; ncorePass: string; tmdbKey: string; lang: 'hu' | 'en' }
    if (!(await tmdb.validateKey(tmdbKey))) return reply.code(400).send({ error: 'tmdb_key_invalid' })
    await ncore.login(ncoreUser, ncorePass)
    await secrets.set(ncoreUser, ncorePass)
    settings.update({ ncoreUser, tmdbKey, lang })
    return { ok: true }
  })

  app.get('/api/settings', async () => masked(settings.get()))

  app.put('/api/settings', { schema: settingsSchema }, async (req, reply) => {
    const patch = req.body as Partial<Settings>
    if (patch.tmdbKey && !(await tmdb.validateKey(patch.tmdbKey))) return reply.code(400).send({ error: 'tmdb_key_invalid' })
    const next = settings.update(patch)
    deps.onSettingsChanged?.(next)
    return masked(next)
  })

  app.post('/api/logout', async () => {
    const user = settings.get().ncoreUser
    if (user) await secrets.delete(user)
    clearNcoreCookies(db)
    settings.update({ ncoreUser: null })
    return { ok: true }
  })
}
