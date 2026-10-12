import { execFile } from 'node:child_process'

export interface SecretStore {
  get(account: string): Promise<string | null>
  set(account: string, secret: string): Promise<void>
  delete(account: string): Promise<void>
}

export type Runner = (cmd: string, args: string[]) => Promise<{ stdout: string; code: number }>

const defaultRunner: Runner = (cmd, args) =>
  new Promise((resolve) => {
    execFile(cmd, args, (err, stdout) => {
      const code = err ? Number((err as { code?: number }).code ?? 1) : 0
      resolve({ stdout: String(stdout), code })
    })
  })

export function macKeychain(service = 'ncore-streamer', run: Runner = defaultRunner): SecretStore {
  return {
    async get(account) {
      const r = await run('security', ['find-generic-password', '-s', service, '-a', account, '-w'])
      if (r.code !== 0) return null
      return r.stdout.replace(/\n$/, '')
    },
    async set(account, secret) {
      const r = await run('security', ['add-generic-password', '-U', '-s', service, '-a', account, '-w', secret])
      if (r.code !== 0) throw new Error(`Keychain write failed (exit ${r.code})`)
    },
    async delete(account) {
      await run('security', ['delete-generic-password', '-s', service, '-a', account])
    },
  }
}

export function memorySecretStore(): SecretStore {
  const m = new Map<string, string>()
  return {
    async get(account) {
      return m.get(account) ?? null
    },
    async set(account, secret) {
      m.set(account, secret)
    },
    async delete(account) {
      m.delete(account)
    },
  }
}
