import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDb } from '../../src/db/index.ts'
import { CacheIndex, chooseEvictions, diskUsage } from '../../src/playback/cacheIndex.ts'

describe('chooseEvictions', () => {
  const e = (torrentId: string, bytes: number, lastAccess: number, seeding = false) =>
    ({ torrentId, path: `/x/${torrentId}`, bytes, lastAccess, name: null, tmdbId: null, sizeBytes: 0, downloadedBytes: 0, uploadedBytes: 0, seeding })
  it('evicts least recently used until under the limit, skipping active', () => {
    const entries = [e('a', 40, 1), e('b', 40, 2), e('c', 40, 3)]
    expect(chooseEvictions(entries, 100, new Set()).map((x) => x.torrentId)).toEqual(['a'])
    expect(chooseEvictions(entries, 50, new Set(['a'])).map((x) => x.torrentId)).toEqual(['b', 'c'])
    expect(chooseEvictions(entries, 200, new Set())).toEqual([])
  })

  it('never evicts a seeding torrent', () => {
    const entries = [e('a', 40, 1, true), e('b', 40, 2), e('c', 40, 3)]
    expect(chooseEvictions(entries, 50, new Set()).map((x) => x.torrentId)).toEqual(['b', 'c'])
    expect(chooseEvictions(entries, 0, new Set()).map((x) => x.torrentId)).toEqual(['b', 'c'])
  })
})

describe('CacheIndex', () => {
  it('touches, evicts from disk and clears', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-cache-'))
    let t = 0
    const idx = new CacheIndex(openDb(':memory:'), () => ++t)
    for (const id of ['a', 'b']) {
      fs.mkdirSync(path.join(root, id))
      fs.writeFileSync(path.join(root, id, 'f'), Buffer.alloc(8192, 1))
      idx.touch(id, path.join(root, id), await diskUsage(path.join(root, id)))
    }
    expect(idx.all().map((x) => x.torrentId)).toEqual(['a', 'b'])
    expect(idx.all()[0].bytes).toBeGreaterThanOrEqual(8192)
    expect(await idx.evict(idx.all()[0].bytes, new Set())).toEqual(['a'])
    expect(fs.existsSync(path.join(root, 'a'))).toBe(false)
    expect(await idx.clear(new Set(['b']))).toEqual([])
    expect(await idx.clear(new Set())).toEqual(['b'])
    expect(idx.all()).toEqual([])
  })

  it('touch() stores meta and keeps existing meta when a later touch omits it', () => {
    const idx = new CacheIndex(openDb(':memory:'), () => 1)
    idx.touch('a', '/x/a', 0, { name: 'Movie.2020.1080p', tmdbId: 603, sizeBytes: 9_000_000_000 })
    expect(idx.all()[0]).toMatchObject({ torrentId: 'a', name: 'Movie.2020.1080p', tmdbId: 603, sizeBytes: 9_000_000_000, downloadedBytes: 0, uploadedBytes: 0 })
    idx.touch('a', '/x/a', 123)
    expect(idx.all()[0]).toMatchObject({ bytes: 123, name: 'Movie.2020.1080p', tmdbId: 603, sizeBytes: 9_000_000_000 })
  })

  it('addTransfer accumulates lifetime download/upload totals', () => {
    const idx = new CacheIndex(openDb(':memory:'), () => 1)
    idx.touch('a', '/x/a', 0, { sizeBytes: 100 })
    idx.addTransfer('a', 10, 2)
    idx.addTransfer('a', 5, 1)
    expect(idx.all()[0]).toMatchObject({ downloadedBytes: 15, uploadedBytes: 3 })
  })

  it('setSeeding() persists the flag; clear() and evict() skip seeding torrents', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-cache-seed-'))
    let t = 0
    const idx = new CacheIndex(openDb(':memory:'), () => ++t)
    for (const id of ['a', 'b']) {
      fs.mkdirSync(path.join(root, id))
      idx.touch(id, path.join(root, id), 100)
    }
    expect(idx.all().map((x) => x.seeding)).toEqual([false, false])
    expect(idx.setSeeding('a', true)).toBe(true)
    expect(idx.setSeeding('nope', true)).toBe(false)
    expect(idx.all().find((x) => x.torrentId === 'a')?.seeding).toBe(true)
    expect(idx.seedingIds()).toEqual(['a'])
    expect(await idx.evict(0, new Set())).toEqual(['b'])
    expect(await idx.clear(new Set())).toEqual([])
    expect(fs.existsSync(path.join(root, 'a'))).toBe(true)
    idx.setSeeding('a', false)
    expect(idx.seedingIds()).toEqual([])
    expect(await idx.clear(new Set())).toEqual(['a'])
  })

  it('remove() deletes the dir and row, returning false for unknown ids', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-cache-remove-'))
    const idx = new CacheIndex(openDb(':memory:'), () => 1)
    fs.mkdirSync(path.join(root, 'a'))
    fs.writeFileSync(path.join(root, 'a', 'f'), 'x')
    idx.touch('a', path.join(root, 'a'), 1)
    expect(await idx.remove('nope')).toBe(false)
    expect(await idx.remove('a')).toBe(true)
    expect(fs.existsSync(path.join(root, 'a'))).toBe(false)
    expect(idx.all()).toEqual([])
  })

  it('derives the torrent dir from torrentDir + id, ignoring a stale stored path (db copied from another host)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-cache-moved-'))
    const db = openDb(':memory:')
    // Rows written on the old machine (absolute Mac paths that don't exist here).
    const old = new CacheIndex(db, () => 1)
    old.touch('a', '/Users/someone/nstream/data/torrents/a', 10)
    old.touch('b', '/Users/someone/nstream/data/torrents/b', 10)
    for (const id of ['a', 'b']) {
      fs.mkdirSync(path.join(root, id))
      fs.writeFileSync(path.join(root, id, 'f'), 'x')
    }
    const idx = new CacheIndex(db, () => 2, root)
    expect(idx.all().map((e) => e.path)).toEqual([path.join(root, 'a'), path.join(root, 'b')])
    expect(await idx.remove('a')).toBe(true)
    expect(fs.existsSync(path.join(root, 'a'))).toBe(false)
    expect(await idx.evict(0, new Set())).toEqual(['b'])
    expect(fs.existsSync(path.join(root, 'b'))).toBe(false)
  })

  it('never removes outside torrentDir for a malformed id', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-cache-bad-'))
    const idx = new CacheIndex(openDb(':memory:'), () => 1, path.join(root, 'torrents'))
    fs.mkdirSync(path.join(root, 'keep'))
    idx.touch('../keep', '/whatever', 1)
    expect(await idx.remove('../keep')).toBe(true)
    expect(fs.existsSync(path.join(root, 'keep'))).toBe(true)
  })

  it('evict()/clear() with a live guard: each removal re-checks protection under the torrent\'s lock', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-cache-live-'))
    let t = 0
    const idx = new CacheIndex(openDb(':memory:'), () => ++t, root)
    for (const id of ['a', 'b', 'c']) {
      fs.mkdirSync(path.join(root, id))
      fs.writeFileSync(path.join(root, id, 'f'), 'x')
      idx.touch(id, path.join(root, id), 100)
    }
    const claimed = new Set<string>()
    const locked: string[] = []
    const guard = {
      isProtected: (id: string) => claimed.has(id),
      lock: async <T,>(id: string, fn: () => Promise<T>): Promise<T> => {
        locked.push(id)
        if (id === 'b') claimed.add('b') // a start claimed b while eviction waited for b's lock
        return fn()
      },
    }
    expect(await idx.evict(0, guard)).toEqual(['a', 'c'])
    expect(locked).toEqual(['a', 'b', 'c'])
    expect(fs.existsSync(path.join(root, 'b', 'f'))).toBe(true)
    // Already protected before its turn: skipped without even taking the lock.
    locked.length = 0
    expect(await idx.clear(guard)).toEqual([])
    expect(locked).toEqual([])
  })
})
