import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, describe, expect, it, vi } from "vitest"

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
    expect(start(repo, "cursor", "sessionStart", payload)).toBe("")
    candidate(repo, "opencode", "Keep each pull request under 400 lines.")
    candidate(repo, "cursor", "Tag each release.")
    // A session with no route gets the count of each open candidate, and no
    // command: the agent reviews them only when the person asks.
    expect(JSON.parse(start(repo, "cursor", "sessionStart", payload))).toEqual({
      additional_context:
        "2 memory candidates wait. Review them only when the person asks for it.",
    })
    // memory doctor names why Cursor uses the cues.
    const init = spawnSync(
      process.execPath,
      [BIN, "memory", "init", "--scope", "repo", "--agents", "cursor", "--yes"],
      {
        cwd: repo,
        encoding: "utf8",
        env: { ...process.env, HOME: mkdtempSync(join(tmpdir(), "home-")) },
      },
    )
    expect(init.status, init.stderr).toBe(0)
    const doctor = JSON.parse(
      spawnSync(process.execPath, [BIN, "memory", "doctor", "--json"], {
        cwd: repo,
        encoding: "utf8",
      }).stdout,
    ) as { checks: Array<{ name: string; detail: string }> }
    expect(
      doctor.checks.find((c) => c.name === "judge-route")?.detail,
    ).toContain(
      "Cursor uses the cues: its headless CLI sends its request in Cursor's own protocol",
    )
  })

  it("adds the review line to a GitHub Copilot session that starts, as Copilot context", () => {
    const repo = setup()
    // The snake_case payload of the PascalCase event name.
    const payload = {
      hook_event_name: "SessionStart",
      session_id: "v-1",
      timestamp: "2026-12-12T01:00:00.000Z",
      cwd: repo,
      source: "new",
    }
    expect(start(repo, "vscode", "SessionStart", payload)).toBe("")
    candidate(repo, "vscode", "Pin each GitHub Action to a commit.")
    expect(JSON.parse(start(repo, "vscode", "SessionStart", payload))).toEqual({
      additionalContext:
        "1 memory candidate waits. Review them only when the person asks for it.",
    })
    // memory doctor names why GitHub Copilot uses the cues.
    const init = spawnSync(
      process.execPath,
      [BIN, "memory", "init", "--scope", "repo", "--agents", "vscode", "--yes"],
      {
        cwd: repo,
        encoding: "utf8",
        env: { ...process.env, HOME: mkdtempSync(join(tmpdir(), "home-")) },
      },
    )
    expect(init.status, init.stderr).toBe(0)
    const doctor = JSON.parse(
      spawnSync(process.execPath, [BIN, "memory", "doctor", "--json"], {
        cwd: repo,
        encoding: "utf8",
      }).stdout,
    ) as { checks: Array<{ name: string; detail: string }> }
    expect(
      doctor.checks.find((c) => c.name === "judge-route")?.detail,
    ).toContain("GitHub Copilot uses the cues: its hooks give no reply text")
  })
})
