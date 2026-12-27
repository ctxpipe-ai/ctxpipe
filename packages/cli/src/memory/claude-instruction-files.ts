import { existsSync, readFileSync, realpathSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

import type { Client, Scope } from "../constants.js"
import { readJsonObject } from "../fs-operations.js"
import { isObject } from "../mcp/json.js"
import type { Operation } from "../mcp/mcp-operations.js"
import { relativePath, scopesFor } from "../mcp/paths.js"
import { promptConfirm } from "../prompts.js"
import { installedHosts } from "./harness.js"

/**
 * Claude Code reads AGENTS.md through its built-in plugin. By default it
 * skips AGENTS.md when the project has a CLAUDE.md or CLAUDE.local.md, and
 * only a user, `--settings` or managed settings file can change that, never a
 * project file (https://code.claude.com/docs/en/memory#choose-which-instruction-files-load).
 * Claude Code 2.1.285 and later reads the entry under the plugin ID of that
 * page or under its older ID, `agents-md@builtin`. In a repository, the
 * memory pointer is only in AGENTS.md (ADR-024, CTX-2224).
 */
const PLUGIN_ID = "cc-plugin-agents-md@builtin"
const LOAD_CLAUDE_MD_AND_AGENTS_MD = "claude-md-and-agents-md"

function userSettingsPath(homeDir: string): string {
  return join(homeDir, ".claude", "settings.json")
}

/** Whether the user settings set `instructionFiles`, under either plugin ID. */
function userSetsInstructionFiles(homeDir: string): boolean {
  const plugins = readJsonObject(userSettingsPath(homeDir)).pluginConfigs
  if (!isObject(plugins)) return false
  return [PLUGIN_ID, "agents-md@builtin"].some((id) => {
    const plugin = plugins[id]
    const options = isObject(plugin) ? plugin.options : undefined
    return isObject(options) && options.instructionFiles !== undefined
  })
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
    userSetsInstructionFiles(homeDir)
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
  const path = userSettingsPath(homeDir)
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
              options: {
                ...options,
                instructionFiles: LOAD_CLAUDE_MD_AND_AGENTS_MD,
              },
            },
          },
        }
      },
    },
  ]
}

/**
 * Whether Claude Code can skip the AGENTS.md of the repository: the
 * repository has an AGENTS.md, and a CLAUDE.md, `.claude/CLAUDE.md` or
 * CLAUDE.local.md, and no such file is that AGENTS.md (a link to it) or
 * imports it. An import resolves from the folder of its file.
 */
function claudeCanSkipAgentsMd(repoRoot: string): boolean {
  const agentsMd = join(repoRoot, "AGENTS.md")
  if (!existsSync(agentsMd)) return false
  const claudeFiles = [
    "CLAUDE.md",
    join(".claude", "CLAUDE.md"),
    "CLAUDE.local.md",
  ]
    .map((path) => join(repoRoot, path))
    .filter((path) => existsSync(path))
  return (
    claudeFiles.length > 0 &&
    !claudeFiles.some(
      (path) =>
        realpathSync(path) === realpathSync(agentsMd) ||
        // Claude Code imports an `@path` anywhere in the text, but not in a
        // code block or a code span.
        [
          ...readFileSync(path, "utf8")
            .replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, "")
            .replace(/`[^`\n]*`/g, "")
            .matchAll(/(?:^|\s)@([^\s`]+)/g),
        ].some(
          ([, target]) => resolve(dirname(path), target ?? "") === agentsMd,
        ),
    )
  )
}

/**
 * Doctor: a repository with the memory kit for Claude Code, where Claude Code
 * can skip AGENTS.md, which holds the memory pointer. No check when that does
 * not apply.
 */
export function claudeAgentsMdCheck(
  repoRoot: string,
  homeDir: string,
  runner: string,
): Array<{ name: string; status: "ok" | "warn"; detail: string }> {
  const kit = installedHosts(repoRoot, homeDir)
  const claudeHasKit =
    kit.repo.includes("claude") || kit.user.includes("claude")
  if (!claudeHasKit || !claudeCanSkipAgentsMd(repoRoot)) return []
  return [
    userSetsInstructionFiles(homeDir)
      ? {
          name: "claude-agents-md",
          status: "ok",
          detail: "your user settings choose the instruction files",
        }
      : {
          name: "claude-agents-md",
          status: "warn",
          detail: `Claude Code skips AGENTS.md when the project has a CLAUDE.md — run \`${runner} memory init --agents claude --scope user\`, or set "instructionFiles": "${LOAD_CLAUDE_MD_AND_AGENTS_MD}" under pluginConfigs."${PLUGIN_ID}".options in ~/.claude/settings.json`,
        },
  ]
}
