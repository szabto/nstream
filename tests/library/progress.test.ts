import { describe, it, expect } from 'vitest'
import { openDb } from '../../src/db/index.ts'
import { ProgressStore } from '../../src/library/progress.ts'

function store() {
  let t = 1000
  const s = new ProgressStore(openDb(':memory:'), () => t)
  return { s, tick: () => { t += 1000 } }
}

describe('ProgressStore', () => {
  it('saves and reads progress', () => {
    const { s } = store()
    s.save({ tmdbId: 1, imdbId: 'tt1', torrentId: '9', position: 120, duration: 6000 })
    expect(s.get(1)).toEqual({ tmdbId: 1, imdbId: 'tt1', torrentId: '9', position: 120, duration: 6000, watched: false, updatedAt: 1000 })
    expect(s.get(2)).toBeNull()
  })

  it('marks watched at 90 % and keeps it watched', () => {
    const { s } = store()
    expect(s.save({ tmdbId: 1, position: 5400, duration: 6000 }).watched).toBe(true)
    expect(s.save({ tmdbId: 1, position: 10, duration: 6000 }).watched).toBe(true)
  })

  it('keeps imdb/torrent ids when later saves omit them', () => {
    const { s } = store()
    s.save({ tmdbId: 1, imdbId: 'tt1', torrentId: '9', position: 1, duration: 10 })
    expect(s.save({ tmdbId: 1, position: 2, duration: 10 })).toMatchObject({ imdbId: 'tt1', torrentId: '9' })
  })

  it('setWatched toggles; unwatching resets position', () => {
    const { s } = store()
    expect(s.setWatched(5, true)).toMatchObject({ tmdbId: 5, watched: true })
    s.save({ tmdbId: 5, position: 300, duration: 6000 })
    expect(s.setWatched(5, false)).toMatchObject({ watched: false, position: 0 })
  })

  it('continueWatching lists unfinished items >= 60 s, newest first; watched lists finished', () => {
    const { s, tick } = store()
    s.save({ tmdbId: 1, position: 30, duration: 6000 }); tick()
    s.save({ tmdbId: 2, position: 600, duration: 6000 }); tick()
    s.save({ tmdbId: 3, position: 900, duration: 6000 }); tick()
    s.save({ tmdbId: 4, position: 5900, duration: 6000 })
    expect(s.continueWatching().map((p) => p.tmdbId)).toEqual([3, 2])
    expect(s.watched().map((p) => p.tmdbId)).toEqual([4])
    expect([...s.many([1, 4, 99]).keys()].sort()).toEqual([1, 4])
  })
})
