import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

// Claude Code reads AGENTS.md through its built-in plugin `agents-md`. By
// default it skips AGENTS.md when the project has a CLAUDE.md, and only a user,
// `--settings` or managed settings file can change that
// (https://code.claude.com/docs/en/memory#choose-which-instruction-files-load).

const BIN = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "bin",
  "ctxpipe.js",
)
const SETTING = {
  pluginConfigs: {
    "cc-plugin-agents-md@builtin": {
      options: { instructionFiles: "claude-md-and-agents-md" },
    },
  },
}

function freshRepo(name: string): { cwd: string; home: string } {
  const cwd = mkdtempSync(join(tmpdir(), `ctxpipe-agents-md-${name}-`))
  execFileSync("git", ["init", "-q"], { cwd })
  const home = mkdtempSync(join(tmpdir(), `ctxpipe-agents-md-${name}-home-`))
  return { cwd, home }
}

function ctxpipe(cwd: string, home: string, args: string[]): string {
  return execFileSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, HOME: home, CTXPIPE_ORG_SLUG: "", CTXPIPE_ORG: "" },
  })
}

function init(cwd: string, home: string, scope: string, ...flags: string[]) {
  return ctxpipe(cwd, home, [
    "memory",
    "init",
    "--agents",
    "claude",
    "--scope",
    scope,
    "--non-interactive",
    ...flags,
  ])
}

function userSettings(home: string): Record<string, unknown> {
  return JSON.parse(
    readFileSync(join(home, ".claude", "settings.json"), "utf8"),
  ) as Record<string, unknown>
}

function writeUserSettings(home: string, settings: unknown): void {
  mkdirSync(join(home, ".claude"), { recursive: true })
  writeFileSync(
    join(home, ".claude", "settings.json"),
    JSON.stringify(settings, null, 2),
  )
}

function instructionsCheck(cwd: string, home: string) {
  const out = JSON.parse(
    ctxpipe(cwd, home, ["memory", "doctor", "--json"]),
  ) as {
    checks: Array<{ name: string; status: string; detail: string }>
  }
  return out.checks.find((check) => check.name === "claude-agents-md")
}

describe("memory init and the Claude Code AGENTS.md setting", () => {
  it("sets it in the user settings at user scope, and keeps the other keys", () => {
    const { cwd, home } = freshRepo("user")
    writeUserSettings(home, { theme: "dark" })

    const out = init(cwd, home, "user")

    expect(userSettings(home)).toMatchObject({ theme: "dark", ...SETTING })
    expect(out).toContain("load AGENTS.md beside CLAUDE.md")
  })

  it("leaves the user settings with --keep-claude-instruction-files", () => {
    const { cwd, home } = freshRepo("keep")
    writeUserSettings(home, { theme: "dark" })

    init(cwd, home, "user", "--keep-claude-instruction-files")

    expect(userSettings(home).pluginConfigs).toBeUndefined()
  })

  it("keeps a value that the user chose, also under the older plugin ID", () => {
    const { cwd, home } = freshRepo("chosen")
    const chosen = {
      pluginConfigs: {
        "agents-md@builtin": { options: { instructionFiles: "claude-md" } },
      },
    }
    writeUserSettings(home, chosen)

    init(cwd, home, "user")

    expect(userSettings(home).pluginConfigs).toEqual(chosen.pluginConfigs)
  })

  it("does not change a home file at repo scope", () => {
    const { cwd, home } = freshRepo("repo")
    writeUserSettings(home, { theme: "dark" })

    init(cwd, home, "repo")

    expect(userSettings(home)).toEqual({ theme: "dark" })
  })
})

describe("memory doctor and the Claude Code AGENTS.md setting", () => {
  it("reports it in one line when the repository relies on AGENTS.md", () => {
    const { cwd, home } = freshRepo("doctor")
    writeFileSync(join(cwd, "AGENTS.md"), "# Rules\n")
    init(cwd, home, "repo")

    expect(instructionsCheck(cwd, home)?.status).toBe("warn")
    expect(instructionsCheck(cwd, home)?.detail).not.toContain("\n")

    writeUserSettings(home, SETTING)
    expect(instructionsCheck(cwd, home)?.status).toBe("ok")
  })

  it("has no such check in a repository with no AGENTS.md", () => {
    const { cwd, home } = freshRepo("no-agents")
    init(cwd, home, "repo")
    // The init writes no AGENTS.md block for Claude Code alone.
    expect(instructionsCheck(cwd, home)).toBeUndefined()
  })

  it("has no such check when AGENTS.md holds only the block of memory init", () => {
    const { cwd, home } = freshRepo("block-only")
    // Codex gets the block in AGENTS.md; Claude Code reads its own rule file.
    ctxpipe(cwd, home, [
      "memory",
      "init",
      "--agents",
      "claude,codex",
      "--non-interactive",
    ])
    expect(readFileSync(join(cwd, "AGENTS.md"), "utf8")).toContain(
      "ctxpipe-memory-capture",
    )
    expect(instructionsCheck(cwd, home)).toBeUndefined()
  })
})
