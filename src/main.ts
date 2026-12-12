import { loadConfig, prepareDataDirs } from './config.ts'
import { errText } from './log.ts'
import { openDb } from './db/index.ts'
import { buildApp } from './app.ts'
import { SettingsStore, loadNcoreCookies, saveNcoreCookies, uploadLimitBytesPerSec } from './settings/settings.ts'
import { selectSecretStore } from './settings/fileSecrets.ts'
import { probeEncoder, setActiveEncoder } from './transcode/encoders.ts'
import { NcoreClient } from './ncore/client.ts'
import { TmdbClient } from './tmdb/client.ts'
import { ProgressStore } from './library/progress.ts'
import { SearchHistory } from './library/searchHistory.ts'
import { ReleaseService } from './library/releases.ts'
import { AvailabilityScanner } from './library/availabilityScanner.ts'
import { OpenSubtitlesClient } from './subtitles/opensubtitles.ts'
import { SubtitleService } from './subtitles/service.ts'
import { osAccount } from './api/subtitles.ts'
import path from 'node:path'
import { EpisodeProgressStore } from './series/progress.ts'
import { combinedReleases } from './series/releaseLookup.ts'
import { SeriesReleaseService } from './series/releases.ts'
import { TorrentEngine } from './torrent/engine.ts'
import { CacheIndex } from './playback/cacheIndex.ts'
import { PlaybackManager } from './playback/manager.ts'
import { DownloadStore } from './playback/downloads.ts'
import { ImdbRatings } from './library/imdbRatings.ts'
import { ImdbScores } from './library/imdbScores.ts'

const fatal = (err: unknown): never => {
  console.error(`nStream cannot start: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}
const config = loadConfig()
try {
  prepareDataDirs(config)
} catch (err) {
  fatal(err)
}
const db = openDb(config.dbPath)

const settings = new SettingsStore(db)
// Keychain on macOS; AES-GCM file in the data dir elsewhere (Docker) — refuses to start without a key.
const secretStore = (() => {
  try {
    return selectSecretStore({ platform: process.platform, env: process.env, dataDir: config.dataDir })
  } catch (err) {
    return fatal(err)
  }
})()
const secrets = secretStore.store
const encoderProbe = await probeEncoder({ env: process.env, platform: process.platform }).catch(fatal)
setActiveEncoder(encoderProbe.profile)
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
const imdbRatings = new ImdbRatings({ db })
const imdb = new ImdbScores({ db, ratings: imdbRatings, details: (id) => tmdb.details(id) })
const imdbTv = new ImdbScores({ db, ratings: imdbRatings, details: (id) => tmdb.showDetails(id), table: 'tmdb_tv_imdb' })
const history = new SearchHistory(db)
const releases = new ReleaseService(db, ncore)
const series = new SeriesReleaseService({ db, ncore })
const episodes = new EpisodeProgressStore(db)
const availability = new AvailabilityScanner({ db, tmdb, releases, series, log: { warn: (o, m) => app.log.warn(o, m) } })
const getPrefs = () => {
  const s = settings.get()
  return { lang: s.lang, maxResolution: s.maxResolution, showAll: s.showAllReleases }
}

const openSubtitles = new OpenSubtitlesClient({
  getApiKey: () => settings.get().opensubtitlesKey,
  getCredentials: async () => {
    const user = settings.get().opensubtitlesUser
    const pass = user ? await secrets.get(osAccount(user)) : null
    return user && pass ? { user, pass } : null
  },
})
const subtitleService = new SubtitleService({
  dir: path.join(config.dataDir, 'subtitles'),
  provider: openSubtitles,
  tmdb,
  // Hungarian first; English as a fallback list entry when the UI language is English.
  languages: () => (settings.get().lang === 'en' ? ['en', 'hu'] : ['hu']),
})

const engine = new TorrentEngine({ dir: config.torrentDir, spillDir: config.spillDir })
engine.setUploadLimit(uploadLimitBytesPerSec(settings.get()))
const cache = new CacheIndex(db, Date.now, config.torrentDir)
const manager = new PlaybackManager({
  releases: combinedReleases(releases, series),
  series,
  episodes,
  ncore,
  engine,
  progress,
  cache,
  downloadStore: new DownloadStore(db),
  hlsDir: config.hlsDir,
  internalBaseUrl: `http://127.0.0.1:${config.port}`,
  getSettings: () => settings.get(),
  downloadedSubtitles: subtitleService,
  onError: (msg, err) => app.log.error({ err: errText(err) }, msg),
})
const app = buildApp({
  config,
  setup: { settings, secrets, ncore, tmdb, db, onSettingsChanged: (s) => {
    engine.setUploadLimit(uploadLimitBytesPerSec(s))
    manager.downloads.pump() // maxActiveDownloads may have grown
  } },
  browse: { tmdb, progress, history, db, imdb, imdbTv, episodes, availability, getLang: () => settings.get().lang },
  movies: { tmdb, releases, progress, db, imdb, getPrefs },
  shows: { tmdb, imdb: imdbTv, series, episodes, getPrefs },
  playback: { manager },
  torrents: { manager, cache, getSettings: () => settings.get(), tmdb },
  downloads: { downloads: manager.downloads, tmdb },
  subtitles: { manager, subtitles: subtitleService, provider: openSubtitles, settings, secrets },
})

setInterval(() => {
  manager.sweepIdle().catch((err: unknown) => app.log.error({ err: errText(err) }, 'idle sweep failed'))
}, 30_000).unref()
// Background downloads: persist progress, complete finished ones (→ seeding), start queued ones.
setInterval(() => {
  manager.downloads.tick().catch((err: unknown) => app.log.error({ err: errText(err) }, 'download tick failed'))
}, 5_000).unref()

app.log.info({ encoder: encoderProbe.profile, secretStore: secretStore.kind }, 'transcode encoder / secret store')
if (encoderProbe.warning) app.log.warn(encoderProbe.warning)
await app.listen({ port: config.port, host: config.host })
// IMDb ratings: official daily dataset, re-checked every 6 h (downloads only when a day old).
const refreshImdb = () => imdbRatings.refreshIfStale().catch((err: unknown) => app.log.warn({ err: errText(err) }, 'IMDb ratings refresh failed'))
void refreshImdb()
setInterval(() => void refreshImdb(), 6 * 3600_000).unref()
// Full-mode torrents keep seeding across restarts (needs nCore for the .torrent; runs in the background).
// Then the background downloads (a complete one is already seeding by then).
void manager.restoreSeeding().then(() => manager.restoreDownloads())

const shutdown = async () => {
  await manager.shutdown()
  await engine.destroy()
  await app.close()
  process.exit(0)
}
process.once('SIGINT', () => void shutdown())
process.once('SIGTERM', () => void shutdown())
