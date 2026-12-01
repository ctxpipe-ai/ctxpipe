import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { describe, expect, it } from "vitest"

import { ctxpipe, freshRepo, init } from "./cli.js"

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

function doctorText(cwd: string, home: string): string {
  return ctxpipe(cwd, home, ["memory", "doctor", "--json"])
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
      const flat = output.replace(/[│\s]+/g, " ")
      for (const file of FILES[scope]) {
        expect(flat).toContain(`${file}: it is not valid JSON`)
      }

      const doctor = doctorText(cwd, home)
      for (const file of FILES[scope]) {
        expect(doctor).toMatch(new RegExp(`could not read [^"]*${file}`))
      }
    },
  )
})
