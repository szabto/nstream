import { Readable } from 'node:stream'
import type { FastifyReply } from 'fastify'
import type { StreamableFile } from './engine.ts'

export type ByteRange = { start: number; end: number }

export function parseRange(header: string | undefined, size: number): ByteRange | null | 'unsatisfiable' {
  if (!header) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!m || (m[1] === '' && m[2] === '')) return null
  let start: number
  let end: number
  if (m[1] === '') {
    const suffix = Number(m[2])
    if (suffix === 0) return 'unsatisfiable'
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(m[1])
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1)
  }
  if (start >= size || start > end) return 'unsatisfiable'
  return { start, end }
}

export function sendRange(
  reply: FastifyReply,
  file: StreamableFile,
  rangeHeader: string | undefined,
  contentType = 'application/octet-stream',
): FastifyReply {
  const range = parseRange(rangeHeader, file.length)
  if (range === 'unsatisfiable') return reply.code(416).header('content-range', `bytes */${file.length}`).send()
  const { start, end } = range ?? { start: 0, end: file.length - 1 }
  reply
    .code(range ? 206 : 200)
    .header('accept-ranges', 'bytes')
    .header('content-type', contentType)
    .header('content-length', String(end - start + 1))
  if (range) reply.header('content-range', `bytes ${start}-${end}/${file.length}`)
  // Fastify auto-creates HEAD routes and drains (resume()s) whatever stream the GET handler
  // returns — for a torrent file that would download the whole range. Never open the file for
  // HEAD. An empty stream (rather than an empty string/undefined, for which Fastify's HEAD
  // handler overwrites content-length with 0) keeps the real headers intact.
  if (reply.request.method === 'HEAD') return reply.send(Readable.from([]))
  return reply.send(file.createReadStream({ start, end }))
}
