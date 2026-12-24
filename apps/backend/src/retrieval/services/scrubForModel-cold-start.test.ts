import { randomBytes } from "node:crypto"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, expect, it, vi } from "vitest"

import { scrubForModel } from "./scrubForModel.js"

// The server does not wait for the rule compile of the scrubber before it
// listens (CTX-1774). This file has its own scrubber process, and an empty
// rule cache: the first call starts the scrubber, which must compile its
// rules before it can answer. On a Mac, the runner of the checks runs the
// scrubber in a container, which shares only the folder CTXPIPE_CONVERT_TMP
// with this process (scripts/checks/prerequisites/converter.mjs).
const cold = mkdtempSync(
  join(process.env.CTXPIPE_CONVERT_TMP || tmpdir(), "ctxpipe-scrub-cold-"),
)

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(cold, { recursive: true, force: true })
})

it("a model call made while the scrubber compiles its rules waits for it, and gets the scrubbed text", async () => {
  // `scrubForModel` keeps its rule cache in the temporary directory.
  vi.stubEnv("TMPDIR", cold)
  expect(readdirSync(cold)).toEqual([])
  // A made-up token, from random bytes.
  const token = `ghp_${randomBytes(18).toString("hex")}`

  const scrubbed = await scrubForModel({
    messages: [{ role: "user", content: `The key is ${token}.` }],
  })

  expect(scrubbed).toEqual({
    messages: [
      {
        role: "user",
        content: "The key is [REDACTED:betterleaks.github-pat].",
      },
    ],
  })
  // The scrubber compiled its rules for this call: it was not ready when
  // the call was made. This reads the cache folder of `scrubForModel.ts`
  // (`ctxpipe-scrub-rules`): only the cache shows that the compile ran.
  expect(readdirSync(join(cold, "ctxpipe-scrub-rules")).length).toBeGreaterThan(
    0,
  )
})
