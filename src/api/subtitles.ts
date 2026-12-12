import type { FastifyInstance, FastifyReply } from 'fastify'
import type { PlaybackManager } from '../playback/manager.ts'
import type { SecretStore } from '../settings/keychain.ts'
import type { SettingsStore } from '../settings/settings.ts'
import { SubtitleProviderError } from '../subtitles/opensubtitles.ts'
import type { OpenSubtitlesClient } from '../subtitles/opensubtitles.ts'
import type { SubtitleService } from '../subtitles/service.ts'

export interface SubtitlesDeps {
  manager: Pick<PlaybackManager, 'subtitleContext' | 'addSubtitle' | 'removeSubtitle'>
  subtitles: Pick<SubtitleService, 'search' | 'download' | 'remove' | 'configured'>
  provider: Pick<OpenSubtitlesClient, 'search'>
  settings: SettingsStore
  secrets: SecretStore
}

/** Secret-store account of the OpenSubtitles password (separate from the nCore one). */
export const osAccount = (user: string) => `opensubtitles:${user}`

const STATUS: Record<SubtitleProviderError['code'], number> = { not_configured: 409, auth: 400, quota: 429, failed: 502 }

function providerError(reply: FastifyReply, err: unknown) {
  if (err instanceof SubtitleProviderError) return reply.code(STATUS[err.code]).send({ error: `subtitles_${err.code}`, message: err.message })
  throw err
}

type Id = { Params: { id: string } }

export function registerSubtitleRoutes(app: FastifyInstance, deps: SubtitlesDeps): void {
  const { manager, subtitles } = deps

  /** Ranked Hungarian (settings language) subtitles for the session's exact file. */
  app.get<Id>('/api/sessions/:id/subtitles/search', async (req, reply) => {
    if (!subtitles.configured()) return { configured: false, results: [] }
    try {
      return { configured: true, results: await subtitles.search(manager.subtitleContext(req.params.id)) }
    } catch (err) {
      return providerError(reply, err)
    }
  })

  app.post<Id & { Body: { fileId: number; release: string; language: string; hashMatch: boolean } }>(
    '/api/sessions/:id/subtitles',
    {
      schema: {
        body: {
          type: 'object',
          required: ['fileId'],
          properties: { fileId: { type: 'integer' }, release: { type: 'string', maxLength: 300 }, language: { type: 'string', maxLength: 10 }, hashMatch: { type: 'boolean' } },
        },
      },
    },
    async (req, reply) => {
      const { fileId, release = '', language = 'hu', hashMatch = false } = req.body
      try {
        const track = await subtitles.download(manager.subtitleContext(req.params.id), { fileId, release, language, hashMatch })
        return { track, subtitles: manager.addSubtitle(req.params.id, track) }
      } catch (err) {
        return providerError(reply, err)
      }
    },
  )

  app.delete<{ Params: { id: string; track: string } }>('/api/sessions/:id/subtitles/:track', async (req) => {
    const ctx = manager.subtitleContext(req.params.id)
    subtitles.remove(ctx.torrentId, ctx.fileIndex, req.params.track)
    return { subtitles: manager.removeSubtitle(req.params.id, req.params.track) }
  })

  /** Saves the OpenSubtitles API key (and optional account), after a test search with them. */
  app.put<{ Body: { apiKey: string | null; user?: string | null; pass?: string | null } }>(
    '/api/settings/opensubtitles',
    {
      schema: {
        body: {
          type: 'object',
          required: ['apiKey'],
          additionalProperties: false,
          properties: { apiKey: { type: ['string', 'null'], maxLength: 100 }, user: { type: ['string', 'null'], maxLength: 100 }, pass: { type: ['string', 'null'], maxLength: 200 } },
        },
      },
    },
    async (req, reply) => {
      const apiKey = req.body.apiKey?.trim() || null
      const user = req.body.user?.trim() || null
      const prev = deps.settings.get()
      if (!apiKey) {
        if (prev.opensubtitlesUser) await deps.secrets.delete(osAccount(prev.opensubtitlesUser))
        deps.settings.update({ opensubtitlesKey: null, opensubtitlesUser: null })
        return { ok: true }
      }
      // A key that's already stored comes back masked ("••••abcd"): keep the stored one.
      const key = apiKey.startsWith('••••') && prev.opensubtitlesKey ? prev.opensubtitlesKey : apiKey
      deps.settings.update({ opensubtitlesKey: key })
      try {
        await deps.provider.search({ imdbId: 'tt0133093', moviehash: null, languages: ['hu'] })
      } catch (err) {
        deps.settings.update({ opensubtitlesKey: prev.opensubtitlesKey })
        return providerError(reply, err)
      }
      if (prev.opensubtitlesUser && prev.opensubtitlesUser !== user) await deps.secrets.delete(osAccount(prev.opensubtitlesUser))
      if (user && req.body.pass) await deps.secrets.set(osAccount(user), req.body.pass)
      deps.settings.update({ opensubtitlesUser: user })
      return { ok: true }
    },
  )
}
