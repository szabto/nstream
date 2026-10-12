import { it, expect } from 'vitest'
import { redact } from '../src/log.ts'

it('redacts passkeys', () => {
  expect(redact('https://ncore.pro/torrents.php?action=download&id=1&key=abcDEF0123456789abcdef0123456789')).toBe('https://ncore.pro/torrents.php?action=download&id=1&key=***')
})

it('errText stringifies and redacts errors for logging', async () => {
  const { errText } = await import('../src/log.ts')
  expect(errText(new Error('GET https://ncore.pro/x?key=abc123 failed'))).toBe('Error: GET https://ncore.pro/x?key=*** failed')
  expect(errText('key=zzz')).toBe('key=***')
})
