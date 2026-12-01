import { describe, expect, it } from "vitest"

import { createJobUidPool, JobUidPoolFullError } from "./jobUidPool.js"

function lockLog() {
  const events: string[] = []
  return {
    events,
    hooks: {
      lock: async () => {
        events.push("lock")
      },
      unlock: async () => {
        events.push("unlock")
      },
    },
  }
}

const parts = {
  scip: { first: 100_000, size: 1 },
  zoekt: { first: 100_010, size: 2 },
  astgrep: { first: 100_100, size: 4, perOrg: 2 },
}

describe("the job uid pool", () => {
  it("gives each running job its own uid, from the part of its kind", async () => {
    const pool = createJobUidPool(lockLog().hooks, parts)
    const scip = await pool.take("scip", "org_a")
    const zoekt = [
      await pool.take("zoekt", "org_a"),
      await pool.take("zoekt", "org_b"),
    ]
    const astgrep = await pool.take("astgrep", "org_a")

    expect(scip).toBe(100_000)
    expect(zoekt).toEqual([100_010, 100_011])
    expect(astgrep).toBe(100_100)
  })

  it("refuses a structural search when its part is full, and one organization gets at most half of it", async () => {
    const pool = createJobUidPool(lockLog().hooks, parts)
    await pool.take("astgrep", "org_a")
    await pool.take("astgrep", "org_a")

    await expect(pool.take("astgrep", "org_a")).rejects.toBeInstanceOf(
      JobUidPoolFullError,
    )
    // Another organization still gets a uid.
    await pool.take("astgrep", "org_b")
    await pool.take("astgrep", "org_c")
    await expect(pool.take("astgrep", "org_d")).rejects.toBeInstanceOf(
      JobUidPoolFullError,
    )
  })

  it("lets a SCIP job and a zoekt-index run start while structural searches fill their part", async () => {
    const pool = createJobUidPool(lockLog().hooks, parts)
    for (const org of ["org_a", "org_a", "org_b", "org_b"])
      await pool.take("astgrep", org)

    expect(await pool.take("scip", "org_c")).toBe(100_000)
    expect(await pool.take("zoekt", "org_c")).toBe(100_010)
  })

  it("makes a SCIP job or a zoekt-index run wait for a free uid of its part", async () => {
    const pool = createJobUidPool(lockLog().hooks, parts)
    const first = await pool.take("scip", "org_a")
    let second: number | undefined
    const waiting = pool.take("scip", "org_b").then((uid) => (second = uid))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(second).toBeUndefined()

    await pool.give(first)
    await waiting
    expect(second).toBe(first)
  })

  it("holds the volume lock while a uid is in use, and frees it when the last uid goes back", async () => {
    const { events, hooks } = lockLog()
    const pool = createJobUidPool(hooks, parts)
    const a = await pool.take("zoekt", "org_a")
    const b = await pool.take("astgrep", "org_b")
    expect(events).toEqual(["lock"])

    await pool.give(a)
    expect(events).toEqual(["lock"])
    await pool.give(b)
    expect(events).toEqual(["lock", "unlock"])

    await pool.give(await pool.take("scip", "org_a"))
    expect(events).toEqual(["lock", "unlock", "lock", "unlock"])
  })

  it("takes no uid when the volume lock fails", async () => {
    let fail = true
    const pool = createJobUidPool(
      {
        lock: async () => {
          if (fail) throw new Error("no lock")
        },
        unlock: async () => {},
      },
      parts,
    )
    await expect(pool.take("scip", "org_a")).rejects.toThrow("no lock")

    fail = false
    expect(await pool.take("scip", "org_a")).toBe(100_000)
  })

  it("refuses to give back a uid that is not in use", async () => {
    const pool = createJobUidPool(lockLog().hooks, parts)
    await expect(pool.give(100_000)).rejects.toThrow("not in use")
  })
})
