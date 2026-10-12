import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { macKeychain } from './keychain.ts'
import type { SecretStore } from './keychain.ts'

/**
 * Secret store for hosts without the macOS Keychain (the Docker image on the NAS): one
 * AES-256-GCM encrypted JSON map `{ account: secret }` in the data volume. The key never
 * touches the volume — it comes from `SECRET_KEY` or a Docker secret.
 */

interface EncryptedFile {
  v: 1
  iv: string
  tag: string
  data: string
}

export const DOCKER_SECRET_KEY_PATH = '/run/secrets/nstream_key'

const KEY_HELP =
  `Set SECRET_KEY (64 hex chars or base64 of 32 bytes) or mount a Docker secret at ${DOCKER_SECRET_KEY_PATH}. ` +
  'Generate one with: openssl rand -hex 32'

export function parseSecretKey(value: string): Buffer {
  const v = value.trim()
  if (/^[0-9a-f]{64}$/i.test(v)) return Buffer.from(v, 'hex')
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(v)) {
    const b = Buffer.from(v, 'base64')
    if (b.length === 32) return b
  }
  throw new Error(`The secret key must be a 32-byte key. ${KEY_HELP}`)
}

function encrypt(key: Buffer, map: Record<string, string>): EncryptedFile {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const data = Buffer.concat([cipher.update(JSON.stringify(map), 'utf8'), cipher.final()])
  return { v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') }
}

function decrypt(key: Buffer, file: string, doc: EncryptedFile): Record<string, string> {
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(doc.iv, 'base64'))
    decipher.setAuthTag(Buffer.from(doc.tag, 'base64'))
    const plain = Buffer.concat([decipher.update(Buffer.from(doc.data, 'base64')), decipher.final()])
    return JSON.parse(plain.toString('utf8')) as Record<string, string>
  } catch {
    throw new Error(`Cannot decrypt ${file}: wrong SECRET_KEY, or the file was modified`)
  }
}

export function fileSecretStore(file: string, key: Buffer): SecretStore {
  if (key.length !== 32) throw new Error('AES-256-GCM needs a key of exactly 32 bytes')
  // Serialise read-modify-write cycles so concurrent set/delete calls can't drop each other's writes.
  let queue: Promise<unknown> = Promise.resolve()
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn)
    queue = next.catch(() => {})
    return next
  }

  const load = async (): Promise<Record<string, string>> => {
    let raw: string
    try {
      raw = await fs.promises.readFile(file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw err
    }
    return decrypt(key, file, JSON.parse(raw) as EncryptedFile)
  }

  const save = async (map: Record<string, string>): Promise<void> => {
    await fs.promises.mkdir(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    await fs.promises.writeFile(tmp, JSON.stringify(encrypt(key, map)), { mode: 0o600 })
    await fs.promises.chmod(tmp, 0o600) // the umask can't loosen it, but be explicit
    await fs.promises.rename(tmp, file)
  }

  return {
    get: (account) => exclusive(async () => (await load())[account] ?? null),
    set: (account, secret) =>
      exclusive(async () => {
        const map = await load()
        map[account] = secret
        await save(map)
      }),
    delete: (account) =>
      exclusive(async () => {
        const map = await load()
        if (!(account in map)) return
        delete map[account]
        await save(map)
      }),
  }
}

export interface SelectedSecretStore {
  kind: 'keychain' | 'file'
  store: SecretStore
  path?: string
}

/**
 * macOS → Keychain (unless `SECRET_STORE=file`); anywhere else → the encrypted file
 * `<dataDir>/secrets.enc` with the key from `SECRET_KEY` or the Docker secret. Throws (the server
 * refuses to start) when the file store has no key.
 */
export function selectSecretStore(opts: {
  platform: string
  env: NodeJS.ProcessEnv
  dataDir: string
  readFile?: (p: string) => string
}): SelectedSecretStore {
  if (opts.platform === 'darwin' && opts.env.SECRET_STORE !== 'file') return { kind: 'keychain', store: macKeychain() }
  const readFile = opts.readFile ?? ((p: string) => fs.readFileSync(p, 'utf8'))
  let keyText = opts.env.SECRET_KEY?.trim() || null
  if (!keyText) {
    try {
      keyText = readFile(DOCKER_SECRET_KEY_PATH).trim() || null
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'EACCES' || code === 'EPERM') {
        throw new Error(
          `Cannot read the Docker secret ${DOCKER_SECRET_KEY_PATH} (${code}). The container runs as uid 1000: ` +
            'make the secret file on the host readable by it, e.g. `chown 1000 <file>` (or `chmod 444`).',
        )
      }
      if (code !== 'ENOENT') throw err
    }
  }
  if (!keyText) throw new Error(`No key for the encrypted secret store. ${KEY_HELP}`)
  const file = path.join(opts.dataDir, 'secrets.enc')
  return { kind: 'file', store: fileSecretStore(file, parseSecretKey(keyText)), path: file }
}
