import { describe, it, expect } from 'vitest'
import { macKeychain, memorySecretStore } from '../../src/settings/keychain.ts'
import type { Runner } from '../../src/settings/keychain.ts'

describe('macKeychain', () => {
  it('reads, writes and deletes via the security CLI', async () => {
    const calls: string[][] = []
    const run: Runner = async (cmd, args) => {
      calls.push([cmd, ...args])
      if (args[0] === 'find-generic-password') return { stdout: 'pw\n', code: 0 }
      return { stdout: '', code: 0 }
    }
    const kc = macKeychain('svc', run)
    await kc.set('alice', 's3cret')
    expect(await kc.get('alice')).toBe('pw')
    await kc.delete('alice')
    expect(calls).toEqual([
      ['security', 'add-generic-password', '-U', '-s', 'svc', '-a', 'alice', '-w', 's3cret'],
      ['security', 'find-generic-password', '-s', 'svc', '-a', 'alice', '-w'],
      ['security', 'delete-generic-password', '-s', 'svc', '-a', 'alice'],
    ])
  })

  it('returns null when the item is missing (exit 44)', async () => {
    const kc = macKeychain('svc', async () => ({ stdout: '', code: 44 }))
    expect(await kc.get('bob')).toBeNull()
  })

  it('throws when writing fails', async () => {
    const kc = macKeychain('svc', async () => ({ stdout: '', code: 1 }))
    await expect(kc.set('a', 'b')).rejects.toThrow(/Keychain/)
  })
})

describe('memorySecretStore', () => {
  it('stores secrets in memory', async () => {
    const s = memorySecretStore()
    await s.set('a', '1')
    expect(await s.get('a')).toBe('1')
    await s.delete('a')
    expect(await s.get('a')).toBeNull()
  })
})
