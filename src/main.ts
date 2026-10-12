import fs from 'node:fs'
import { loadConfig } from './config.ts'
import { openDb } from './db/index.ts'
import { buildApp } from './app.ts'
import { SettingsStore, loadNcoreCookies, saveNcoreCookies } from './settings/settings.ts'
import { macKeychain } from './settings/keychain.ts'
import { NcoreClient } from './ncore/client.ts'
import { TmdbClient } from './tmdb/client.ts'

const config = loadConfig()
for (const dir of [config.dataDir, config.torrentDir, config.hlsDir]) fs.mkdirSync(dir, { recursive: true })
const db = openDb(config.dbPath)

const settings = new SettingsStore(db)
const secrets = macKeychain()
const ncore = new NcoreClient({
  loadCookies: () => loadNcoreCookies(db),
  saveCookies: (c) => saveNcoreCookies(db, c),
  getCredentials: async () => {
    const user = settings.get().ncoreUser
    const pass = user ? await secrets.get(user) : null
    return user && pass ? { user, pass } : null
  },
})
const tmdb = new TmdbClient({ db, getKey: () => settings.get().tmdbKey, getLang: () => settings.get().lang })

const app = buildApp({ config, setup: { settings, secrets, ncore, tmdb, db } })
await app.listen({ port: config.port, host: config.host })
