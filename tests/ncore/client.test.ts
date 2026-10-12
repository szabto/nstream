import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import { NcoreClient } from '../../src/ncore/client.ts'
import type { FetchLike } from '../../src/ncore/client.ts'
import { NcoreAuthError } from '../../src/errors.ts'

const fixture = fs.readFileSync(new URL('../fixtures/ncore-search-matrix.json', import.meta.url), 'utf8')

interface Call { url: string; method: string; body: string | null; cookie: string | null }

function fakeFetch(responses: (() => Response)[]): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = []
  const fetch: FetchLike = async (url, init) => {
    const headers = new Headers(init?.headers)
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? String(init.body) : null, cookie: headers.get('cookie') })
    const next = responses.shift()
    if (!next) throw new Error(`unexpected request ${url}`)
    return next()
  }
  return { fetch, calls }
}

const redirect = (location: string, cookies: string[] = []) => () =>
  new Response(null, { status: 302, headers: [['location', location], ...cookies.map((c) => ['set-cookie', c] as [string, string])] })
const json = (body: string) => () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })
const html = (body: string) => () => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } })

function client(responses: (() => Response)[], creds: { user: string; pass: string } | null = { user: 'u', pass: 'p' }) {
  const { fetch, calls } = fakeFetch(responses)
  let saved: string | null = null
  const getCredentials = vi.fn(async () => creds)
  const c = new NcoreClient({ fetch, loadCookies: () => saved, saveCookies: (s) => { saved = s }, getCredentials })
  return { c, calls, getCredentials, saved: () => saved }
}

describe('NcoreClient.login', () => {
  it('posts the login form and stores the session cookie', async () => {
    const { c, calls, saved } = client([redirect('index.php', ['PHPSESSID=abc123; path=/; HttpOnly'])])
    await c.login('user1', 'secret')
    expect(calls[0].url).toBe('https://ncore.pro/login.php')
    expect(calls[0].method).toBe('POST')
    const form = new URLSearchParams(calls[0].body!)
    expect(Object.fromEntries(form)).toEqual({ set_lang: 'hu', submitted: '1', nev: 'user1', pass: 'secret', ne_leptessen_ki: '1' })
    expect(saved()).toBe('PHPSESSID=abc123')
  })

  it('throws NcoreAuthError when redirected back to login', async () => {
    const { c } = client([redirect('login.php?problema_belepes=1')])
    await expect(c.login('u', 'bad')).rejects.toBeInstanceOf(NcoreAuthError)
  })

  it('throws NcoreAuthError when the login page is re-rendered', async () => {
    const { c } = client([html('<form action="login.php"><input name="nev"></form>')])
    await expect(c.login('u', 'bad')).rejects.toBeInstanceOf(NcoreAuthError)
  })
})

describe('NcoreClient.search', () => {
  it('queries by imdb across movie categories and returns results', async () => {
    const { c, calls } = client([redirect('index.php', ['PHPSESSID=s1']), json(fixture)])
    await c.login('u', 'p')
    const results = await c.search('tt0133093', 'imdb')
    expect(results).toHaveLength(3)
    expect(results[0].torrent_id).toBe('3951786')
    const url = new URL(calls[1].url)
    expect(url.pathname).toBe('/torrents.php')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      mire: 'tt0133093', miben: 'imdb', tipus: 'kivalasztottak_kozott', kivalasztott_tipus: 'hd_hun,hd,xvid_hun,xvid', jsons: 'true',
    })
    expect(calls[1].cookie).toBe('PHPSESSID=s1')
  })

  it('returns [] when nCore answers with no results / non-JSON', async () => {
    const { c } = client([json('{"results":[]}'), html('<p>Nincs találat</p>')])
    expect(await c.search('x', 'name')).toEqual([])
    expect(await c.search('y', 'name')).toEqual([])
  })

  it('relogs in once when session expired, then retries', async () => {
    const { c, calls, getCredentials } = client([
      redirect('login.php'),
      redirect('index.php', ['PHPSESSID=fresh']),
      json(fixture),
    ])
    const results = await c.search('tt0133093', 'imdb')
    expect(results).toHaveLength(3)
    expect(getCredentials).toHaveBeenCalledTimes(1)
    expect(calls.map((x) => x.method)).toEqual(['GET', 'POST', 'GET'])
    expect(calls[2].cookie).toBe('PHPSESSID=fresh')
  })

  it('throws NcoreAuthError when relogin fails', async () => {
    const { c } = client([redirect('login.php'), redirect('login.php?problema_belepes=1')])
    await expect(c.search('tt1', 'imdb')).rejects.toBeInstanceOf(NcoreAuthError)
  })

  it('throws NcoreAuthError when no credentials are stored', async () => {
    const { c } = client([redirect('login.php')], null)
    await expect(c.search('tt1', 'imdb')).rejects.toBeInstanceOf(NcoreAuthError)
  })
})

describe('NcoreClient.downloadTorrent', () => {
  it('returns the bencoded torrent bytes', async () => {
    const { c, calls } = client([() => new Response(Buffer.from('d8:announce3:urle'), { status: 200 })])
    const buf = await c.downloadTorrent('https://ncore.pro/torrents.php?action=download&id=1&key=00000000000000000000000000000000')
    expect(buf.toString()).toBe('d8:announce3:urle')
    expect(calls[0].url).toBe('https://ncore.pro/torrents.php?action=download&id=1&key=00000000000000000000000000000000')
  })

  it('refuses non-nCore hosts', async () => {
    const { c } = client([])
    await expect(c.downloadTorrent('https://evil.example/x.torrent')).rejects.toThrow(/nCore/)
  })

  it('rejects responses that are not torrent files', async () => {
    const { c } = client([html('<html>error</html>')])
    await expect(c.downloadTorrent('https://ncore.pro/torrents.php?action=download&id=1&key=0')).rejects.toThrow(/torrent file/)
  })
})
