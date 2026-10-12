import { describe, it, expect, vi } from 'vitest'
import Fastify from 'fastify'
import { openDb } from '../../src/db/index.ts'
import { SettingsStore, loadNcoreCookies, saveNcoreCookies } from '../../src/settings/settings.ts'
import { memorySecretStore } from '../../src/settings/keychain.ts'
import { registerSetupRoutes } from '../../src/api/setup.ts'
import { NcoreAuthError } from '../../src/errors.ts'

function setup(opts: { loginOk?: boolean; keyOk?: boolean } = {}) {
  const db = openDb(':memory:')
  const settings = new SettingsStore(db)
  const secrets = memorySecretStore()
  const ncore = { login: vi.fn(async () => { if (opts.loginOk === false) throw new NcoreAuthError() }) }
  const tmdb = { validateKey: vi.fn(async () => opts.keyOk !== false) }
  const app = Fastify()
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof NcoreAuthError) return reply.code(401).send({ error: 'ncore_auth' })
    return reply.code((err as { statusCode?: number }).statusCode ?? 500).send({ error: String(err) })
  })
  const onSettingsChanged = vi.fn()
  registerSetupRoutes(app, { settings, secrets, ncore, tmdb, db, onSettingsChanged })
  return { app, settings, secrets, ncore, tmdb, db, onSettingsChanged }
}

const body = { ncoreUser: 'alice', ncorePass: 'pw', tmdbKey: 'abcd1234efgh', lang: 'hu' }

describe('setup API', () => {
  it('status is unconfigured initially', async () => {
    const { app } = setup()
    expect((await app.inject('/api/status')).json()).toEqual({ configured: false, ncoreUser: null })
  })

  it('setup logs in, stores password in secret store and becomes configured', async () => {
    const { app, secrets, ncore } = setup()
    const res = await app.inject({ method: 'POST', url: '/api/setup', payload: body })
    expect(res.statusCode).toBe(200)
    expect(ncore.login).toHaveBeenCalledWith('alice', 'pw')
    expect(await secrets.get('alice')).toBe('pw')
    expect((await app.inject('/api/status')).json()).toEqual({ configured: true, ncoreUser: 'alice' })
  })

  it('rejects an invalid TMDB key before logging in', async () => {
    const { app, ncore } = setup({ keyOk: false })
    const res = await app.inject({ method: 'POST', url: '/api/setup', payload: body })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toEqual({ error: 'tmdb_key_invalid' })
    expect(ncore.login).not.toHaveBeenCalled()
  })

  it('returns ncore_auth on bad nCore credentials and stores nothing', async () => {
    const { app, secrets } = setup({ loginOk: false })
    const res = await app.inject({ method: 'POST', url: '/api/setup', payload: body })
    expect(res.statusCode).toBe(401)
    expect(await secrets.get('alice')).toBeNull()
  })

  it('rejects missing fields with 400', async () => {
    const { app } = setup()
    const res = await app.inject({ method: 'POST', url: '/api/setup', payload: { ncoreUser: 'a' } })
    expect(res.statusCode).toBe(400)
  })

  it('settings masks the TMDB key and PUT validates a new one', async () => {
    const { app, tmdb } = setup()
    await app.inject({ method: 'POST', url: '/api/setup', payload: body })
    expect((await app.inject('/api/settings')).json().tmdbKey).toBe('••••efgh')
    const put = await app.inject({ method: 'PUT', url: '/api/settings', payload: { lang: 'en', maxResolution: '2160p' } })
    expect(put.json()).toMatchObject({ lang: 'en', maxResolution: '2160p', tmdbKey: '••••efgh' })
    tmdb.validateKey.mockResolvedValueOnce(false)
    const bad = await app.inject({ method: 'PUT', url: '/api/settings', payload: { tmdbKey: 'nope' } })
    expect(bad.statusCode).toBe(400)
  })

  it('PUT /api/settings accepts and validates the buffering / storage settings and notifies the change hook', async () => {
    const { app, onSettingsChanged } = setup()
    const ok = await app.inject({
      method: 'PUT',
      url: '/api/settings',
      payload: { memoryLimitMb: 4096, readAheadSec: 120, keepBehindSec: 30, storageMode: 'full', uploadLimitKbps: 2000 },
    })
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toMatchObject({ memoryLimitMb: 4096, readAheadSec: 120, keepBehindSec: 30, storageMode: 'full', uploadLimitKbps: 2000 })
    expect(onSettingsChanged).toHaveBeenCalledWith(expect.objectContaining({ uploadLimitKbps: 2000 }))
    expect((await app.inject({ method: 'PUT', url: '/api/settings', payload: { maxTranscodes: 5 } })).json()).toMatchObject({ maxTranscodes: 5 })
    expect((await app.inject({ method: 'PUT', url: '/api/settings', payload: { maxActiveDownloads: 2 } })).json()).toMatchObject({ maxActiveDownloads: 2 })
    for (const bad of [{ memoryLimitMb: 10 }, { storageMode: 'cloud' }, { uploadLimitKbps: -1 }, { readAheadSec: 1 }, { maxTranscodes: 0 }, { maxTranscodes: 11 }, { maxTranscodes: 2.5 }, { maxActiveDownloads: 0 }, { maxActiveDownloads: 11 }]) {
      expect((await app.inject({ method: 'PUT', url: '/api/settings', payload: bad })).statusCode).toBe(400)
    }
  })

  it('logout removes password and cookies', async () => {
    const { app, secrets, db } = setup()
    await app.inject({ method: 'POST', url: '/api/setup', payload: body })
    saveNcoreCookies(db, 'PHPSESSID=x')
    await app.inject({ method: 'POST', url: '/api/logout' })
    expect(await secrets.get('alice')).toBeNull()
    expect(loadNcoreCookies(db)).toBeNull()
    expect((await app.inject('/api/status')).json()).toEqual({ configured: false, ncoreUser: null })
  })
})
