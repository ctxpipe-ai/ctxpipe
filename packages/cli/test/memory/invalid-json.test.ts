import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { describe, expect, it } from "vitest"

import { ctxpipe, doctorCheck, freshRepo, init } from "./cli.js"

// A settings file with a comment or a typo is not valid JSON. memory init must
// not write over it: it changes nothing there, names the manual step, and
// memory doctor says that it could not read the file.

const INVALID = '{\n  // my own comment\n  "theme": "dark",\n'

const FILES = {
  repo: [
    ".claude/settings.json",
    ".cursor/hooks.json",
    ".github/hooks/ctxpipe-memory.json",
    "opencode.json",
  ],
  user: [
    ".claude/settings.json",
    ".cursor/hooks.json",
    ".copilot/hooks/ctxpipe-memory.json",
  ],
} as const

function writeInvalid(root: string, file: string): string {
  const path = join(root, file)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, INVALID)
  return path
}

describe("memory init and a JSON settings file that is not valid JSON", () => {
  it.each([
    ["repo", "claude,cursor,vscode,opencode"],
    ["user", "claude,cursor,vscode"],
  ] as const)(
    "changes no such file at %s scope, names the manual step, and doctor names it",
    (scope, agents) => {
      const { cwd, home } = freshRepo(`invalid-json-${scope}`)
      const root = scope === "repo" ? cwd : home
      const paths = FILES[scope].map((file) => writeInvalid(root, file))

      const output = init(cwd, home, agents, "--scope", scope)

      for (const path of paths) {
        expect(readFileSync(path, "utf8")).toBe(INVALID)
      }
      // The plan box wraps its lines at a fixed width, so the length of the
      // temp home decides where a path breaks. The result line of each file
      // is not wrapped.
      for (const file of FILES[scope]) {
        expect(output).toContain(
          `${file} is not valid JSON, so init did not change it.`,
        )
      }

      const doctor = ctxpipe(cwd, home, ["memory", "doctor", "--json"])
      for (const file of FILES[scope]) {
        expect(doctor).toMatch(new RegExp(`could not read [^"]*${file}`))
      }
      expect(doctorCheck(cwd, home, "setup")?.status).not.toBe("warn")
    },
  )

  it("writes an empty settings file as {}: it holds no user data", () => {
    const { cwd, home } = freshRepo("invalid-json-empty")
    mkdirSync(join(cwd, ".claude"), { recursive: true })
    writeFileSync(join(cwd, ".claude", "settings.json"), " \n")

    init(cwd, home, "claude", "--scope", "repo")

    expect(
      JSON.parse(readFileSync(join(cwd, ".claude", "settings.json"), "utf8")),
    ).toMatchObject({ autoMemoryEnabled: false })
    expect(doctorCheck(cwd, home, "json-files")).toBeUndefined()
  })

  it("names no step for a file that it only would strip", () => {
    const { cwd, home } = freshRepo("invalid-json-strip")
    // VS Code allows comments in mcp.json; the kit only removes a legacy entry there.
    writeInvalid(cwd, ".vscode/mcp.json")

    const output = init(cwd, home, "claude", "--scope", "repo")

    expect(output).not.toContain(".vscode/mcp.json")
    expect(doctorCheck(cwd, home, "json-files")).toBeUndefined()
  })

  it("does not count a host from a hook file that is not JSON", () => {
    const { cwd, home } = freshRepo("invalid-json-toml")
    init(cwd, home, "claude", "--scope", "repo")
    mkdirSync(join(home, ".codex"), { recursive: true })
    writeFileSync(join(home, ".codex", "config.toml"), 'model = "o4"\n')

    expect(doctorCheck(cwd, home, "setup")?.status).toBe("ok")
  })
})
