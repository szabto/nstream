import { describe, it, expect } from 'vitest'
import { Readable } from 'node:stream'
import Fastify from 'fastify'
import { parseRange, sendRange } from '../../src/torrent/range.ts'

describe('parseRange', () => {
  it('parses open, closed and suffix ranges', () => {
    expect(parseRange(undefined, 100)).toBeNull()
    expect(parseRange('bytes=0-', 100)).toEqual({ start: 0, end: 99 })
    expect(parseRange('bytes=10-19', 100)).toEqual({ start: 10, end: 19 })
    expect(parseRange('bytes=90-500', 100)).toEqual({ start: 90, end: 99 })
    expect(parseRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 })
  })
  it('flags unsatisfiable ranges and ignores garbage', () => {
    expect(parseRange('bytes=100-', 100)).toBe('unsatisfiable')
    expect(parseRange('bytes=20-10', 100)).toBe('unsatisfiable')
    expect(parseRange('items=0-1', 100)).toBeNull()
  })
})

describe('sendRange', () => {
  const data = Buffer.from('0123456789')
  const file = { name: 'f', length: data.length, createReadStream: ({ start, end }: { start: number; end: number }) => Readable.from([data.subarray(start, end + 1)]) }
  const app = Fastify()
  app.get('/f', (req, reply) => sendRange(reply, file, req.headers.range))

  it('200 with full body when no Range header', async () => {
    const res = await app.inject('/f')
    expect(res.statusCode).toBe(200)
    expect(res.headers['accept-ranges']).toBe('bytes')
    expect(res.body).toBe('0123456789')
  })

  it('206 partial content', async () => {
    const res = await app.inject({ url: '/f', headers: { range: 'bytes=2-5' } })
    expect(res.statusCode).toBe(206)
    expect(res.headers['content-range']).toBe('bytes 2-5/10')
    expect(res.headers['content-length']).toBe('4')
    expect(res.body).toBe('2345')
  })

  it('416 when unsatisfiable', async () => {
    const res = await app.inject({ url: '/f', headers: { range: 'bytes=50-' } })
    expect(res.statusCode).toBe(416)
    expect(res.headers['content-range']).toBe('bytes */10')
  })

  describe('HEAD (Fastify auto-creates HEAD routes and drains a returned stream)', () => {
    const opened: { start: number; end: number }[] = []
    const spy = { name: 'f', length: 10, createReadStream: (r: { start: number; end: number }) => { opened.push(r); return Readable.from([data.subarray(r.start, r.end + 1)]) } }
    const headApp = Fastify()
    headApp.get('/f', (req, reply) => sendRange(reply, spy, req.headers.range, 'video/x-matroska'))

    it('without Range: 200 + full-size headers, empty body, file never opened', async () => {
      const res = await headApp.inject({ method: 'HEAD', url: '/f' })
      expect(res.statusCode).toBe(200)
      expect(res.headers['content-length']).toBe('10')
      expect(res.headers['accept-ranges']).toBe('bytes')
      expect(res.headers['content-type']).toBe('video/x-matroska')
      expect(res.headers['content-range']).toBeUndefined()
      expect(res.body).toBe('')
      expect(opened).toEqual([])
    })

    it('with Range: 206 + content-range, empty body, file never opened', async () => {
      const res = await headApp.inject({ method: 'HEAD', url: '/f', headers: { range: 'bytes=2-5' } })
      expect(res.statusCode).toBe(206)
      expect(res.headers['content-length']).toBe('4')
      expect(res.headers['content-range']).toBe('bytes 2-5/10')
      expect(res.body).toBe('')
      expect(opened).toEqual([])
    })

    it('unsatisfiable stays 416; GET still streams', async () => {
      expect((await headApp.inject({ method: 'HEAD', url: '/f', headers: { range: 'bytes=50-' } })).statusCode).toBe(416)
      expect(opened).toEqual([])
      const get = await headApp.inject({ url: '/f', headers: { range: 'bytes=2-5' } })
      expect(get.body).toBe('2345')
      expect(opened).toEqual([{ start: 2, end: 5 }])
    })
  })
})
