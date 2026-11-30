import { existsSync, realpathSync } from "node:fs"
import { dirname, join, sep } from "node:path"

import type { Client } from "../constants.js"
import { readJsonObject } from "../fs-operations.js"
import type { Operation } from "../mcp/mcp-operations.js"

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
  if (host === "codex") {
    return `bash "$(git rev-parse --show-toplevel)/${script}"`
  }
  return `bash ${script}`
}

/** The commands that the written text gives to agents, with the runner of the repository. */
export function withCaptureRunner(text: string, script: string | null): string {
  return text.replaceAll(
    "npx -y ctxpipe memory capture",
    `${captureRunner(script)} memory capture`,
  )
}

/**
 * With a capture script, refuses each operation whose path is in the
 * repository but resolves outside it, through a link that the repository
 * holds (for example `.agents/skills` to `~/.claude/skills`). The script
 * command would then land in a file that applies to every checkout.
 */
export function assertRepositoryOperationsStayInside(
  operations: Operation[],
  repoRoot: string,
): void {
  const root = realpathSync(repoRoot)
  for (const op of operations) {
    if (!("path" in op) || !op.path.startsWith(repoRoot + sep)) continue
    let existing = op.path
    while (!existsSync(existing)) existing = dirname(existing)
    const real = realpathSync(existing)
    if (real !== root && !real.startsWith(root + sep)) {
      throw new Error(
        `${op.path.slice(repoRoot.length + 1)} resolves outside the repository (${real}); with a capture script, memory init writes only inside the repository`,
      )
    }
  }
}
