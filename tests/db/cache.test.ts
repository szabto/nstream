import { describe, it, expect, vi } from 'vitest'
import { openDb } from '../../src/db/index.ts'
import { cachedJson } from '../../src/db/cache.ts'

describe('cachedJson', () => {
  it('loads once and serves from cache within ttl', async () => {
    const db = openDb(':memory:')
    const load = vi.fn(async () => ({ n: 1 }))
    expect(await cachedJson(db, 'k', 1000, 0, load)).toEqual({ n: 1 })
    expect(await cachedJson(db, 'k', 1000, 500, load)).toEqual({ n: 1 })
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('reloads after ttl', async () => {
    const db = openDb(':memory:')
    let n = 0
    const load = async () => ({ n: ++n })
    await cachedJson(db, 'k', 1000, 0, load)
    expect(await cachedJson(db, 'k', 1000, 2000, load)).toEqual({ n: 2 })
  })

  it('returns stale value when reload fails', async () => {
    const db = openDb(':memory:')
    await cachedJson(db, 'k', 1000, 0, async () => ({ n: 1 }))
    const v = await cachedJson(db, 'k', 1000, 5000, async () => { throw new Error('down') })
    expect(v).toEqual({ n: 1 })
  })

  it('throws when nothing cached and load fails', async () => {
    const db = openDb(':memory:')
    await expect(cachedJson(db, 'k', 1000, 0, async () => { throw new Error('down') })).rejects.toThrow('down')
  })
})
