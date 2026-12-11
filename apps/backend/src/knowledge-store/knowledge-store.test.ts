import { TupleParam } from "@clickhouse/client"
import { describe, expect, it } from "vitest"

import { readInBatches } from "./knowledge-store.js"

/** 2,000 tuples of about 200 characters: about 400 KiB, so 7 batches. */
const tuples = Array.from(
  { length: 2_000 },
  (_, i) =>
    new TupleParam([
      "ws_main",
      `${String(i).padStart(4, "0")}-${"x".repeat(190)}`,
    ]),
)

/**
 * A read that counts its queries in flight: each query waits some
 * microtasks, so the queries of the batches overlap when they can.
 */
function countingRead(queriesPerBatch: number) {
  let inFlight = 0
  const counts = { most: 0, batches: 0, tuples: 0 }
  const query = async () => {
    inFlight += 1
    counts.most = Math.max(counts.most, inFlight)
    for (let tick = 0; tick < 10; tick += 1) await Promise.resolve()
    inFlight -= 1
  }
  const read = async (batch: TupleParam[]) => {
    counts.batches += 1
    counts.tuples += batch.length
    await Promise.all(Array.from({ length: queriesPerBatch }, query))
    return batch[0]?.values[1]
  }
  return { counts, read }
}

describe("readInBatches (CTX-2071)", () => {
  it.each([
    { batchesAtOnce: 4, queriesPerBatch: 1 },
    { batchesAtOnce: 2, queriesPerBatch: 2 },
  ])(
    "runs at most 4 queries at once: $batchesAtOnce batches of $queriesPerBatch queries",
    async ({ batchesAtOnce, queriesPerBatch }) => {
      const { counts, read } = countingRead(queriesPerBatch)
      const firsts = await readInBatches(tuples, batchesAtOnce, read)
      expect(counts.batches).toBeGreaterThan(4)
      expect(counts.tuples).toBe(tuples.length)
      expect(counts.most).toBe(4)
      // The results keep the order of the batches.
      expect(firsts[0]).toBe(tuples[0]?.values[1])
      expect([...firsts].sort()).toEqual(firsts)
    },
  )
})
