import { it, expect, describe, beforeEach, afterEach } from 'vitest'
import Fastify from 'fastify'
import { isAllowedOrigin, registerOriginGuard } from '../../src/app.ts'

function setup() {
  const app = Fastify()
  registerOriginGuard(app)
  let configured = true
  app.get('/api/status', async () => ({ configured }))
  app.post('/api/logout', async () => { configured = false; return { ok: true } })
  return { app, isConfigured: () => configured }
}

describe('isAllowedOrigin', () => {
  it('allows requests with no Origin header (not a browser CORS request)', () => {
    expect(isAllowedOrigin(undefined, 'localhost:8090')).toBe(true)
  })

  it('allows an origin that matches the request Host (same-origin)', () => {
    expect(isAllowedOrigin('http://localhost:8090', 'localhost:8090')).toBe(true)
  })

  it('rejects "null" (a sandboxed iframe on any website)', () => {
    expect(isAllowedOrigin('null', 'localhost:8090')).toBe(false)
  })

  it('rejects "file://" (not actually what the TV app sends, and otherwise unforgeable-origin-shaped)', () => {
    expect(isAllowedOrigin('file://', 'localhost:8090')).toBe(false)
  })

  it('rejects an unrelated origin', () => {
    expect(isAllowedOrigin('https://evil.example', 'localhost:8090')).toBe(false)
  })

  it('allows origins listed in ALLOWED_ORIGINS', () => {
    const prev = process.env.ALLOWED_ORIGINS
    process.env.ALLOWED_ORIGINS = 'http://tv.example, https://also.example'
    try {
      expect(isAllowedOrigin('http://tv.example', 'localhost:8090')).toBe(true)
      expect(isAllowedOrigin('http://untrusted.example', 'localhost:8090')).toBe(false)
    } finally {
      process.env.ALLOWED_ORIGINS = prev
    }
  })
})

describe('origin guard on state-changing /api requests', () => {
  let prevAllowed: string | undefined
  beforeEach(() => { prevAllowed = process.env.ALLOWED_ORIGINS })
  afterEach(() => { process.env.ALLOWED_ORIGINS = prevAllowed })

  it('leaves GET requests unaffected regardless of Origin', async () => {
    const { app } = setup()
    const res = await app.inject({ url: '/api/status', headers: { origin: 'https://evil.example' } })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ configured: true })
  })

  it('rejects a state-changing request from an untrusted origin with 403, and never runs the handler', async () => {
    const { app, isConfigured } = setup()
    const res = await app.inject({ method: 'POST', url: '/api/logout', headers: { origin: 'https://evil.example' } })
    expect(res.statusCode).toBe(403)
    expect(res.json()).toEqual({ error: 'forbidden_origin' })
    expect(isConfigured()).toBe(true)
  })

  it('rejects Origin: null', async () => {
    const { app, isConfigured } = setup()
    const res = await app.inject({ method: 'POST', url: '/api/logout', headers: { origin: 'null' } })
    expect(res.statusCode).toBe(403)
    expect(isConfigured()).toBe(true)
  })

  it('allows a state-changing same-origin request (Origin matches Host)', async () => {
    const { app, isConfigured } = setup()
    const res = await app.inject({
      method: 'POST',
      url: '/api/logout',
      headers: { origin: 'http://localhost:8090', host: 'localhost:8090' },
    })
    expect(res.statusCode).toBe(200)
    expect(isConfigured()).toBe(false)
  })

  it('allows a state-changing request with no Origin header at all (what the real TV app sends)', async () => {
    const { app, isConfigured } = setup()
    const res = await app.inject({ method: 'POST', url: '/api/logout' })
    expect(res.statusCode).toBe(200)
    expect(isConfigured()).toBe(false)
  })

  it('allows an origin explicitly listed in ALLOWED_ORIGINS', async () => {
    process.env.ALLOWED_ORIGINS = 'http://tv.example'
    const { app, isConfigured } = setup()
    const res = await app.inject({ method: 'POST', url: '/api/logout', headers: { origin: 'http://tv.example' } })
    expect(res.statusCode).toBe(200)
    expect(isConfigured()).toBe(false)
  })
})
