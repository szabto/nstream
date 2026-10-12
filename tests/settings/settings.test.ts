import { describe, it, expect } from 'vitest'
import { openDb } from '../../src/db/index.ts'
import { DEFAULT_SETTINGS, SettingsStore, clearNcoreCookies, loadNcoreCookies, saveNcoreCookies } from '../../src/settings/settings.ts'

describe('SettingsStore', () => {
  it('returns defaults, then persisted patches', () => {
    const db = openDb(':memory:')
    const s = new SettingsStore(db)
    expect(s.get()).toEqual(DEFAULT_SETTINGS)
    expect(DEFAULT_SETTINGS).toEqual({ tmdbKey: null, lang: 'hu', maxResolution: '1080p', cacheLimitGb: 100, showAllReleases: false, ncoreUser: null })
    s.update({ lang: 'en', cacheLimitGb: 50 })
    expect(new SettingsStore(db).get()).toMatchObject({ lang: 'en', cacheLimitGb: 50, maxResolution: '1080p' })
  })

  it('ignores unknown keys', () => {
    const s = new SettingsStore(openDb(':memory:'))
    s.update({ bogus: 1 } as never)
    expect(s.get()).toEqual(DEFAULT_SETTINGS)
  })
})

describe('nCore cookies', () => {
  it('saves, loads and clears', () => {
    const db = openDb(':memory:')
    expect(loadNcoreCookies(db)).toBeNull()
    saveNcoreCookies(db, 'PHPSESSID=a', 1)
    saveNcoreCookies(db, 'PHPSESSID=b', 2)
    expect(loadNcoreCookies(db)).toBe('PHPSESSID=b')
    clearNcoreCookies(db)
    expect(loadNcoreCookies(db)).toBeNull()
  })
})
