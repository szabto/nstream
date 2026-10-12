import { it, expect, describe, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig, prepareDataDirs } from '../src/config.ts'

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) {
    fs.chmodSync(d, 0o700)
    fs.rmSync(d, { recursive: true, force: true })
  }
})

describe('prepareDataDirs', () => {
  it('creates the data, torrent and hls dirs and wipes stale hls/spill output', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-cfg-'))
    made.push(root)
    const config = loadConfig({ DATA_DIR: path.join(root, 'data') })
    fs.mkdirSync(path.join(config.hlsDir, 'old'), { recursive: true })
    fs.mkdirSync(path.join(config.spillDir, 'x'), { recursive: true })
    prepareDataDirs(config)
    for (const d of [config.dataDir, config.torrentDir, config.hlsDir]) expect(fs.existsSync(d)).toBe(true)
    expect(fs.existsSync(path.join(config.hlsDir, 'old'))).toBe(false)
    expect(fs.existsSync(config.spillDir)).toBe(false)
  })

  it.skipIf(process.getuid?.() === 0)('a data dir the server cannot write explains the fix (chown -R 1000:1000 data)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-cfg-ro-'))
    made.push(root)
    fs.chmodSync(root, 0o500)
    const config = loadConfig({ DATA_DIR: path.join(root, 'data') })
    expect(() => prepareDataDirs(config)).toThrow(new RegExp(`${path.join(root, 'data').replace(/[/\\.]/g, '\\$&')}.*chown -R 1000:1000 data`, 's'))
  })
})
