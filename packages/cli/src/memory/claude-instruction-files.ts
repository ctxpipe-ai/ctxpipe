import { readFileSync } from "node:fs"
import { join } from "node:path"

import type { Client, Scope } from "../constants.js"
import { readJsonObject } from "../fs-operations.js"
import { isObject } from "../mcp/json.js"
import type { Operation } from "../mcp/mcp-operations.js"
import { relativePath, scopesFor } from "../mcp/paths.js"
import { promptConfirm } from "../prompts.js"
import {
  MEMORY_INSTRUCTION_MARKER_END,
  MEMORY_INSTRUCTION_MARKER_START,
} from "./hooks.js"

/**
 * Claude Code reads AGENTS.md through its built-in plugin. By default it
 * skips AGENTS.md when the project has a CLAUDE.md or CLAUDE.local.md, and
 * only a user, `--settings` or managed settings file can change that, never a
 * project file (https://code.claude.com/docs/en/memory#choose-which-instruction-files-load).
 * Claude Code 2.1.285 and later reads the entry under the plugin ID of that
 * page or under its older ID. `.claude/rules/ai-memory.md` stays the path that
 * Claude Code always reads.
 */
const PLUGIN_ID = "cc-plugin-agents-md@builtin"
const OLDER_PLUGIN_ID = "agents-md@builtin"
const BOTH = "claude-md-and-agents-md"

/** The `instructionFiles` value of the user settings, under either plugin ID: undefined when it is not set. */
function userInstructionFiles(homeDir: string): unknown {
  const plugins = readJsonObject(
    join(homeDir, ".claude", "settings.json"),
  ).pluginConfigs
  if (!isObject(plugins)) return undefined
  for (const id of [PLUGIN_ID, OLDER_PLUGIN_ID]) {
    const plugin = plugins[id]
    const options = isObject(plugin) ? plugin.options : undefined
    if (isObject(options) && options.instructionFiles !== undefined) {
      return options.instructionFiles
    }
  }
  return undefined
}

/**
 * The step of init that makes Claude Code load AGENTS.md beside CLAUDE.md:
 * a change to the user settings, so only at user scope. A value that the user
 * set stays. The wizard asks first; `--keep-claude-instruction-files` skips it.
 */
export async function planClaudeInstructionFiles({
  interactive,
  keep,
  clients,
  scope,
  cwd,
  homeDir,
}: {
  interactive: boolean
  keep: boolean | undefined
  clients: Client[]
  scope: Scope
  cwd: string
  homeDir: string
}): Promise<Operation[]> {
  if (
    !clients.includes("claude") ||
    !scopesFor(scope).includes("user") ||
    userInstructionFiles(homeDir) !== undefined
  ) {
    return []
  }
  const skip =
    keep ??
    (interactive &&
      !(await promptConfirm(
        "Make Claude Code load AGENTS.md beside CLAUDE.md in each project (your user settings)?",
        true,
      )))
  if (skip) return []
  const path = join(homeDir, ".claude", "settings.json")
  return [
    {
      type: "write-json",
      path,
      description: `make Claude Code load AGENTS.md beside CLAUDE.md at ${relativePath(path, cwd)}`,
      content: (existing = {}) => {
        const plugins = isObject(existing.pluginConfigs)
          ? existing.pluginConfigs
          : {}
        const plugin = isObject(plugins[PLUGIN_ID]) ? plugins[PLUGIN_ID] : {}
        const options = isObject(plugin.options) ? plugin.options : {}
        return {
          ...existing,
          pluginConfigs: {
            ...plugins,
            [PLUGIN_ID]: {
              ...plugin,
              options: { ...options, instructionFiles: BOTH },
            },
          },
        }
      },
    },
  ]
}

/**
 * Whether the AGENTS.md of the repository holds text outside the block of
 * `memory init`. Claude Code gets that block from `.claude/rules/ai-memory.md`
 * too, so only other text depends on the setting.
 */
function reliesOnAgentsMd(repoRoot: string): boolean {
  let text: string
  try {
    text = readFileSync(join(repoRoot, "AGENTS.md"), "utf8")
  } catch {
    return false
  }
  const start = text.indexOf(MEMORY_INSTRUCTION_MARKER_START)
  const end = text.indexOf(MEMORY_INSTRUCTION_MARKER_END)
  const outside =
    start >= 0 && end > start
      ? text.slice(0, start) +
        text.slice(end + MEMORY_INSTRUCTION_MARKER_END.length)
      : text
  return outside.trim().length > 0
}

/**
 * Doctor: a repository whose AGENTS.md holds its own instructions and that
 * has the memory kit for Claude Code, where the user settings do not set
 * `instructionFiles`. Null when that does not apply. Only the settings key:
 * the CLI does not copy the rule of Claude Code about which file blocks
 * AGENTS.md.
 */
export function claudeAgentsMdCheck(
  repoRoot: string,
  homeDir: string,
  claudeHasKit: boolean,
): { name: string; status: "ok" | "warn"; detail: string } | null {
  if (!claudeHasKit || !reliesOnAgentsMd(repoRoot)) return null
  return userInstructionFiles(homeDir) === undefined
    ? {
        name: "claude-agents-md",
        status: "warn",
        detail: `Claude Code skips AGENTS.md when a CLAUDE.md is near — set "instructionFiles": "${BOTH}" under pluginConfigs."${PLUGIN_ID}".options in ~/.claude/settings.json (or run memory init with --scope user)`,
      }
    : {
        name: "claude-agents-md",
        status: "ok",
        detail: "your user settings choose the instruction files",
      }
}
