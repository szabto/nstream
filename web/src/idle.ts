/**
 * Runs work once the user has stopped pressing keys for `idleMs`: expensive teardown (a YouTube
 * trailer iframe takes ~100 ms to unload on the TV) waits until the menu is no longer moving.
 */
export function createIdleRunner(idleMs: number) {
  let timer: ReturnType<typeof setTimeout> | null = null
  let work: (() => void) | null = null
  const restart = () => {
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      const w = work
      work = null
      w?.()
    }, idleMs)
  }
  return {
    schedule(fn: () => void) { work = fn; restart() },
    /** A key press: postpone the pending work (no-op when nothing is pending). */
    activity() { if (work) restart() },
    cancel() { if (timer !== null) clearTimeout(timer); timer = null; work = null },
  }
}
