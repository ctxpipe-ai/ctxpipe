import { execFileSync } from "node:child_process"
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

// A user who set up the memory kit with an older CLI runs `memory init` again
// and gets the current layout (CTX-1869). Each fixture holds the files that a
// published CLI wrote, as JSON, so that no agent host reads them as its own
// files in this repository.

const HERE = dirname(fileURLToPath(import.meta.url))
const BIN = join(HERE, "..", "..", "bin", "ctxpipe.js")
const LAYOUTS = join(HERE, "fixtures", "layouts")
const AGENTS = "codex,claude,cursor,opencode,vscode"

type Layout = {
  cli: string
  scope: "repo" | "user"
  files: Record<string, string>
}

function freshRoots(name: string): { root: string; cwd: string; home: string } {
  const root = mkdtempSync(join(tmpdir(), `ctxpipe-upgrade-${name}-`))
  const cwd = join(root, "repo")
  const home = join(root, "home")
  mkdirSync(cwd)
  mkdirSync(home)
  git(cwd, "init", "-q")
  return { root, cwd, home }
}

function git(cwd: string, ...args: string[]): void {
  execFileSync(
    "git",
    ["-c", "user.email=agent@example.com", "-c", "user.name=agent", ...args],
    { cwd, stdio: "pipe" },
  )
}

function commitAll(cwd: string, message: string): void {
  git(cwd, "add", "-A")
  git(cwd, "commit", "-q", "--allow-empty", "-m", message)
}

function ctxpipe(cwd: string, home: string, args: string[]): string {
  return execFileSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, HOME: home, CTXPIPE_ORG_SLUG: "", CTXPIPE_ORG: "" },
  })
}

function init(cwd: string, home: string, scope: string): void {
  ctxpipe(cwd, home, [
    "memory",
    "init",
    "--agents",
    AGENTS,
    "--scope",
    scope,
    "--non-interactive",
  ])
}

type Check = { name: string; status: string; detail: string }

function doctorChecks(cwd: string, home: string): Check[] {
  return (
    JSON.parse(ctxpipe(cwd, home, ["memory", "doctor", "--json"])) as {
      checks: Check[]
    }
  ).checks
}

/** Each file and link under `root` (not `.git`): a file as its text, a link as its target. */
function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry === ".git") continue
      const path = join(dir, entry)
      const rel = path.slice(root.length + 1)
      const stat = lstatSync(path)
      if (stat.isSymbolicLink()) out[rel] = `link -> ${readlinkSync(path)}`
      else if (stat.isDirectory()) walk(path)
      else out[rel] = readFileSync(path, "utf8")
    }
  }
  walk(root)
  return out
}

const layouts = readdirSync(LAYOUTS)
  .filter((name) => name.endsWith(".json"))
  .map((name) => ({
    name: name.replace(/\.json$/, ""),
    layout: JSON.parse(readFileSync(join(LAYOUTS, name), "utf8")) as Layout,
  }))

describe("memory init upgrades the layout of an older CLI", () => {
  it.each(layouts)(
    "$name: the upgrade matches a fresh install, and doctor passes",
    ({ name, layout }) => {
      const old = freshRoots(name)
      for (const [rel, text] of Object.entries(layout.files)) {
        mkdirSync(dirname(join(old.root, rel)), { recursive: true })
        writeFileSync(join(old.root, rel), text)
      }
      commitAll(old.cwd, `set up with ${layout.cli}`)

      // Before the upgrade, doctor names the one command that does it.
      if (layout.cli !== "ctxpipe@0.2.0") {
        const before = doctorChecks(old.cwd, old.home)
        expect(before.find((check) => check.name === "setup")).toEqual({
          name: "setup",
          status: "warn",
          detail: `older than this CLI — run \`npx -y ctxpipe memory init --agents ${AGENTS} --scope ${layout.scope}\``,
        })
      }

      init(old.cwd, old.home, layout.scope)
      const fresh = freshRoots(`${name}-fresh`)
      init(fresh.cwd, fresh.home, layout.scope)

      expect(tree(old.root)).toEqual(tree(fresh.root))

      commitAll(old.cwd, "upgrade the memory kit")
      expect(
        doctorChecks(old.cwd, old.home).filter(
          (check) => check.status !== "ok",
        ),
      ).toEqual([])
    },
  )
})
