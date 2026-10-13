import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import Fastify from 'fastify'
import { registerSessionRoutes } from '../../src/api/sessions.ts'
import type { PlaybackManager } from '../../src/playback/manager.ts'
import { NotFoundError } from '../../src/errors.ts'

function setup() {
  const seg = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ns-api-')), 'seg3.ts')
  fs.writeFileSync(seg, 'TSDATA')
  const known = (id: string) => { if (id !== 's1') throw new NotFoundError('no session') }
  const manager = {
    start: vi.fn(async (req: unknown) => ({ sessionId: 's1', req })),
    playlist: vi.fn((id: string) => { known(id); return '#EXTM3U\n' }),
    segment: vi.fn(async (id: string) => { known(id); return seg }),
    subtitle: vi.fn(async (id: string, sub: string) => { known(id); return `WEBVTT\n\n${sub}` }),
    status: vi.fn((id: string) => { known(id); return { sessionId: id, peers: 1 } }),
    reportProgress: vi.fn((id: string) => known(id)),
    end: vi.fn(async () => {}),
    file: vi.fn((id: string) => { known(id); return { name: 'f', length: 4, createReadStream: () => Readable.from([Buffer.from('abcd')]) } }),
    directFile: vi.fn((id: string) => {
      known(id)
      const data = Buffer.from('0123456789')
      return { name: 'Movie.2024.mkv', length: 10, createReadStream: ({ start, end }: { start: number; end: number }) => Readable.from([data.subarray(start, end + 1)]) }
    }),
    clearCache: vi.fn(async () => ['x']),
  } as unknown as PlaybackManager & { clearCache: () => Promise<string[]> }
  const app = Fastify()
  app.setErrorHandler((err: Error, _req, reply) => reply.code(err instanceof NotFoundError ? 404 : (err as { statusCode?: number }).statusCode ?? 500).send({ error: err.name }))
  registerSessionRoutes(app, { manager })
  return { app, manager }
}

describe('session API', () => {
  it('POST /api/sessions validates and starts', async () => {
    const { app, manager } = setup()
    const ok = await app.inject({ method: 'POST', url: '/api/sessions', payload: { tmdbId: 603, torrentId: '42', startAt: 10 } })
    expect(ok.json().sessionId).toBe('s1')
    expect(manager.start).toHaveBeenCalledWith({ tmdbId: 603, torrentId: '42', startAt: 10 })
    const bad = await app.inject({ method: 'POST', url: '/api/sessions', payload: { tmdbId: 603 } })
    expect(bad.statusCode).toBe(400)
  })

  it('POST /api/sessions accepts an episode; an incomplete one is rejected', async () => {
    const { app, manager } = setup()
    const ok = await app.inject({ method: 'POST', url: '/api/sessions', payload: { tmdbId: 1399, torrentId: '42', episode: { season: 1, number: 2 } } })
    expect(ok.statusCode).toBe(200)
    expect(manager.start).toHaveBeenCalledWith({ tmdbId: 1399, torrentId: '42', episode: { season: 1, number: 2 } })
    const bad = await app.inject({ method: 'POST', url: '/api/sessions', payload: { tmdbId: 1399, torrentId: '42', episode: { season: 1 } } })
    expect(bad.statusCode).toBe(400)
  })

  it('serves playlist, segments and subtitles with proper content types', async () => {
    const { app } = setup()
    const pl = await app.inject('/stream/s1/index.m3u8')
    expect(pl.headers['content-type']).toContain('application/vnd.apple.mpegurl')
    const seg = await app.inject('/stream/s1/seg/3.ts')
    expect(seg.headers['content-type']).toBe('video/mp2t')
    expect(seg.body).toBe('TSDATA')
    const sub = await app.inject('/stream/s1/subs/ext-1.vtt')
    expect(sub.headers['content-type']).toContain('text/vtt')
    expect(sub.body).toContain('ext-1')
    expect((await app.inject('/stream/s1/seg/x.ts')).statusCode).toBe(404)
    expect((await app.inject('/stream/nope/index.m3u8')).statusCode).toBe(404)
  })

  it('internal file route is loopback-only and supports ranges', async () => {
    const { app } = setup()
    const local = await app.inject({ url: '/internal/file/s1', headers: { range: 'bytes=0-1' }, remoteAddress: '127.0.0.1' })
    expect(local.statusCode).toBe(206)
    const lan = await app.inject({ url: '/internal/file/s1', remoteAddress: '192.168.1.20' })
    expect(lan.statusCode).toBe(403)
  })

  it('progress, status, delete and cache clear', async () => {
    const { app, manager } = setup()
    await app.inject({ method: 'POST', url: '/api/sessions/s1/progress', payload: { position: 5, duration: 100 } })
    expect(manager.reportProgress).toHaveBeenCalledWith('s1', 5, 100)
    expect((await app.inject('/api/sessions/s1/status')).json()).toEqual({ sessionId: 's1', peers: 1 })
    expect((await app.inject({ method: 'DELETE', url: '/api/sessions/s1' })).json()).toEqual({ ok: true })
    expect((await app.inject({ method: 'POST', url: '/api/cache/clear' })).json()).toEqual({ removed: ['x'] })
  })

  it('POST /api/sessions accepts client capabilities and forceTranscode, rejects malformed caps', async () => {
    const { app, manager } = setup()
    const caps = { client: 'tizen', video: ['h264', 'hevc10'], hdr: true, audio: ['eac3'], containers: ['mkv'] }
    const ok = await app.inject({ method: 'POST', url: '/api/sessions', payload: { tmdbId: 1, torrentId: '42', caps, forceTranscode: true } })
    expect(ok.statusCode).toBe(200)
    expect(manager.start).toHaveBeenCalledWith({ tmdbId: 1, torrentId: '42', caps, forceTranscode: true })
    const badClient = await app.inject({ method: 'POST', url: '/api/sessions', payload: { tmdbId: 1, torrentId: '42', caps: { ...caps, client: 'roku' } } })
    expect(badClient.statusCode).toBe(400)
    const missing = await app.inject({ method: 'POST', url: '/api/sessions', payload: { tmdbId: 1, torrentId: '42', caps: { client: 'tizen' } } })
    expect(missing.statusCode).toBe(400)
    // Fastify's Ajv strips unknown properties (removeAdditional) rather than rejecting them.
    const extra = await app.inject({ method: 'POST', url: '/api/sessions', payload: { tmdbId: 1, torrentId: '42', caps: { ...caps, evil: 1 } } })
    expect(extra.statusCode).toBe(200)
    expect(manager.start).toHaveBeenLastCalledWith({ tmdbId: 1, torrentId: '42', caps })
  })

  it('POST /api/sessions accepts a storage mode override and rejects unknown ones', async () => {
    const { app, manager } = setup()
    const ok = await app.inject({ method: 'POST', url: '/api/sessions', payload: { tmdbId: 1, torrentId: '42', storageMode: 'full' } })
    expect(ok.statusCode).toBe(200)
    expect(manager.start).toHaveBeenLastCalledWith({ tmdbId: 1, torrentId: '42', storageMode: 'full' })
    const bad = await app.inject({ method: 'POST', url: '/api/sessions', payload: { tmdbId: 1, torrentId: '42', storageMode: 'cloud' } })
    expect(bad.statusCode).toBe(400)
  })

  it('POST /api/sessions passes the client id and name; rejects empty / oversized ones', async () => {
    const { app, manager } = setup()
    const ok = await app.inject({ method: 'POST', url: '/api/sessions', payload: { tmdbId: 1, torrentId: '42', clientId: 'c-1', clientName: 'Chrome on Mac' } })
    expect(ok.statusCode).toBe(200)
    expect(manager.start).toHaveBeenLastCalledWith({ tmdbId: 1, torrentId: '42', clientId: 'c-1', clientName: 'Chrome on Mac' })
    for (const bad of [{ clientId: '' }, { clientId: 'x'.repeat(65) }, { clientName: 'n'.repeat(81) }]) {
      expect((await app.inject({ method: 'POST', url: '/api/sessions', payload: { tmdbId: 1, torrentId: '42', ...bad } })).statusCode).toBe(400)
    }
  })

  it('GET /stream/:id/file serves the original file with byte ranges and a video content type', async () => {
    const { app, manager } = setup()
    const full = await app.inject({ url: '/stream/s1/file', remoteAddress: '192.168.1.20' })
    expect(full.statusCode).toBe(200)
    expect(full.headers['content-type']).toBe('video/x-matroska')
    expect(full.headers['accept-ranges']).toBe('bytes')
    expect(full.body).toBe('0123456789')
    const part = await app.inject({ url: '/stream/s1/file', headers: { range: 'bytes=2-4' }, remoteAddress: '192.168.1.20' })
    expect(part.statusCode).toBe(206)
    expect(part.headers['content-range']).toBe('bytes 2-4/10')
    expect(part.body).toBe('234')
    expect(manager.directFile).toHaveBeenNthCalledWith(1, 's1', undefined)
    expect(manager.directFile).toHaveBeenNthCalledWith(2, 's1', 2) // range start feeds the rolling window
    await app.inject({ method: 'HEAD', url: '/stream/s1/file', headers: { range: 'bytes=5-' }, remoteAddress: '192.168.1.20' })
    expect(manager.directFile).toHaveBeenLastCalledWith('s1', undefined) // HEAD reads nothing
    expect((await app.inject('/stream/nope/file')).statusCode).toBe(404)
  })
})
