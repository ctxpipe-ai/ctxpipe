import { existsSync, realpathSync } from "node:fs"
import { dirname, join, sep } from "node:path"

import type { Client } from "../constants.js"
import { readJsonObject } from "../fs-operations.js"
import type { Operation, OperationContext } from "../mcp/mcp-operations.js"

/** A path in the repository with no character that a shell or a JSON or TOML string treats in a special way. */
const SCRIPT_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._/-]+$/

/**
 * The capture script of the repository (`memory init --capture-script`), from
 * `.ctxpipe/config.json`. Null when the config has none, or a path that is
 * not a plain path in the repository.
 */
export function storedCaptureScript(repoRoot: string): string | null {
  // Not under `memory`: the 0.2.0 cleanup removes that key.
  const script = readJsonObject(
    join(repoRoot, ".ctxpipe", "config.json"),
  ).memoryCaptureScript
  return typeof script === "string" && SCRIPT_PATH.test(script) ? script : null
}

export function validateCaptureScript(repoRoot: string, script: string): void {
  if (!SCRIPT_PATH.test(script)) {
    throw new Error(
      `The capture script must be a plain path in the repository (letters, digits, ".", "_", "-", "/"): ${script}`,
    )
  }
  if (!existsSync(join(repoRoot, script))) {
    throw new Error(`The capture script ${script} is not in the repository`)
  }
}

/**
 * How a hook of a host, or an agent (no host), runs the CLI: `npx -y ctxpipe`,
 * or the capture script of the repository, which can pin the CLI version.
 * Claude Code and Codex can start a hook outside the repository root, so their
 * hooks find the script from the root.
 */
export function captureRunner(script: string | null, host?: Client): string {
  if (!script) return "npx -y ctxpipe"
  if (host === "claude") return `bash "$CLAUDE_PROJECT_DIR"/${script}`
  // Codex and Cline do not set the folder of the repository for a hook.
  if (host === "codex" || host === "cline") {
    return `bash "$(git rev-parse --show-toplevel)/${script}"`
  }
  return `bash ${script}`
}

/** The commands that the written text gives to agents, with the runner of the repository. */
export function withCaptureRunner(text: string, script: string | null): string {
  return text.replaceAll(
    "npx -y ctxpipe memory ",
    `${captureRunner(script)} memory `,
  )
}

/**
 * With a capture script, the script command must stay in files of this
 * repository only. Refuses the init when the repository holds the home
 * directory (its files are then the user's files too), and each operation
 * whose path is in the repository but resolves outside it, through a link
 * that the repository holds (for example `.agents/skills` to
 * `~/.claude/skills`). Such files apply to every checkout, which could run its
 * own file at the script path.
 */
export function assertCaptureScriptStaysInRepository(
  operations: Operation[],
  context: OperationContext,
): void {
  if (!context.captureScript) return
  const root = realpathSync(context.cwd)
  const home = existsSync(context.homeDir)
    ? realpathSync(context.homeDir)
    : context.homeDir
  if (home === root || home.startsWith(root + sep)) {
    throw new Error(
      "The repository holds the home directory, so its hook files are the user's too; a capture script works only in another repository",
    )
  }
  const script = join(context.cwd, context.captureScript)
  const scriptReal = existsSync(script) ? realpathSync(script) : null
  if (!scriptReal?.startsWith(root + sep)) {
    throw new Error(
      `The capture script ${context.captureScript} is not a file of the repository, or it resolves outside the repository`,
    )
  }
  for (const op of operations) {
    if (!("path" in op) || !op.path.startsWith(context.cwd + sep)) continue
    let existing = op.path
    while (!existsSync(existing)) existing = dirname(existing)
    const real = realpathSync(existing)
    if (real !== root && !real.startsWith(root + sep)) {
      throw new Error(
        `${op.path.slice(context.cwd.length + 1)} resolves outside the repository (${real}); with a capture script, memory init writes only inside the repository`,
      )
    }
  }
}
