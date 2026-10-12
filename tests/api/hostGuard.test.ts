import { it, expect, describe, beforeEach, afterEach } from 'vitest'
import os from 'node:os'
import Fastify from 'fastify'
import { hostnameOf, isAllowedHost, registerHostGuard } from '../../src/app.ts'

function setup() {
  const app = Fastify()
  registerHostGuard(app)
  app.get('/api/status', async () => ({ configured: true }))
  app.post('/api/logout', async () => ({ ok: true }))
  app.get('/internal/file/x', async () => ({ ok: true }))
  return app
}

function firstLanIPv4(): string | null {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const addr of addrs ?? []) {
      if (addr.family === 'IPv4' && !addr.internal) return addr.address
    }
  }
  return null
}

describe('hostnameOf', () => {
  it('strips the port from a plain host:port', () => {
    expect(hostnameOf('localhost:8090')).toBe('localhost')
  })

  it('leaves a bare hostname (no port) as-is', () => {
    expect(hostnameOf('localhost')).toBe('localhost')
  })

  it('strips brackets and port from a bracketed IPv6 literal', () => {
    expect(hostnameOf('[::1]:8090')).toBe('::1')
  })

  it('lowercases the result', () => {
    expect(hostnameOf('NStream.LAN:8090')).toBe('nstream.lan')
  })
})

describe('isAllowedHost', () => {
  it('rejects a missing Host header', () => {
    expect(isAllowedHost(undefined)).toBe(false)
  })

  it('allows localhost and 127.0.0.1', () => {
    expect(isAllowedHost('localhost:8090')).toBe(true)
    expect(isAllowedHost('127.0.0.1:8090')).toBe(true)
  })

  it('allows ::1', () => {
    expect(isAllowedHost('[::1]:8090')).toBe(true)
  })

  it('rejects an unrelated hostname (DNS rebinding attempt)', () => {
    expect(isAllowedHost('evil.example:8090')).toBe(false)
  })

  it("allows this machine's own hostname and <hostname>.local", () => {
    const name = os.hostname().toLowerCase()
    expect(isAllowedHost(`${name}:8090`)).toBe(true)
    expect(isAllowedHost(`${name}.local:8090`)).toBe(true)
  })

  it('allows a LAN IP address of this machine', () => {
    const ip = firstLanIPv4()
    if (!ip) return // no non-loopback IPv4 interface in this environment — nothing to assert
    expect(isAllowedHost(`${ip}:8090`)).toBe(true)
  })

  it('allows hosts listed in ALLOWED_HOSTS', () => {
    const prev = process.env.ALLOWED_HOSTS
    process.env.ALLOWED_HOSTS = 'nstream.lan, other.example'
    try {
      expect(isAllowedHost('nstream.lan:8090')).toBe(true)
      expect(isAllowedHost('untrusted.example:8090')).toBe(false)
    } finally {
      process.env.ALLOWED_HOSTS = prev
    }
  })
})

describe('host guard on all routes', () => {
  let prevAllowed: string | undefined
  beforeEach(() => { prevAllowed = process.env.ALLOWED_HOSTS })
  afterEach(() => { process.env.ALLOWED_HOSTS = prevAllowed })

  it('rejects a rebound Host on a GET request', async () => {
    const app = setup()
    const res = await app.inject({ url: '/api/status', headers: { host: 'evil.example:8090' } })
    expect(res.statusCode).toBe(421)
    expect(res.json()).toEqual({ error: 'bad_host' })
  })

  it('rejects a rebound Host on a POST request', async () => {
    const app = setup()
    const res = await app.inject({ method: 'POST', url: '/api/logout', headers: { host: 'evil.example:8090' } })
    expect(res.statusCode).toBe(421)
  })

  it('rejects a rebound Host on an /internal route', async () => {
    const app = setup()
    const res = await app.inject({ url: '/internal/file/x', headers: { host: 'evil.example:8090' } })
    expect(res.statusCode).toBe(421)
  })

  it('allows the default app.inject() Host (localhost)', async () => {
    const app = setup()
    const res = await app.inject({ url: '/api/status' })
    expect(res.statusCode).toBe(200)
  })

  it('allows an explicit localhost:<port> Host', async () => {
    const app = setup()
    const res = await app.inject({ url: '/api/status', headers: { host: 'localhost:8090' } })
    expect(res.statusCode).toBe(200)
  })

  it('allows an explicit 127.0.0.1:<port> Host', async () => {
    const app = setup()
    const res = await app.inject({ url: '/api/status', headers: { host: '127.0.0.1:8090' } })
    expect(res.statusCode).toBe(200)
  })

  it('allows a LAN IP of this machine as Host', async () => {
    const ip = firstLanIPv4()
    if (!ip) return
    const app = setup()
    const res = await app.inject({ url: '/api/status', headers: { host: `${ip}:8090` } })
    expect(res.statusCode).toBe(200)
  })

  it('allows a Host listed in ALLOWED_HOSTS', async () => {
    process.env.ALLOWED_HOSTS = 'nstream.lan'
    const app = setup()
    const res = await app.inject({ url: '/api/status', headers: { host: 'nstream.lan:8090' } })
    expect(res.statusCode).toBe(200)
  })
})
