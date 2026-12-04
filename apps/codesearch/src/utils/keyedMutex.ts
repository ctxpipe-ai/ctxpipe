/**
 * An async mutex for each key: `run(key, fn)` starts `fn` after each earlier
 * `fn` of the same key has settled. Different keys do not wait. `held()`
 * gives each key with a `fn` that runs or waits.
 */
export function keyedMutex<K>(): {
  run: <T>(key: K, fn: () => Promise<T>) => Promise<T>
  held: () => K[]
  clear: () => void
} {
  const queues = new Map<K, Promise<void>>()
  return {
    run: async (key, fn) => {
      const previous = queues.get(key) ?? Promise.resolve()
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const next = previous.catch(() => {}).then(() => gate)
      queues.set(key, next)
      await previous.catch(() => {})
      try {
        return await fn()
      } finally {
        release()
        if (queues.get(key) === next) queues.delete(key)
      }
    },
    held: () => [...queues.keys()],
    clear: () => queues.clear(),
  }
}
