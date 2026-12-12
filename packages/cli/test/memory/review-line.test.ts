import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { appendCandidate, type CaptureHost } from "../../src/memory/capture.js"
import { stubCueEnv } from "./cue-env.js"

const BIN = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../bin/ctxpipe.js",
)

function setup() {
  stubCueEnv()
  const repo = mkdtempSync(join(tmpdir(), "ctxpipe-review-line-"))
  execFileSync("git", ["init", "-q", repo])
  return repo
}

/** The session-start hook of a host, with its payload: its stdout. */
function start(
  repo: string,
  host: string,
  event: string,
  payload: Record<string, unknown>,
): string {
  return spawnSync(
    process.execPath,
    [
      BIN,
      ...["memory", "capture", "observe", "--host", host, "--event", event],
    ],
    { cwd: repo, encoding: "utf8", input: JSON.stringify(payload) },
  ).stdout
}

/** One open repo candidate that came through `host`. */
function candidate(repo: string, host: CaptureHost, excerpt: string) {
  appendCandidate(repo, {
    sessionId: `${host}-1`,
    kind: "repo",
    destination: ".ai/memory/lessons-learned.md",
    excerpt,
    host,
  })
}

describe("memory/review line", () => {
  beforeEach(() => {
    vi.unstubAllEnvs()
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("adds the review line to a Cursor session that starts, as Cursor context", () => {
    const repo = setup()
    const payload = {
      session_id: "c-6",
      cursor_version: "3.27.12",
      workspace_roots: [repo],
    }
    expect(JSON.parse(start(repo, "cursor", "sessionStart", payload))).toEqual(
      {},
    )
    candidate(repo, "opencode", "Keep each pull request under 400 lines.")
    candidate(repo, "cursor", "Tag each release.")
    // A session with no route gets the count of each open candidate, and no
    // command: the agent reviews them only when the person asks.
    expect(JSON.parse(start(repo, "cursor", "sessionStart", payload))).toEqual(
      {
        additional_context:
          "2 memory candidates wait. Review them only when the person asks for it.",
      },
    )
  })
})
