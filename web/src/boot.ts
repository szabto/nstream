import { ApiError } from './api.ts'

export type StatusResult = { ok: true; configured: boolean } | { ok: false; networkError: boolean }

export type BootRoute = 'app' | 'setup' | 'server-setup'

/** An `api.status()` rejection: an ApiError means the server answered; anything else (fetch's
 *  TypeError) means it couldn't be reached at all. */
export function statusFailure(err: unknown): StatusResult {
  return { ok: false, networkError: !(err instanceof ApiError) }
}

/**
 * Where to go after the boot-time status check. On the TV the server address is user-entered and
 * can go stale (server moved / is down), so an unreachable server must lead back to the address
 * screen — Setup would only fail again and offers no way to change the address.
 */
export function bootRoute({ isTizen, statusResult }: { isTizen: boolean; statusResult: StatusResult }): BootRoute {
  if (statusResult.ok) return statusResult.configured ? 'app' : 'setup'
  if (isTizen && statusResult.networkError) return 'server-setup'
  return 'setup'
}
