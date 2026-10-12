import type { Db } from '../db/index.ts'
import type { Lang, Resolution } from '../ncore/types.ts'

export interface Settings {
  tmdbKey: string | null
  lang: Lang
  maxResolution: Resolution
  cacheLimitGb: number
  showAllReleases: boolean
  ncoreUser: string | null
}

export const DEFAULT_SETTINGS: Settings = {
  tmdbKey: null,
  lang: 'hu',
  maxResolution: '1080p',
  cacheLimitGb: 100,
  showAllReleases: false,
  ncoreUser: null,
}

const KEYS = Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[]

export class SettingsStore {
  private readonly db: Db

  constructor(db: Db) {
    this.db = db
  }

  get(): Settings {
    const rows = this.db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[]
    const out: Settings = { ...DEFAULT_SETTINGS }
    for (const { key, value } of rows) {
      if ((KEYS as string[]).includes(key)) (out as unknown as Record<string, unknown>)[key] = JSON.parse(value)
    }
    return out
  }

  update(patch: Partial<Settings>): Settings {
    const stmt = this.db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    )
    for (const [key, value] of Object.entries(patch)) {
      if ((KEYS as string[]).includes(key) && value !== undefined) stmt.run(key, JSON.stringify(value))
    }
    return this.get()
  }
}

export function loadNcoreCookies(db: Db): string | null {
  const row = db.prepare('SELECT cookies FROM ncore_session WHERE id = 1').get() as { cookies: string } | undefined
  return row?.cookies ?? null
}

export function saveNcoreCookies(db: Db, cookies: string, now: number = Date.now()): void {
  db.prepare(
    'INSERT INTO ncore_session (id, cookies, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET cookies = excluded.cookies, updated_at = excluded.updated_at',
  ).run(cookies, now)
}

export function clearNcoreCookies(db: Db): void {
  db.prepare('DELETE FROM ncore_session').run()
}
