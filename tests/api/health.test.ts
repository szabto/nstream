import { it, expect } from 'vitest'
import Fastify from 'fastify'
import { registerHealthRoutes } from '../../src/api/health.ts'

it('GET /api/health returns ok', async () => {
  const app = Fastify()
  registerHealthRoutes(app)
  const res = await app.inject('/api/health')
  expect(res.statusCode).toBe(200)
  expect(res.json()).toEqual({ ok: true })
})
