import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDb } from '../../src/db/index.ts'
import { CacheIndex, chooseEvictions, diskUsage } from '../../src/playback/cacheIndex.ts'

describe('chooseEvictions', () => {
  const e = (torrentId: string, bytes: number, lastAccess: number) => ({ torrentId, path: `/x/${torrentId}`, bytes, lastAccess })
  it('evicts least recently used until under the limit, skipping active', () => {
    const entries = [e('a', 40, 1), e('b', 40, 2), e('c', 40, 3)]
    expect(chooseEvictions(entries, 100, new Set()).map((x) => x.torrentId)).toEqual(['a'])
    expect(chooseEvictions(entries, 50, new Set(['a'])).map((x) => x.torrentId)).toEqual(['b', 'c'])
    expect(chooseEvictions(entries, 200, new Set())).toEqual([])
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
})
