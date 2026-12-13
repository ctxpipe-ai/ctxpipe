import { mkdtempSync, readdirSync } from "node:fs"
import { homedir, tmpdir, userInfo } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, it, vi } from "vitest"

import { observeCapture } from "../../src/memory/capture.js"
import { stubCueEnv } from "./cue-env.js"

beforeEach(stubCueEnv)
afterEach(() => vi.unstubAllEnvs())

it("observeCapture of a judge host writes its files under the temporary home of the test file", () => {
  // The account database names the real home, whatever HOME says. Without the
  // temporary home, the test stops here, before capture writes a file.
  expect(homedir()).not.toBe(userInfo().homedir)
  expect(homedir().startsWith(join(tmpdir(), "ctxpipe-cli-home-"))).toBe(true)

  observeCapture({
    host: "claude",
    eventType: "UserPromptSubmit",
    cwd: mkdtempSync(join(tmpdir(), "ctxpipe-private-home-")),
    payload: { prompt: "Never use the shared queue." },
  })
  expect(
    readdirSync(join(homedir(), ".cache", "ctxpipe", "capture")),
  ).toHaveLength(1)
})
