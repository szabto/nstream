import fs from 'node:fs'
import path from 'node:path'

export interface Config {
  port: number
  host: string
  dataDir: string
  dbPath: string
  torrentDir: string
  hlsDir: string
  /** Rolling-mode chunks spilled beyond the memory limit; wiped on start. */
  spillDir: string
  webDist: string
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dataDir = path.resolve(env.DATA_DIR ?? 'data')
  return {
    port: Number(env.PORT ?? 8080),
    host: env.HOST ?? '0.0.0.0',
    dataDir,
    dbPath: path.join(dataDir, 'app.db'),
    torrentDir: path.join(dataDir, 'torrents'),
    hlsDir: path.join(dataDir, 'hls'),
    spillDir: path.join(dataDir, 'spill'),
    webDist: path.resolve('web/dist'),
  }
}

/**
 * Startup dir setup: stale HLS output and rolling-window spill files from a previous run are never
 * valid, so they're wiped; the data, torrent and HLS dirs are created. A permission error (the
 * Docker image runs as uid 1000; a bind-mounted `data` dir owned by root) becomes an actionable
 * message instead of a stack trace.
 */
export function prepareDataDirs(config: Config): void {
  try {
    fs.rmSync(config.hlsDir, { recursive: true, force: true })
    fs.rmSync(config.spillDir, { recursive: true, force: true })
    for (const dir of [config.dataDir, config.torrentDir, config.hlsDir]) fs.mkdirSync(dir, { recursive: true })
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'EACCES' || code === 'EPERM') {
      throw new Error(
        `No permission to write the data directory ${config.dataDir} (${(err as Error).message}). ` +
          'The Docker image runs as uid 1000: on the host run `chown -R 1000:1000 data` (the directory mounted at /data).',
      )
    }
    throw err
  }
}
