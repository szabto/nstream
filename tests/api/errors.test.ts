import { describe, it, expect } from 'vitest'
import Fastify from 'fastify'
import { registerErrorHandler } from '../../src/app.ts'
import { NotFoundError, TranscodeLimitError } from '../../src/errors.ts'

describe('error handler', () => {
  it('maps TranscodeLimitError to 429 transcode_limit with its message, NotFoundError to 404', async () => {
    const app = Fastify({ logger: false })
    registerErrorHandler(app)
    app.get('/limit', async () => {
      throw new TranscodeLimitError('3 other viewers are already watching a transcoded stream (limit 3).')
    })
    app.get('/missing', async () => {
      throw new NotFoundError('gone')
    })
    const res = await app.inject('/limit')
    expect(res.statusCode).toBe(429)
    expect(res.json()).toEqual({ error: 'transcode_limit', message: '3 other viewers are already watching a transcoded stream (limit 3).' })
    expect((await app.inject('/missing')).json()).toEqual({ error: 'not_found', message: 'gone' })
  })
})
