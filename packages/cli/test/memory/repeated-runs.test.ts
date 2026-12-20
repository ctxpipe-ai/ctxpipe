import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { observeCapture } from "../../src/memory/capture.js"
import { stubCueEnv } from "./cue-env.js"

const BIN = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../bin/ctxpipe.js",
)

function setup() {
  const repo = mkdtempSync(join(tmpdir(), "ctxpipe-repeated-runs-"))
  execFileSync("git", ["init", "-q", repo])
  return repo
}

/** The prompt of a scheduled run: only its id, count and time change. */
const run = (n: number) =>
  `Check the inbox of run exec-${n}9f3ac2e and poll ${n * 7} items since 2026-12-${10 + n}T03:00Z. Never use the shared queue for exec-${n}9f3ac2e.`

/** Observe one prompt of a session through a host with no runner: true when capture wrote a candidate. */
function observe(repo: string, sessionId: string, prompt: string): boolean {
  return observeCapture({
    host: "cursor",
    eventType: "beforeSubmitPrompt",
    cwd: repo,
    payload: { prompt, conversation_id: sessionId },
  }).wrote
}

/** The private inbox folder of the repository. */
function inbox(): string {
  const root = join(homedir(), ".cache", "ctxpipe", "capture")
  const [dir] = readdirSync(root)
  return join(root, dir ?? "")
}

describe("memory/capture repeated runs", () => {
  beforeEach(stubCueEnv)
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  it("skips the third session with the same normalized first prompt, also when its ids differ", () => {
    const repo = setup()
    expect(observe(repo, "run-1", run(1))).toBe(true)
    expect(observe(repo, "run-2", run(2))).toBe(true)
    // Two earlier sessions sent this prompt with other ids: a repeated run.
    expect(observe(repo, "run-3", run(3))).toBe(false)
    expect(observe(repo, "run-4", run(4))).toBe(false)
    // A later prompt of a repeated run that repeats is skipped too.
    expect(observe(repo, "run-4", run(5))).toBe(false)
    // A later prompt with new text still goes to capture.
    expect(observe(repo, "run-4", "Never deploy from a laptop.")).toBe(true)
    // A session with a new first prompt still goes to capture.
    expect(observe(repo, "person-1", "Never merge on a red build.")).toBe(true)
  })

  it("does not count the later prompts of a person's session", () => {
    const repo = setup()
    for (const [n, task] of [
      "Fix the build.",
      "Add a test.",
      "Read the log.",
    ].entries()) {
      expect(observe(repo, `person-${n}`, task)).toBe(false)
      expect(
        observe(repo, `person-${n}`, `Never use port 800${n} for the cache.`),
      ).toBe(true)
    }
    // The same later prompt in three sessions of a person does not count, so
    // it is no repeated run as the first prompt of a new session.
    expect(
      observe(repo, "person-4", "Never use port 8004 for the cache."),
    ).toBe(true)
  })

  it("keeps only hashes, in a 0600 file of a 0700 folder", () => {
    const repo = setup()
    for (const n of [1, 2, 3]) observe(repo, `run-${n}`, run(n))
    const store = join(inbox(), "repeats.json")
    expect(statSync(inbox()).mode & 0o777).toBe(0o700)
    expect(statSync(store).mode & 0o777).toBe(0o600)
    const text = readFileSync(store, "utf8")
    expect(text).not.toMatch(/inbox|queue|exec-|run-/)
    expect(readdirSync(inbox()).filter((n) => n.endsWith(".tmp"))).toEqual([])
  })

  it("forgets a prompt 30 days after its last session", () => {
    const repo = setup()
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-11-01T00:00:00Z"))
    for (const n of [1, 2]) observe(repo, `run-${n}`, run(n))
    vi.setSystemTime(new Date("2026-12-02T00:00:00Z"))
    expect(observe(repo, "run-3", run(3))).toBe(true)
  })

  it("names the count of skipped repeated runs in the judge-route check of memory doctor", () => {
    const repo = setup()
    for (const n of [1, 2, 3, 4, 5]) observe(repo, `run-${n}`, run(n))
    const doctor = JSON.parse(
      spawnSync(process.execPath, [BIN, "memory", "doctor", "--json"], {
        cwd: repo,
        encoding: "utf8",
      }).stdout,
    ) as { checks: Array<{ name: string; detail: string }> }
    expect(
      doctor.checks.find((c) => c.name === "judge-route")?.detail,
    ).toContain(
      "capture skipped 3 repeated run(s) of a scheduled agent in the last 30 days",
    )
  })
})
