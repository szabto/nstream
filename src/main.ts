import fs from 'node:fs'
import { loadConfig } from './config.ts'
import { openDb } from './db/index.ts'
import { buildApp } from './app.ts'
import { SettingsStore, loadNcoreCookies, saveNcoreCookies, uploadLimitBytesPerSec } from './settings/settings.ts'
import { macKeychain } from './settings/keychain.ts'
import { NcoreClient } from './ncore/client.ts'
import { TmdbClient } from './tmdb/client.ts'
import { ProgressStore } from './library/progress.ts'
import { SearchHistory } from './library/searchHistory.ts'
import { ReleaseService } from './library/releases.ts'
import { TorrentEngine } from './torrent/engine.ts'
import { CacheIndex } from './playback/cacheIndex.ts'
import { PlaybackManager } from './playback/manager.ts'

const config = loadConfig()
// stale HLS output and rolling-window spill files from a previous run are never valid
fs.rmSync(config.hlsDir, { recursive: true, force: true })
fs.rmSync(config.spillDir, { recursive: true, force: true })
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
const progress = new ProgressStore(db)
const history = new SearchHistory(db)
const releases = new ReleaseService(db, ncore)
const getPrefs = () => {
  const s = settings.get()
  return { lang: s.lang, maxResolution: s.maxResolution, showAll: s.showAllReleases }
}

const engine = new TorrentEngine({ dir: config.torrentDir, spillDir: config.spillDir })
engine.setUploadLimit(uploadLimitBytesPerSec(settings.get()))
const cache = new CacheIndex(db)
const manager = new PlaybackManager({
  releases,
  ncore,
  engine,
  progress,
  cache,
  hlsDir: config.hlsDir,
  internalBaseUrl: `http://127.0.0.1:${config.port}`,
  getSettings: () => settings.get(),
  onError: (msg, err) => app.log.error({ err: String(err) }, msg),
})
const app = buildApp({
  config,
  setup: { settings, secrets, ncore, tmdb, db, onSettingsChanged: (s) => engine.setUploadLimit(uploadLimitBytesPerSec(s)) },
  browse: { tmdb, progress, history, db, getLang: () => settings.get().lang },
  movies: { tmdb, releases, progress, db, getPrefs },
  playback: { manager },
  torrents: { manager, cache, getSettings: () => settings.get(), tmdb },
})

setInterval(() => {
  manager.sweepIdle().catch((err: unknown) => app.log.error({ err: String(err) }, 'idle sweep failed'))
}, 30_000).unref()

await app.listen({ port: config.port, host: config.host })
// Full-mode torrents keep seeding across restarts (needs nCore for the .torrent; runs in the background).
void manager.restoreSeeding()

const shutdown = async () => {
  await manager.shutdown()
  await engine.destroy()
  await app.close()
  process.exit(0)
}
process.once('SIGINT', () => void shutdown())
process.once('SIGTERM', () => void shutdown())
