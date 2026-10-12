import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { HybridStore } from '../../src/torrent/hybridStore.ts'

const CL = 1024

function mk(memoryLimitBytes: number) {
  const spillDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ns-hybrid-')), 'spill', 'tid')
  let created: HybridStore | null = null
  const store = new HybridStore(CL, { memoryLimitBytes, spillDir, onCreate: (s) => (created = s) })
  return { store, spillDir, created: () => created }
}

const put = (s: HybridStore, i: number, buf: Buffer) => new Promise<void>((res, rej) => s.put(i, buf, (err) => (err ? rej(err) : res())))
const get = (s: HybridStore, i: number, opts?: { offset?: number; length?: number }) =>
  new Promise<Buffer>((res, rej) => s.get(i, opts ?? null, (err, buf) => (err ? rej(err) : res(buf!))))
const close = (s: HybridStore) => new Promise<void>((res) => s.close(() => res()))
const destroy = (s: HybridStore) => new Promise<void>((res) => s.destroy(() => res()))
const chunk = (fill: number, len = CL) => Buffer.alloc(len, fill)

describe('HybridStore', () => {
  it('exposes chunkLength and reports itself via onCreate', () => {
    const { store, created } = mk(10 * CL)
    expect(store.chunkLength).toBe(CL)
    expect(created()).toBe(store)
  })

  it('keeps chunks in memory up to the limit and serves full and partial reads', async () => {
    const { store, spillDir } = mk(2 * CL)
    await put(store, 0, chunk(1))
    await put(store, 1, chunk(2))
    expect(store.stats()).toEqual({ memoryBytes: 2 * CL, spilledBytes: 0, memoryChunks: 2, spilledChunks: 0, memoryLimitBytes: 2 * CL })
    expect((await get(store, 1)).equals(chunk(2))).toBe(true)
    const part = await get(store, 0, { offset: 10, length: 5 })
    expect(part.equals(chunk(1, 5))).toBe(true)
    expect(fs.existsSync(spillDir)).toBe(false)
  })

  it('spills chunks beyond the memory limit to disk and reads them back', async () => {
    const { store, spillDir } = mk(2 * CL)
    await put(store, 0, chunk(1))
    await put(store, 1, chunk(2))
    await put(store, 2, chunk(3))
    await put(store, 7, chunk(8, 300)) // a short last chunk
    expect(store.stats()).toMatchObject({ memoryBytes: 2 * CL, spilledBytes: CL + 300, memoryChunks: 2, spilledChunks: 2 })
    expect(fs.readdirSync(spillDir).sort()).toEqual(['2', '7'])
    expect((await get(store, 2)).equals(chunk(3))).toBe(true)
    expect((await get(store, 7, { offset: 100 })).equals(chunk(8, 200))).toBe(true)
    expect((await get(store, 2, { offset: 1000, length: 24 })).equals(chunk(3, 24))).toBe(true)
  })

  it('evict() frees memory or disk; freed memory is reused by later puts', async () => {
    const { store, spillDir } = mk(2 * CL)
    await put(store, 0, chunk(1))
    await put(store, 1, chunk(2))
    await put(store, 2, chunk(3)) // spilled
    expect(store.has(0)).toBe(true)
    store.evict(0)
    expect(store.has(0)).toBe(false)
    await store.evict(2)
    expect(store.stats()).toMatchObject({ memoryBytes: CL, spilledBytes: 0, memoryChunks: 1, spilledChunks: 0 })
    expect(fs.readdirSync(spillDir)).toEqual([])
    await expect(get(store, 0)).rejects.toThrow(/not found/i)
    await expect(get(store, 2)).rejects.toThrow(/not found/i)
    await put(store, 3, chunk(4)) // fits in memory again
    expect(store.stats()).toMatchObject({ memoryBytes: 2 * CL, spilledChunks: 0 })
    expect(store.keys().sort()).toEqual([1, 3])
    store.evict(99) // unknown: no-op
  })

  it('setMemoryLimit() changes where later chunks go; chunks already in memory stay', async () => {
    const { store } = mk(2 * CL)
    await put(store, 0, chunk(1))
    await put(store, 1, chunk(2))
    store.setMemoryLimit(CL)
    expect(store.stats().memoryLimitBytes).toBe(CL)
    await put(store, 2, chunk(3))
    expect(store.stats()).toMatchObject({ memoryChunks: 2, spilledChunks: 1 })
    store.setMemoryLimit(4 * CL)
    await put(store, 3, chunk(4))
    expect(store.stats()).toMatchObject({ memoryChunks: 3, spilledChunks: 1 })
    expect((await get(store, 2)).equals(chunk(3))).toBe(true)
  })

  it('re-putting an index replaces it without double counting', async () => {
    const { store } = mk(2 * CL)
    await put(store, 0, chunk(1))
    await put(store, 0, chunk(9))
    expect(store.stats()).toMatchObject({ memoryBytes: CL, memoryChunks: 1 })
    expect((await get(store, 0)).equals(chunk(9))).toBe(true)
  })

  it('a chunk evicted while its spill write is in flight is not resurrected', async () => {
    const { store, spillDir } = mk(0)
    const p = put(store, 5, chunk(5))
    store.evict(5)
    await p
    expect(store.has(5)).toBe(false)
    expect(store.stats()).toMatchObject({ spilledBytes: 0, spilledChunks: 0 })
    await new Promise((r) => setTimeout(r, 20))
    expect(fs.existsSync(path.join(spillDir, '5'))).toBe(false)
  })

  it('close() and destroy() remove the spill dir; later calls error', async () => {
    const { store, spillDir } = mk(0)
    await put(store, 0, chunk(1))
    expect(fs.existsSync(spillDir)).toBe(true)
    await destroy(store)
    expect(fs.existsSync(spillDir)).toBe(false)
    expect(store.stats()).toMatchObject({ memoryBytes: 0, spilledBytes: 0 })
    await expect(get(store, 0)).rejects.toThrow(/closed/i)
    await expect(put(store, 1, chunk(1))).rejects.toThrow(/closed/i)

    const b = mk(0)
    await put(b.store, 0, chunk(1))
    await close(b.store)
    expect(fs.existsSync(b.spillDir)).toBe(false)
  })
})
