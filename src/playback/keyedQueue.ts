/**
 * One FIFO per key: `run(key, fn)` starts `fn` only once every earlier call for the same key has
 * settled (success or failure); different keys run independently. A rejection never breaks the
 * chain for the next caller. Idle keys are dropped.
 */
export class KeyedQueue {
  private readonly tails = new Map<string, Promise<void>>()

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const result = (this.tails.get(key) ?? Promise.resolve()).then(fn)
    const tail = result.then(
      () => undefined,
      () => undefined,
    )
    this.tails.set(key, tail)
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    })
    return result
  }
}
