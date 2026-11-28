// MSW 3 answers a request through a mocked socket, so a request and its
// answer take turns of the real event loop, which fake timers do not run.
// A test with fake timers advances them with `advanceTimersAndNetwork`, so
// each request that a timer starts is answered before the next timer fires.
// It takes the test's `vi`: each app has its own copy of vitest.

import type { SetupServer } from "msw/node"

type Network = {
  vi: { advanceTimersByTimeAsync: (ms: number) => Promise<unknown> }
  server: Pick<SetupServer, "events">
}

// Real, also when a test fakes the global timers after this module loads. A
// turn waits for a real `setTimeout(0)`, so real timers of the network run.
const realSetTimeout = globalThis.setTimeout
const turn = () => new Promise<void>((resolve) => realSetTimeout(resolve, 0))

/** Waits until three turns of the event loop pass with no MSW request event. */
export async function settleNetwork({
  server,
}: Pick<Network, "server">): Promise<void> {
  let events = 0
  const count = () => {
    events += 1
  }
  server.events.on("request:start", count)
  server.events.on("request:end", count)
  try {
    for (let calm = 0; calm < 3;) {
      const before = events
      await turn()
      calm = events === before ? calm + 1 : 0
    }
  } finally {
    server.events.removeListener("request:start", count)
    server.events.removeListener("request:end", count)
  }
}

/**
 * Advances the fake timers by `ms` in steps of at most `step` ms, and lets
 * the network settle after each step. A step must be shorter than the time
 * between two timers of the code under test.
 */
export async function advanceTimersAndNetwork(
  network: Network,
  ms: number,
  step = 1_000,
): Promise<void> {
  await settleNetwork(network)
  for (let left = ms; left > 0; left -= step) {
    await network.vi.advanceTimersByTimeAsync(Math.min(step, left))
    await settleNetwork(network)
  }
}
