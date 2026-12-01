import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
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
      detail: "1 open — review with `npx -y ctxpipe memory capture summary`",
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

  it("names the capture script of the repository in its advice", () => {
    // An agent follows the advice; the script runs the CLI version it pins.
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-doctor-script-"))
    git(cwd, "init", "-q")
    mkdirSync(join(cwd, ".ctxpipe"))
    writeFileSync(
      join(cwd, ".ctxpipe", "config.json"),
      JSON.stringify({
        memoryCaptureScript: ".agents/hooks/memory-capture.sh",
      }),
    )
    const events = join(cwd, ".ai", "memory", "events")
    mkdirSync(events, { recursive: true })
    writeFileSync(
      join(events, "candidates.jsonl"),
      `${JSON.stringify({ candidateId: "open000000000002", kind: "lesson", excerpt: "x", sourceEventType: "UserPromptSubmit" })}\n`,
    )

    const checks = doctorChecks(cwd)
    expect(checks.candidates?.detail).toBe(
      "1 open — review with `bash .agents/hooks/memory-capture.sh memory capture summary`",
    )
    expect(checks["capture-hooks"]?.detail).toBe(
      "no agent host has a memory capture hook — run `bash .agents/hooks/memory-capture.sh memory init`",
    )
  })
})

// Agents load every AGENTS.md from the root to the folder they work in, and
// Codex reads at most 32 KiB of them; the text after that is lost.
describe("memory doctor: always-loaded instructions", () => {
  function repoWithAgents(files: Record<string, number>): string {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-doctor-agents-"))
    git(cwd, "init", "-q")
    for (const [path, bytes] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true })
      writeFileSync(join(cwd, path), `# Rules\n${"x".repeat(bytes - 8)}`)
    }
    git(cwd, "add", "-A")
    return cwd
  }

  it("names the folder whose AGENTS.md files near the Codex limit", () => {
    const cwd = repoWithAgents({
      "AGENTS.md": 24_000,
      "apps/ui/AGENTS.md": 6_500,
      "apps/docs/AGENTS.md": 1_000,
    })
    const check = doctorChecks(cwd)["instruction-size"]
    expect(check?.status).toBe("warn")
    expect(check?.detail).toContain("apps/ui")
    expect(check?.detail).toContain("apps/ui 29.8 KiB")
    expect(check?.detail).not.toContain("apps/docs")
  })

  it("says that Codex cuts the text over the limit", () => {
    const cwd = repoWithAgents({
      "AGENTS.md": 24_000,
      "apps/backend/AGENTS.md": 10_000,
    })
    const check = doctorChecks(cwd)["instruction-size"]
    expect(check?.status).toBe("warn")
    expect(check?.detail).toContain("apps/backend")
    expect(check?.detail).toMatch(/Codex reads only the first 32 KiB/)
  })

  it("skips an AGENTS.md that is deleted but not staged, and reads a folder name with other letters", () => {
    const cwd = repoWithAgents({
      "AGENTS.md": 24_000,
      "apps/old/AGENTS.md": 2_000,
      "apps/caf\u00e9/AGENTS.md": 6_000,
    })
    git(cwd, "commit", "-q", "-m", "init")
    rmSync(join(cwd, "apps", "old", "AGENTS.md"))
    const check = doctorChecks(cwd)["instruction-size"]
    expect(check?.status).toBe("warn")
    expect(check?.detail).toContain("apps/caf\u00e9 29.3 KiB")
    expect(check?.detail).not.toContain("apps/old")
  })

  it("counts an AGENTS.md that git ignores, but not one in node_modules", () => {
    const cwd = repoWithAgents({
      "AGENTS.md": 24_000,
      "local/AGENTS.md": 9_000,
      "node_modules/pkg/AGENTS.md": 40_000,
    })
    // repoWithAgents staged every file; unstage these two, so git ignores them.
    git(cwd, "rm", "-r", "-q", "--cached", "local", "node_modules")
    writeFileSync(join(cwd, ".gitignore"), "local/\nnode_modules/\n")
    expect(
      execFileSync("git", ["check-ignore", "local/AGENTS.md"], {
        cwd,
        encoding: "utf8",
      }),
    ).toContain("local/AGENTS.md")
    const check = doctorChecks(cwd)["instruction-size"]
    expect(check?.status).toBe("warn")
    expect(check?.detail).toContain("local 32.2 KiB")
    expect(check?.detail).not.toContain("node_modules")
  })

  it("is ok with room to spare", () => {
    const cwd = repoWithAgents({
      "AGENTS.md": 4_000,
      "apps/ui/AGENTS.md": 2_000,
    })
    const check = doctorChecks(cwd)["instruction-size"]
    expect(check?.status).toBe("ok")
    expect(check?.detail).toContain("5.9 KiB")
  })
})

// An agent finds a lesson by its heading: `grep '^### '` lists the rules.
describe("memory doctor: lesson headings", () => {
  function repoWithLessons(headings: string[]): string {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-doctor-headings-"))
    git(cwd, "init", "-q")
    mkdirSync(join(cwd, ".ai", "memory"), { recursive: true })
    writeFileSync(
      join(cwd, ".ai", "memory", "lessons-learned.md"),
      [
        "# Lessons learned",
        "## Format",
        "```md",
        "### <short title>",
        "```",
        "## Entries",
        ...headings.map((h) => `### ${h}\n- **Rule:** …`),
      ].join("\n\n"),
    )
    return cwd
  }

  it("names a heading that is a topic and not a rule", () => {
    const check = doctorChecks(
      repoWithLessons([
        "IDs",
        "Environment variables",
        "Browser OTEL / HyperDX:",
        "Never stop a process by a pattern",
      ]),
    )["lesson-headings"]
    expect(check?.status).toBe("warn")
    expect(check?.detail).toContain('"IDs"')
    expect(check?.detail).toContain('"Environment variables"')
    expect(check?.detail).toContain('"Browser OTEL / HyperDX:"')
    expect(check?.detail).not.toContain("pattern")
    expect(check?.detail).not.toContain("short title")
  })

  it("is ok when each heading states a rule", () => {
    const check = doctorChecks(
      repoWithLessons(["No environment variable for a feature toggle"]),
    )["lesson-headings"]
    expect(check?.status).toBe("ok")
  })
})
