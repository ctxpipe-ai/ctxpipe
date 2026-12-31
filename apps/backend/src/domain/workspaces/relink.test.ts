import { sql } from "drizzle-orm"
import { describe, expect, it } from "vitest"

import { workspaces } from "../../db/schema/workspaces.js"
import { nextRelinkFields } from "./relink.js"

describe("nextRelinkFields", () => {
  it("bumps generation and resets write/hydrate, not the slug", () => {
    const next = nextRelinkFields()
    expect(next).toEqual({
      desiredGeneration: sql`${workspaces.desiredGeneration} + 1`,
      desiredSha: null,
      desiredDefaultBranch: null,
      hydrateStatus: "pending",
      hydrateError: null,
      writeStatus: "unknown",
      readOnlyReason: null,
    })
    expect(next).not.toHaveProperty("slug")
    expect(next).not.toHaveProperty("activeProjectionUrl")
    expect(next).not.toHaveProperty("activeProjectionSha")
  })

  it("stores the classified write probe on relink", () => {
    expect(
      nextRelinkFields({
        writeStatus: "read_only",
        readOnlyReason: "not GitHub",
      }),
    ).toMatchObject({
      writeStatus: "read_only",
      readOnlyReason: "not GitHub",
    })
  })
})
