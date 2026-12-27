import {
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { ctxpipe, doctorCheck, freshRepo, init } from "./cli.js"

// Claude Code reads AGENTS.md through its built-in plugin. By default it skips
// AGENTS.md when the project has a CLAUDE.md, and only a user, `--settings` or
// managed settings file can change that
// (https://code.claude.com/docs/en/memory#choose-which-instruction-files-load).

const SETTING = {
  pluginConfigs: {
    "cc-plugin-agents-md@builtin": {
      options: { instructionFiles: "claude-md-and-agents-md" },
    },
  },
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

describe("memory init and the Claude Code AGENTS.md setting", () => {
  it("sets it in the user settings at user scope, and keeps the other keys", () => {
    const { cwd, home } = freshRepo("agents-md-user")
    writeUserSettings(home, { theme: "dark" })

    const out = init(cwd, home, "claude", "--scope", "user")

    expect(userSettings(home)).toMatchObject({ theme: "dark", ...SETTING })
    expect(out).toContain("load AGENTS.md beside CLAUDE.md")
  })

  it("leaves the user settings with --keep-claude-instruction-files", () => {
    const { cwd, home } = freshRepo("agents-md-keep")
    writeUserSettings(home, { theme: "dark" })

    init(
      cwd,
      home,
      "claude",
      "--scope",
      "user",
      "--keep-claude-instruction-files",
    )

    expect(userSettings(home).pluginConfigs).toBeUndefined()
  })

  it("keeps a value that the user chose, also under the older plugin ID", () => {
    const { cwd, home } = freshRepo("agents-md-chosen")
    const chosen = {
      pluginConfigs: {
        "agents-md@builtin": { options: { instructionFiles: "claude-md" } },
      },
    }
    writeUserSettings(home, chosen)

    init(cwd, home, "claude", "--scope", "user")

    expect(userSettings(home).pluginConfigs).toEqual(chosen.pluginConfigs)
  })

  it("does not change a home file at repo scope", () => {
    const { cwd, home } = freshRepo("agents-md-repo")
    writeUserSettings(home, { theme: "dark" })

    init(cwd, home, "claude", "--scope", "repo")

    expect(userSettings(home)).toEqual({ theme: "dark" })
  })

  it("does the same in ctxpipe init --memory, with the same flag", () => {
    const set = freshRepo("agents-md-init")
    const kept = freshRepo("agents-md-init-keep")
    const args = ["init", "--org", "acme", "--scope", "user"]
    const more = ["--agents", "claude", "--memory", "--non-interactive"]

    ctxpipe(set.cwd, set.home, [...args, ...more])
    ctxpipe(kept.cwd, kept.home, [
      ...args,
      ...more,
      "--keep-claude-instruction-files",
    ])

    expect(userSettings(set.home)).toMatchObject(SETTING)
    expect(userSettings(kept.home).pluginConfigs).toBeUndefined()
  })
})

describe("memory doctor and the Claude Code AGENTS.md setting", () => {
  it("reports it in one line when a CLAUDE.md can make Claude Code skip AGENTS.md, which holds the memory pointer", () => {
    const { cwd, home } = freshRepo("agents-md-doctor")
    init(cwd, home, "claude", "--scope", "repo")
    writeFileSync(join(cwd, "CLAUDE.md"), "# Rules\n")

    const before = doctorCheck(cwd, home, "claude-agents-md")
    expect(before?.status).toBe("warn")
    expect(before?.detail).not.toContain("\n")
    expect(before?.detail).toContain(
      "npx -y ctxpipe memory init --agents claude --scope user",
    )

    writeUserSettings(home, SETTING)
    expect(doctorCheck(cwd, home, "claude-agents-md")?.status).toBe("ok")
  })

  it("has no such check when Claude Code reads AGENTS.md: no CLAUDE.md, or one that imports it", () => {
    const { cwd, home } = freshRepo("agents-md-block")
    init(cwd, home, "claude", "--scope", "repo")
    expect(readFileSync(join(cwd, "AGENTS.md"), "utf8")).toContain(
      "## Local memory (ctxpipe)",
    )
    expect(doctorCheck(cwd, home, "claude-agents-md")).toBeUndefined()
    writeFileSync(join(cwd, "CLAUDE.md"), "# Rules\n\n@AGENTS.md\n")
    expect(doctorCheck(cwd, home, "claude-agents-md")).toBeUndefined()
    // A CLAUDE.md that is a link to AGENTS.md gives Claude Code its text.
    rmSync(join(cwd, "CLAUDE.md"))
    symlinkSync("AGENTS.md", join(cwd, "CLAUDE.md"))
    expect(doctorCheck(cwd, home, "claude-agents-md")).toBeUndefined()
    rmSync(join(cwd, "CLAUDE.md"))
    writeFileSync(
      join(cwd, "CLAUDE.md"),
      "# Rules\n\nSee @AGENTS.md for the rules.\n",
    )
    expect(doctorCheck(cwd, home, "claude-agents-md")).toBeUndefined()
    // An import in a code block or a code span is no import.
    writeFileSync(
      join(cwd, "CLAUDE.md"),
      "# Rules\n\n```md\n@AGENTS.md\n```\n\nNot `@AGENTS.md`.\n",
    )
    expect(doctorCheck(cwd, home, "claude-agents-md")?.status).toBe("warn")
    // An import resolves from the folder of its file.
    rmSync(join(cwd, "CLAUDE.md"))
    mkdirSync(join(cwd, ".claude"), { recursive: true })
    writeFileSync(join(cwd, ".claude", "CLAUDE.md"), "@AGENTS.md\n")
    expect(doctorCheck(cwd, home, "claude-agents-md")?.status).toBe("warn")
    writeFileSync(join(cwd, ".claude", "CLAUDE.md"), "@../AGENTS.md\n")
    expect(doctorCheck(cwd, home, "claude-agents-md")).toBeUndefined()
    rmSync(join(cwd, ".claude", "CLAUDE.md"))
    // A CLAUDE.local.md alone makes Claude Code skip AGENTS.md too.
    writeFileSync(join(cwd, "CLAUDE.local.md"), "# Mine\n")
    expect(doctorCheck(cwd, home, "claude-agents-md")?.status).toBe("warn")
  })
})
