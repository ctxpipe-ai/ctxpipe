import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, sep } from "node:path"

import { type Client, CLIENTS } from "../constants.js"
import { isObject } from "../mcp/json.js"
import type { CaptureHost } from "./capture.js"

/** The files in which a host reads the capture hooks of `memory init`, in the repository and the home directory. */
export function captureHookFiles(
  repoRoot: string,
  homeDir: string,
): Record<Client, string[]> {
  return {
    claude: [
      join(repoRoot, ".claude", "settings.json"),
      join(repoRoot, ".claude", "settings.local.json"),
      join(homeDir, ".claude", "settings.json"),
    ],
    codex: [
      join(repoRoot, ".codex", "config.toml"),
      join(homeDir, ".codex", "config.toml"),
    ],
    cursor: [
      join(repoRoot, ".cursor", "hooks.json"),
      join(homeDir, ".cursor", "hooks.json"),
    ],
    vscode: [
      join(repoRoot, ".github", "hooks", "ctxpipe-memory.json"),
      join(homeDir, ".copilot", "hooks", "ctxpipe-memory.json"),
    ],
    opencode: [
      join(repoRoot, ".opencode", "plugins", "ctxpipe-memory.js"),
      join(homeDir, ".config", "opencode", "plugins", "ctxpipe-memory.js"),
    ],
  }
}

/** The `command` values in a JSON hooks value, at any depth. */
export function hookCommands(hooks: unknown): string[] {
  if (Array.isArray(hooks)) return hooks.flatMap(hookCommands)
  if (!isObject(hooks)) return []
  return [
    ...(typeof hooks.command === "string" ? [hooks.command] : []),
    ...Object.values(hooks).flatMap(hookCommands),
  ]
}

/**
 * The values of the `command =` lines of a TOML text that are not commented
 * out, in a `hooks` table only (`[[hooks.Stop.hooks]]`, not `[mcp_servers.x]`).
 */
export function activeTomlCommands(text: string): string[] {
  const commands: string[] = []
  let inHooks = false
  for (const line of text.split("\n")) {
    const table = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/.exec(line)
    if (table?.[1]) inHooks = /^hooks(\.|$)/.test(table[1])
    else if (inHooks && /^\s*command\s*=/.test(line)) {
      commands.push(line.replace(/^\s*command\s*=\s*/, ""))
    }
  }
  return commands
}

/**
 * The commands of the active hooks in a host's hook file: the `command`
 * values under `hooks` of a JSON file (none when `disableAllHooks` is set),
 * or the `command =` lines of the hooks tables of a TOML file. A JSON file
 * that does not parse has no active hook.
 */
function activeHookCommands(path: string): string[] {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return []
  }
  if (path.endsWith(".toml")) return activeTomlCommands(text)
  if (!path.endsWith(".json")) return [text]
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    // The host cannot read a file that does not parse either.
    return []
  }
  if (!isObject(parsed) || parsed.disableAllHooks === true) return []
  return hookCommands(parsed.hooks)
}

export function hasCaptureHook(path: string): boolean {
  return activeHookCommands(path).some((command) =>
    command.includes("memory capture"),
  )
}

/**
 * Cursor and VS Code also run Claude Code hooks from `.claude/settings.json`,
 * so a `--host claude` hook may be running inside either. Returns the host to
 * act as, or null when that tool has its own ctxpipe capture hook and this
 * copy must stand aside (otherwise both capture the same prompt).
 */
export function resolveCaptureHost(
  host: CaptureHost,
  payload: Record<string, unknown>,
  repoRoot: string,
  homeDir = homedir(),
): CaptureHost | null {
  if (host !== "claude") return host
  const files = captureHookFiles(repoRoot, homeDir)
  if (typeof payload.cursor_version === "string") {
    return files.cursor.some(hasCaptureHook) ? null : host
  }
  // Claude Code sends no `timestamp`; VS Code's hook input always does.
  if (typeof payload.timestamp === "string") {
    return files.vscode.some(hasCaptureHook) ? null : "vscode"
  }
  return host
}

/**
 * The hosts that have the memory kit, in the repository and in the home
 * directory: a host with an active capture hook, or with the memory
 * instructions file of init (CLI 0.3 wrote no hook file for VS Code and
 * OpenCode).
 */
export function installedHosts(
  repoRoot: string,
  homeDir: string,
): { repo: Client[]; user: Client[] } {
  const instructions: Partial<Record<Client, { repo: string; user: string }>> =
    {
      vscode: {
        repo: join(
          repoRoot,
          ".github",
          "instructions",
          "ctxpipe-memory.instructions.md",
        ),
        user: join(
          homeDir,
          ".copilot",
          "instructions",
          "ctxpipe-memory.instructions.md",
        ),
      },
      opencode: {
        repo: join(repoRoot, ".opencode", "memory-capture.md"),
        user: join(homeDir, ".config", "opencode", "memory-capture.md"),
      },
    }
  const hooks = captureHookFiles(repoRoot, homeDir)
  // The repository is often in the home directory: a home file is one that
  // is not in the repository.
  const inRepo = (path: string) => path.startsWith(repoRoot + sep)
  const has = (host: Client, scope: "repo" | "user") => {
    const instruction = instructions[host]?.[scope]
    return (
      hooks[host].some(
        (path) => inRepo(path) === (scope === "repo") && hasCaptureHook(path),
      ) ||
      (instruction !== undefined && existsSync(instruction))
    )
  }
  return {
    repo: CLIENTS.filter((host) => has(host, "repo")),
    user: CLIENTS.filter((host) => has(host, "user")),
  }
}
