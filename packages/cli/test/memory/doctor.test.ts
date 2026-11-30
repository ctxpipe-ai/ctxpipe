import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

const BIN = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "bin",
  "ctxpipe.js",
)

function git(cwd: string, ...args: string[]): void {
  execFileSync(
    "git",
    ["-c", "user.email=agent@example.com", "-c", "user.name=agent", ...args],
    { cwd, stdio: "pipe" },
  )
}

function cli(cwd: string, ...args: string[]): string {
  return execFileSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, HOME: mkdtempSync(join(tmpdir(), "ctxpipe-home-")) },
  })
}

type Check = { name: string; status: string; detail: string }

function doctorChecks(cwd: string): Record<string, Check> {
  const out = JSON.parse(cli(cwd, "memory", "doctor", "--json")) as {
    checks: Check[]
  }
  return Object.fromEntries(out.checks.map((c) => [c.name, c]))
}

// The Stop hook no longer reports the inbox or uncommitted memory (ADR-024);
// `memory doctor` is where an agent or a person finds both, on request.
describe("memory doctor", () => {
  it("reports open candidates and uncommitted memory until they are closed and committed", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-doctor-"))
    git(cwd, "init", "-q", "-b", "feature/memory")
    git(cwd, "commit", "-q", "--allow-empty", "-m", "init")
    const events = join(cwd, ".ai", "memory", "events")
    mkdirSync(events, { recursive: true })
    writeFileSync(join(cwd, ".ai", "memory", "lessons-learned.md"), "### A\n")
    writeFileSync(
      join(events, "candidates.jsonl"),
      `${JSON.stringify({
        candidateId: "open000000000001",
        kind: "lesson",
        excerpt: "From now on always colocate Zod with routes",
        sourceEventType: "UserPromptSubmit",
      })}\n`,
    )

    const before = doctorChecks(cwd)
    expect(before.candidates).toEqual({
      name: "candidates",
      status: "warn",
      detail: "1 open — review with `npx ctxpipe memory capture summary`",
    })
    expect(before.uncommitted).toEqual({
      name: "uncommitted",
      status: "warn",
      detail:
        ".ai/memory/lessons-learned.md uncommitted on feature/memory — commit with the work they came from",
    })

    cli(cwd, "memory", "capture", "dismiss", "open000000000001")
    git(cwd, "add", ".ai/memory/lessons-learned.md")
    git(cwd, "commit", "-q", "-m", "work with memory")

    const after = doctorChecks(cwd)
    expect(after.candidates?.status).toBe("ok")
    expect(after.uncommitted?.status).toBe("ok")
  })
})
