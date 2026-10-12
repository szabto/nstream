import fs from 'node:fs'
import { loadConfig } from './config.ts'
import { openDb } from './db/index.ts'
import { buildApp } from './app.ts'

const config = loadConfig()
for (const dir of [config.dataDir, config.torrentDir, config.hlsDir]) fs.mkdirSync(dir, { recursive: true })
const db = openDb(config.dbPath)
void db

const app = buildApp({ config })
await app.listen({ port: config.port, host: config.host })
