import { execFileSync } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// Helpers that run the built CLI in a new git repository with its own HOME.

const BIN = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "bin",
  "ctxpipe.js",
)

export function freshRepo(name: string): { cwd: string; home: string } {
  const cwd = mkdtempSync(join(tmpdir(), `ctxpipe-${name}-`))
  execFileSync("git", ["init", "-q"], { cwd })
  const home = mkdtempSync(join(tmpdir(), `ctxpipe-${name}-home-`))
  return { cwd, home }
}

export function ctxpipe(
  cwd: string,
  home: string,
  args: string[],
  extraEnv: Record<string, string> = {},
): string {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    CTXPIPE_ORG_SLUG: "",
    CTXPIPE_ORG: "",
    ...extraEnv,
  }
  // The host settings of the person who runs the tests stay out.
  for (const key of [
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "CLAUDE_CODE_DISABLE_AUTO_MEMORY",
  ]) {
    if (!(key in extraEnv)) delete env[key]
  }
  return execFileSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: "utf8",
    env,
  })
}

/** `memory init --non-interactive` with the agents and more flags. */
export function init(
  cwd: string,
  home: string,
  agents: string,
  ...more: string[]
): string {
  return ctxpipe(cwd, home, [
    "memory",
    "init",
    "--agents",
    agents,
    "--non-interactive",
    ...more,
  ])
}

/** The changes that `memory init` plans, from a dry run. */
export function plannedChanges(
  cwd: string,
  home: string,
  agents: string,
  ...more: string[]
): string[] {
  const out = JSON.parse(
    init(cwd, home, agents, "--dry-run", "--json", ...more),
  ) as { operations: string[] }
  return out.operations
}

/** One check of `memory doctor --json`. */
export function doctorCheck(
  cwd: string,
  home: string,
  name: string,
  extraEnv: Record<string, string> = {},
) {
  const out = JSON.parse(
    ctxpipe(cwd, home, ["memory", "doctor", "--json"], extraEnv),
  ) as { checks: Array<{ name: string; status: string; detail: string }> }
  return out.checks.find((check) => check.name === name)
}
