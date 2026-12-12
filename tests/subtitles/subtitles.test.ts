import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { decodeSubtitle, movieHash, movieHashOf, OpenSubtitlesClient } from '../../src/subtitles/opensubtitles.ts'
import { rankCandidates, releaseScore, SubtitleService } from '../../src/subtitles/service.ts'
import type { SubtitleCandidate } from '../../src/subtitles/opensubtitles.ts'

const cand = (o: Partial<SubtitleCandidate>): SubtitleCandidate => ({
  fileId: 1, release: '', language: 'hu', downloads: 0, hashMatch: false, hearingImpaired: false, machineTranslated: false, trusted: false, fps: null, fileName: null, ...o,
})

describe('movie hash', () => {
  it('is size + 64-bit LE word sums of head and tail, mod 2^64', () => {
    const head = Buffer.alloc(65536)
    const tail = Buffer.alloc(65536)
    head.writeBigUInt64LE(5n, 0)
    tail.writeBigUInt64LE(0xffffffffffffffffn, 8) // wraps around
    expect(movieHashOf(200000, head, tail)).toBe((200000n + 5n - 1n).toString(16).padStart(16, '0'))
  })

  it('reads the first and last 64 KiB of a streamable file', async () => {
    const data = Buffer.alloc(300000, 1)
    const file = { name: 'x.mkv', length: data.length, createReadStream: ({ start, end }: { start: number; end: number }) => Readable.from([data.subarray(start, end + 1)]) }
    expect(await movieHash(file)).toBe(movieHashOf(data.length, data.subarray(0, 65536), data.subarray(data.length - 65536)))
    expect(await movieHash({ ...file, length: 1000 })).toBeNull()
  })
})

it('decodes UTF-8 and falls back to Windows-1250 for Hungarian SRTs', () => {
  expect(decodeSubtitle(Buffer.from('﻿árvíztűrő', 'utf8'))).toBe('árvíztűrő')
  // "tűrő" in Windows-1250: ű = 0xFB, ő = 0xF5
  expect(decodeSubtitle(Buffer.from([0x74, 0xfb, 0x72, 0xf5]))).toBe('tűrő')
})

it('ranks hash matches first, then same group/source, human over machine translation', () => {
  const release = 'Dune.Part.Two.2024.1080p.BluRay.x264.HUN.ENG-PTHD'
  expect(releaseScore('Dune.Part.Two.2024.1080p.BluRay.x264-PTHD', release)).toBeGreaterThanOrEqual(80)
  expect(releaseScore('Dune Part Two 2024 2160p WEB-DL', release)).toBeLessThan(50)
  const ranked = rankCandidates([
    cand({ fileId: 1, release: 'Dune.Part.Two.2024.WEBRip', downloads: 900 }),
    cand({ fileId: 2, release: 'Dune.Part.Two.2024.1080p.BluRay.x264-PTHD', machineTranslated: true }),
    cand({ fileId: 3, release: 'Dune.Part.Two.2024.1080p.BluRay.x264-PTHD' }),
    cand({ fileId: 4, release: 'whatever', hashMatch: true }),
  ], release)
  expect(ranked.map((c) => c.fileId)).toEqual([4, 3, 1, 2])
})

it('searches with sorted lower-case params and downloads with the account token', async () => {
  const calls: { url: string; init?: RequestInit }[] = []
  const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init })
    if (url.endsWith('/login')) return Response.json({ token: 'T', base_url: 'vip-api.opensubtitles.com' })
    if (url.includes('/subtitles?')) return Response.json({ data: [{ attributes: { release: 'R', language: 'hu', moviehash_match: true, download_count: 3, files: [{ file_id: 42 }] } }] })
    if (url.endsWith('/download')) return Response.json({ link: 'https://dl.example/42.srt', remaining: 19 })
    return new Response(Buffer.from([0x74, 0xfb]))
  })
  const client = new OpenSubtitlesClient({ getApiKey: () => 'KEY', getCredentials: async () => ({ user: 'u', pass: 'p' }), fetch: fetchFn })
  const found = await client.search({ imdbId: 'tt0133093', moviehash: 'ABCDEF0123456789', languages: ['hu'] })
  expect(calls[0].url).toBe('https://api.opensubtitles.com/api/v1/subtitles?imdb_id=133093&languages=hu&moviehash=abcdef0123456789')
  expect(found[0]).toMatchObject({ fileId: 42, hashMatch: true, downloads: 3 })
  expect(await client.download(42)).toBe('tű')
  const dl = calls.find((c) => c.url.endsWith('/download'))!
  expect(dl.url).toBe('https://vip-api.opensubtitles.com/api/v1/download')
  expect((dl.init?.headers as Record<string, string>).authorization).toBe('Bearer T')
})

it('stores downloads per torrent file as WebVTT tracks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subs-'))
  const provider = {
    configured: () => true,
    search: vi.fn(async () => [cand({ fileId: 7, release: 'Movie.2020.1080p.WEB-DL-GRP', hashMatch: true })]),
    download: vi.fn(async () => '1\n00:00:01,000 --> 00:00:02,500\nSzia!\n'),
  }
  const svc = new SubtitleService({
    dir,
    provider,
    tmdb: { details: async () => ({ imdbId: 'tt1' }) as never, showDetails: async () => ({ imdbId: 'tt2' }) as never },
    hash: async () => '0123456789abcdef',
  })
  const ctx = { tmdbId: 1, torrentId: '99', fileIndex: 0, episode: null, file: { name: 'm.mkv', length: 1, createReadStream: () => Readable.from([]) }, releaseName: 'Movie.2020.1080p.WEB-DL-GRP' }
  const results = await svc.search(ctx)
  expect(provider.search).toHaveBeenCalledWith(expect.objectContaining({ imdbId: 'tt1', moviehash: '0123456789abcdef', languages: ['hu'] }))
  expect(results[0]).toMatchObject({ fileId: 7, saved: false, score: 100 })
  const track = await svc.download(ctx, results[0])
  expect(track).toMatchObject({ id: 'dl-7', lang: 'hun', kind: 'text', external: true })
  expect(svc.list('99', 0).map((t) => t.id)).toEqual(['dl-7'])
  expect(svc.read('99', 0, 'dl-7')).toMatch(/^WEBVTT[\s\S]*00:00:01\.000 --> 00:00:02\.500\nSzia!/)
  expect((await svc.search(ctx))[0].saved).toBe(true)
  svc.remove('99', 0, 'dl-7')
  expect(svc.list('99', 0)).toEqual([])
})
