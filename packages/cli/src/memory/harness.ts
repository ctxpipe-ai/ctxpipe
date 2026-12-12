import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { type Client, CLIENTS } from "../constants.js"
import { isObject } from "../mcp/json.js"
import { withoutHomeFiles } from "../system.js"
import type { CaptureHost } from "./capture.js"

/** The hosts of each scope (`repo` or `user`). */
type ScopeHosts = Record<"repo" | "user", Client[]>

/**
 * The files of the memory kit of each host, as paths in the repository
 * (`repo`) and in the home directory (`user`): the files in which the host
 * reads the capture hooks, and the memory instructions file of init (CLI 0.3
 * wrote no hook file for VS Code and OpenCode).
 */
const KIT_FILES: Record<
  Client,
  {
    hooks: Record<"repo" | "user", string[][]>
    instructions?: Record<"repo" | "user", string[]>
  }
> = {
  claude: {
    hooks: {
      repo: [
        [".claude", "settings.json"],
        [".claude", "settings.local.json"],
      ],
      user: [[".claude", "settings.json"]],
    },
  },
  codex: {
    hooks: {
      repo: [[".codex", "config.toml"]],
      user: [[".codex", "config.toml"]],
    },
  },
  cursor: {
    hooks: {
      repo: [[".cursor", "hooks.json"]],
      user: [[".cursor", "hooks.json"]],
    },
  },
  vscode: {
    hooks: {
      repo: [[".github", "hooks", "ctxpipe-memory.json"]],
      user: [[".copilot", "hooks", "ctxpipe-memory.json"]],
    },
    instructions: {
      repo: [".github", "instructions", "ctxpipe-memory.instructions.md"],
      user: [".copilot", "instructions", "ctxpipe-memory.instructions.md"],
    },
  },
  antigravity: {
    hooks: {
      repo: [[".agents", "hooks.json"]],
      user: [[".gemini", "config", "hooks.json"]],
    },
  },
  cline: {
    hooks: {
      repo: [[".clinerules", "hooks", "UserPromptSubmit"]],
      user: [["Documents", "Cline", "Hooks", "UserPromptSubmit"]],
    },
  },
  gemini: {
    hooks: {
      repo: [[".gemini", "settings.json"]],
      user: [[".gemini", "settings.json"]],
    },
  },
  opencode: {
    hooks: {
      repo: [[".opencode", "plugins", "ctxpipe-memory.js"]],
      user: [[".config", "opencode", "plugins", "ctxpipe-memory.js"]],
    },
    instructions: {
      repo: [".opencode", "memory-capture.md"],
      user: [".config", "opencode", "memory-capture.md"],
    },
  },
}

/** The files in which a host reads the capture hooks of `memory init`, in the repository and the home directory. */
export function captureHookFiles(
  repoRoot: string,
  homeDir: string,
): Record<Client, string[]> {
  return Object.fromEntries(
    CLIENTS.map((host) => [
      host,
      [
        ...KIT_FILES[host].hooks.repo.map((parts) => join(repoRoot, ...parts)),
        ...KIT_FILES[host].hooks.user.map((parts) => join(homeDir, ...parts)),
      ],
    ]),
  ) as Record<Client, string[]>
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
  // An Antigravity hooks.json holds named groups of hooks at the top.
  const antigravity = [
    join(".agents", "hooks.json"),
    join(".gemini", "config", "hooks.json"),
  ].some((file) => path.endsWith(file))
  return hookCommands(antigravity ? parsed : parsed.hooks)
}

export function hasCaptureHook(path: string): boolean {
  return activeHookCommands(path).some((command) =>
    command.includes("memory capture"),
  )
}

/**
 * Cursor, Devin and VS Code (GitHub Copilot) also run Claude Code hooks from
 * `.claude/settings.json`, so a `--host claude` hook may be running inside
 * any of them. Returns the host to act as, or null when that tool has its own
 * ctxpipe capture hook and this copy must stand aside (otherwise both capture
 * the same prompt). Such a copy never acts as Claude Code, so it never starts
 * the Claude judge for another vendor's session (ADR-024).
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
    return files.cursor.some(hasCaptureHook) ? null : "cursor"
  }
  // Devin sets this variable for each hook; Claude Code does not.
  if (process.env.DEVIN_PROJECT_DIR) return "devin"
  // Claude Code sends no `timestamp`; VS Code's hook input always does.
  if (typeof payload.timestamp === "string") {
    return files.vscode.some(hasCaptureHook) ? null : "vscode"
  }
  return host
}

/**
 * The hosts that have the memory kit, in the repository and in the home
 * directory: a host with an active capture hook or with the memory
 * instructions file. When the repository is the home directory, a file
 * counts as a home file, as in the 0.2.0 repair.
 */
export function installedHosts(repoRoot: string, homeDir: string): ScopeHosts {
  const roots = { repo: repoRoot, user: homeDir }
  const files = CLIENTS.flatMap((host) =>
    (["repo", "user"] as const).flatMap((scope) => {
      const { hooks, instructions } = KIT_FILES[host]
      return [
        ...hooks[scope].map((parts) => ({
          host,
          scope,
          path: join(roots[scope], ...parts),
          present: hasCaptureHook,
        })),
        ...(instructions
          ? [
              {
                host,
                scope,
                path: join(roots[scope], ...instructions[scope]),
                present: existsSync,
              },
            ]
          : []),
      ]
    }),
  )
  const found = withoutHomeFiles(files).filter(({ path, present }) =>
    present(path),
  )
  const hosts = (scope: "repo" | "user") =>
    CLIENTS.filter((host) =>
      found.some((file) => file.host === host && file.scope === scope),
    )
  return { repo: hosts("repo"), user: hosts("user") }
}
