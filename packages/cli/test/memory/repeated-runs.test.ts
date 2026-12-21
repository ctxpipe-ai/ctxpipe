import { execFileSync, spawnSync } from "node:child_process"
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, describe, expect, it, vi } from "vitest"

import { observeCapture } from "../../src/memory/capture.js"
import { privateInbox } from "../../src/memory/judge.js"

const BIN = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../bin/ctxpipe.js",
)

function setup() {
  const repo = mkdtempSync(join(tmpdir(), "ctxpipe-repeated-runs-"))
  execFileSync("git", ["init", "-q", repo])
  return repo
}

/** The prompt of a scheduled run: only its ids, count and time change. */
const run = (n: number) =>
  `Check the inbox of run exec-${n}9f3ac2e, job ${["deadbeef", "cafebabe", "facade42", "badc0ffe", "feedface"][n % 5]}, and poll ${n * 7} items since 2026-12-${10 + n}T03:00Z. Never use the shared queue for exec-${n}9f3ac2e.`

/**
 * Observe one prompt of a session through a host with no runner (Cursor):
 * true when capture wrote a cue candidate.
 */
function observe(repo: string, sessionId: string, prompt: string): boolean {
  return observeCapture({
    host: "cursor",
    eventType: "beforeSubmitPrompt",
    cwd: repo,
    payload: { prompt, conversation_id: sessionId },
  }).wrote
}

/** The `judge-route` detail of `memory doctor`. */
function judgeRoute(repo: string): string {
  const doctor = JSON.parse(
    spawnSync(process.execPath, [BIN, "memory", "doctor", "--json"], {
      cwd: repo,
      encoding: "utf8",
    }).stdout,
  ) as { checks: Array<{ name: string; detail: string }> }
  return doctor.checks.find((c) => c.name === "judge-route")?.detail ?? ""
}

/** Make each run file of the repository older than 30 days. */
function age(repo: string) {
  const dir = privateInbox(repo)
  const old = new Date(Date.now() - 31 * 24 * 60 * 60_000)
  for (const name of readdirSync(dir).filter((n) =>
    /\.(first|repeat)$/.test(n),
  ))
    utimesSync(join(dir, name), old, old)
}

describe("memory/capture repeated runs", () => {
  afterEach(() => vi.useRealTimers())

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

  it("does not count later prompts as first prompts", () => {
    const repo = setup()
    for (const n of [1, 2, 3, 4]) observe(repo, `run-${n}`, run(n))
    // A later prompt of three sessions of a person.
    for (const n of [1, 2, 3]) {
      expect(
        observe(repo, `person-${n}`, `Read the log of step ${"xyz"[n - 1]}.`),
      ).toBe(false)
      expect(
        observe(repo, `person-${n}`, `Never use port 800${n} for the cache.`),
      ).toBe(true)
    }
    // A later prompt of the two skipped runs.
    for (const n of [3, 4])
      expect(
        observe(repo, `run-${n}`, `Never use port 900${n} for the queue.`),
      ).toBe(true)
    // As the first prompt of a new session, each text is new.
    expect(
      observe(repo, "person-4", "Never use port 8004 for the cache."),
    ).toBe(true)
    expect(
      observe(repo, "person-5", "Never use port 9005 for the queue."),
    ).toBe(true)
  })

  it("counts only the sessions of the last 30 days", () => {
    const repo = setup()
    observe(repo, "run-1", run(1))
    age(repo)
    observe(repo, "run-2", run(2))
    // Run 1 is older than 30 days: only one earlier session counts.
    expect(observe(repo, "run-3", run(3))).toBe(true)
    expect(observe(repo, "run-4", run(4))).toBe(false)
  })

  it("counts a session by its start, also when it still runs", () => {
    const repo = setup()
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(Date.now() - 31 * 24 * 60 * 60_000)
    observe(repo, "run-1", run(1))
    vi.useRealTimers()
    // Run 1 still runs, but it started more than 30 days ago.
    observe(repo, "run-1", "Read the log.")
    observe(repo, "run-2", run(2))
    expect(observe(repo, "run-3", run(3))).toBe(true)
    expect(observe(repo, "run-4", run(4))).toBe(false)
  })

  it("names only the skipped runs of the last 30 days in memory doctor", () => {
    const repo = setup()
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(Date.now() - 31 * 24 * 60 * 60_000)
    for (const n of [1, 2, 3]) observe(repo, `run-${n}`, run(n))
    vi.useRealTimers()
    // Run 3 was skipped, and it still runs, but it started 31 days ago.
    observe(repo, "run-3", run(5))
    expect(judgeRoute(repo)).not.toContain("repeated run")
  })

  it("keeps only hashes, in 0600 files of a 0700 folder", () => {
    const repo = setup()
    for (const n of [1, 2, 3]) observe(repo, `run-${n}`, run(n))
    const dir = privateInbox(repo)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    const files = readdirSync(dir).filter((n) => /\.(first|repeat)$/.test(n))
    expect(files.map((n) => n.split(".")[2]).sort()).toEqual([
      "first",
      "first",
      "repeat",
    ])
    for (const name of files) {
      expect(name).toMatch(/^[0-9a-f]{16}\.[0-9a-f]{16}\.(first|repeat)$/)
      expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600)
      // The text is only the start time.
      expect(readFileSync(join(dir, name), "utf8")).toMatch(/^\d+$/)
    }
  })

  it("names the count of skipped repeated runs in the judge-route check of memory doctor", () => {
    const repo = setup()
    for (const n of [1, 2, 3, 4, 5]) observe(repo, `run-${n}`, run(n))
    expect(judgeRoute(repo)).toContain(
      "capture skipped 3 repeated run(s) of a scheduled agent in the last 30 days",
    )
  })
})
