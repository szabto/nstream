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
