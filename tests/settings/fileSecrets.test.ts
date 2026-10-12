import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileSecretStore, parseSecretKey, selectSecretStore } from '../../src/settings/fileSecrets.ts'

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nstream-secrets-'))
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

const key = () => crypto.randomBytes(32)

describe('fileSecretStore', () => {
  it('round-trips secrets through a fresh store instance (persisted, encrypted)', async () => {
    const k = key()
    const file = path.join(dir, 'secrets.enc')
    const a = fileSecretStore(file, k)
    expect(await a.get('alice')).toBeNull()
    await a.set('alice', 'pässwörd-1')
    await a.set('bob', 'two')
    const b = fileSecretStore(file, k)
    expect(await b.get('alice')).toBe('pässwörd-1')
    expect(await b.get('bob')).toBe('two')
    const raw = fs.readFileSync(file, 'utf8')
    expect(raw).not.toContain('pässwörd')
    expect(raw).not.toContain('alice')
    await b.delete('alice')
    expect(await fileSecretStore(file, k).get('alice')).toBeNull()
    expect(await fileSecretStore(file, k).get('bob')).toBe('two')
  })

  it('fails loudly with the wrong key instead of returning nothing', async () => {
    const file = path.join(dir, 'secrets.enc')
    await fileSecretStore(file, key()).set('alice', 'x')
    const wrong = fileSecretStore(file, key())
    await expect(wrong.get('alice')).rejects.toThrow(/SECRET_KEY/)
    await expect(wrong.set('bob', 'y')).rejects.toThrow(/SECRET_KEY/)
  })

  it('detects tampering (GCM auth tag)', async () => {
    const k = key()
    const file = path.join(dir, 'secrets.enc')
    await fileSecretStore(file, k).set('alice', 'x')
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    const data = Buffer.from(doc.data, 'base64')
    data[0] ^= 1
    doc.data = data.toString('base64')
    fs.writeFileSync(file, JSON.stringify(doc))
    await expect(fileSecretStore(file, k).get('alice')).rejects.toThrow()
  })

  it('writes the file with 0600 permissions, also when it existed with looser ones', async () => {
    const file = path.join(dir, 'secrets.enc')
    const s = fileSecretStore(file, key())
    await s.set('alice', 'x')
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    fs.chmodSync(file, 0o644)
    await s.set('alice', 'y')
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    expect(fs.readdirSync(dir)).toEqual(['secrets.enc'])
  })

  it('rejects keys that are not 32 bytes', () => {
    expect(() => fileSecretStore(path.join(dir, 's'), Buffer.alloc(16))).toThrow(/32 bytes/)
  })
})

describe('parseSecretKey', () => {
  it('accepts 64 hex chars or base64 of 32 bytes', () => {
    const k = key()
    expect(parseSecretKey(k.toString('hex'))).toEqual(k)
    expect(parseSecretKey(` ${k.toString('base64')}\n`)).toEqual(k)
  })
  it('rejects short or garbage keys', () => {
    expect(() => parseSecretKey('abcd')).toThrow(/32-byte/)
    expect(() => parseSecretKey(crypto.randomBytes(16).toString('base64'))).toThrow(/32-byte/)
  })
})

describe('selectSecretStore', () => {
  const k = key().toString('hex')
  it('an unreadable Docker secret key file names the path and hints at chown 1000', () => {
    const denied = () => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    }
    expect(() => selectSecretStore({ platform: 'linux', env: {}, dataDir: dir, readFile: denied })).toThrow(/\/run\/secrets\/nstream_key.*chown 1000/s)
  })

  const noFile = () => {
    throw Object.assign(new Error('nope'), { code: 'ENOENT' })
  }

  it('macOS uses the Keychain unless SECRET_STORE=file', () => {
    expect(selectSecretStore({ platform: 'darwin', env: {}, dataDir: dir, readFile: noFile }).kind).toBe('keychain')
    expect(selectSecretStore({ platform: 'darwin', env: { SECRET_STORE: 'file', SECRET_KEY: k }, dataDir: dir, readFile: noFile }).kind).toBe('file')
  })

  it('elsewhere uses the file store with SECRET_KEY', async () => {
    const r = selectSecretStore({ platform: 'linux', env: { SECRET_KEY: k }, dataDir: dir, readFile: noFile })
    expect(r.kind).toBe('file')
    expect(r.path).toBe(path.join(dir, 'secrets.enc'))
    await r.store.set('a', 'b')
    expect(await fileSecretStore(path.join(dir, 'secrets.enc'), Buffer.from(k, 'hex')).get('a')).toBe('b')
  })

  it('falls back to the Docker secret file /run/secrets/nstream_key', () => {
    const read: string[] = []
    const r = selectSecretStore({
      platform: 'linux', env: {}, dataDir: dir,
      readFile: (p) => {
        read.push(p)
        return `${k}\n`
      },
    })
    expect(r.kind).toBe('file')
    expect(read).toEqual(['/run/secrets/nstream_key'])
  })

  it('refuses to start without a key, explaining how to make one', () => {
    expect(() => selectSecretStore({ platform: 'linux', env: {}, dataDir: dir, readFile: noFile })).toThrow(/SECRET_KEY.*\/run\/secrets\/nstream_key.*openssl rand/s)
  })

  it('a malformed SECRET_KEY is an error, not a silent fallback', () => {
    expect(() => selectSecretStore({ platform: 'linux', env: { SECRET_KEY: 'short' }, dataDir: dir, readFile: noFile })).toThrow(/32-byte/)
  })
})
