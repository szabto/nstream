import { it, expect } from 'vitest'
import { redact } from '../src/log.ts'

it('redacts passkeys', () => {
  expect(redact('https://ncore.pro/torrents.php?action=download&id=1&key=abcDEF0123456789abcdef0123456789')).toBe('https://ncore.pro/torrents.php?action=download&id=1&key=***')
})
