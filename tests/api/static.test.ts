import { it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerStatic } from '../../src/app.ts'
import Fastify from 'fastify'

it('serves the SPA with index.html fallback but keeps API 404s as JSON', async () => {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-dist-'))
  fs.writeFileSync(path.join(dist, 'index.html'), '<div id="root"></div>')
  fs.mkdirSync(path.join(dist, 'assets'))
  fs.writeFileSync(path.join(dist, 'assets', 'app.js'), 'console.log(1)')
  const app = Fastify()
  registerStatic(app, dist)
  expect((await app.inject('/assets/app.js')).body).toBe('console.log(1)')
  expect((await app.inject('/movie/603')).body).toContain('root')
  const api = await app.inject('/api/nope')
  expect(api.statusCode).toBe(404)
  expect(api.json()).toEqual({ error: 'not_found' })
})
