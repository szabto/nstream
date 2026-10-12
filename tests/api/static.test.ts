import { it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerStatic } from '../../src/app.ts'
import Fastify from 'fastify'

function makeDist() {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-dist-'))
  fs.writeFileSync(path.join(dist, 'index.html'), '<div id="root"></div>')
  fs.mkdirSync(path.join(dist, 'assets'))
  fs.writeFileSync(path.join(dist, 'assets', 'app.js'), 'console.log(1)')
  return dist
}

it('serves the SPA with index.html fallback but keeps API 404s as JSON', async () => {
  const dist = makeDist()
  const app = Fastify()
  registerStatic(app, dist)
  expect((await app.inject('/assets/app.js')).body).toBe('console.log(1)')
  expect((await app.inject('/movie/603')).body).toContain('root')
  const api = await app.inject('/api/nope')
  expect(api.statusCode).toBe(404)
  expect(api.json()).toEqual({ error: 'not_found' })
})

it('serves an asset added to disk after the server started (survives a rebuild)', async () => {
  const dist = makeDist()
  const app = Fastify()
  registerStatic(app, dist)
  await app.ready()
  // Simulate a `vite build` happening while the server is still running: a brand-new
  // asset filename appears on disk after static serving was registered.
  fs.writeFileSync(path.join(dist, 'assets', 'new-abc123.js'), 'console.log(2)')
  const res = await app.inject('/assets/new-abc123.js')
  expect(res.statusCode).toBe(200)
  expect(res.body).toBe('console.log(2)')
  expect(res.headers['content-type']).toMatch(/javascript/)
})

it('returns a real 404 (not the SPA shell) for a missing asset path', async () => {
  const dist = makeDist()
  const app = Fastify()
  registerStatic(app, dist)
  const res = await app.inject('/assets/missing.js')
  expect(res.statusCode).toBe(404)
  expect(res.headers['content-type']).toMatch(/json/)
  expect(res.json()).toEqual({ error: 'not_found' })
})

it('still falls back to index.html for an app route', async () => {
  const dist = makeDist()
  const app = Fastify()
  registerStatic(app, dist)
  const res = await app.inject('/movie/1')
  expect(res.statusCode).toBe(200)
  expect(res.headers['content-type']).toContain('text/html')
  expect(res.body).toContain('root')
})
