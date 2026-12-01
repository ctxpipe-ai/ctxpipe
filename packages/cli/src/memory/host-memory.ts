import { readFileSync, realpathSync } from "node:fs"
import { join, resolve } from "node:path"

import { parse } from "smol-toml"

import type { Client, Scope } from "../constants.js"
import { isObject } from "../mcp/json.js"
import type { Operation } from "../mcp/mcp-operations.js"
import { relativePath, scopesFor } from "../mcp/paths.js"
import { promptConfirm } from "../prompts.js"

/** The state of a host's memory in a repository, with what to do: null when it is off. */
type MemoryState = { unread: boolean; fix: string } | null

type HostMemory = {
  label: string
  /** "is" or "are", to agree with the label. */
  verb: string
  /** The folder of the host's config in a repository: a repository with it uses the host. */
  folder: string
  /** The operation that turns the memory off in the repository at `cwd`, or null when it is off. */
  offOperation: (cwd: string) => Operation | null
  /** `runner` is the command that runs the CLI in this repository. */
  state: (
    repoRoot: string,
    homeDir: string,
    env: NodeJS.ProcessEnv,
    runner: string,
  ) => MemoryState
}

const CODEX_STEP =
  "set `memories = false` under `[features]` in .codex/config.toml"

/**
 * The hosts that keep their own memory beside `.ai/memory`: Claude Code auto
 * memory (`autoMemoryEnabled`, https://code.claude.com/docs/en/memory) and
 * Codex memories (`[features] memories`, off by default,
 * https://learn.chatgpt.com/docs/config-file/config-reference).
 */
export const HOST_MEMORY = {
  claude: {
    label: "Claude Code auto memory",
    verb: "is",
    folder: ".claude",
    offOperation(cwd) {
      const path = resolve(cwd, ".claude", "settings.json")
      return {
        type: "write-json",
        path,
        description: `turn off Claude Code auto memory at ${relativePath(path, cwd)}`,
        content: (existing = {}) => ({ ...existing, autoMemoryEnabled: false }),
      }
    },
    state: (repoRoot, homeDir, env, runner) =>
      claudeMemoryIsOn(repoRoot, homeDir, env)
        ? {
            unread: false,
            fix: `run \`${runner} memory init\`, or set "autoMemoryEnabled": false in .claude/settings.json`,
          }
        : null,
  },
  codex: {
    label: "Codex memories",
    verb: "are",
    folder: ".codex",
    offOperation: codexOffOperation,
    state: codexMemoryState,
  },
} as const satisfies Partial<Record<Client, HostMemory>>

export type MemoryHost = keyof typeof HOST_MEMORY

function hostsWithOwnMemory(clients: readonly Client[]): MemoryHost[] {
  return clients.filter((c): c is MemoryHost => c in HOST_MEMORY)
}

/**
 * The host memory part of init: the off operations and a summary line. They
 * change only repository files: a home file would turn the memory off in each
 * other project of the user too. When the user gave no flag, the wizard asks;
 * without a wizard, init turns the memory off. `--keep-host-memory` keeps it.
 */
export async function planHostMemory({
  interactive,
  keepHostMemory,
  clients,
  scope,
  cwd,
}: {
  interactive: boolean
  keepHostMemory: boolean | undefined
  clients: Client[]
  scope: Scope
  cwd: string
}): Promise<{ operations: Operation[]; summary: string[] }> {
  const hosts = scopesFor(scope).includes("repo")
    ? hostsWithOwnMemory(clients)
    : []
  if (hosts.length === 0) return { operations: [], summary: [] }
  const labels = hosts.map((host) => HOST_MEMORY[host].label).join(" and ")
  const keep =
    keepHostMemory ??
    (interactive &&
      !(await promptConfirm(
        `Turn off ${labels} in this repo, so that .ai/memory is the one agent memory?`,
        true,
      )))
  return {
    operations: keep
      ? []
      : hosts.flatMap((host) => HOST_MEMORY[host].offOperation(cwd) ?? []),
    summary: [`${labels} ${keep ? "kept on" : "off in this repo"}`],
  }
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return null
  }
}

function claudeSetting(path: string): boolean | undefined {
  const text = readText(path)
  if (text === null) return undefined
  try {
    const parsed: unknown = JSON.parse(text)
    if (isObject(parsed) && typeof parsed.autoMemoryEnabled === "boolean") {
      return parsed.autoMemoryEnabled
    }
  } catch {
    // Claude Code cannot read a file that does not parse either.
  }
  return undefined
}

/**
 * Claude Code takes the first setting in its order: the environment,
 * `.claude/settings.local.json`, `.claude/settings.json`, then the user
 * settings. Auto memory is on by default.
 */
function claudeMemoryIsOn(
  repoRoot: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
): boolean {
  // The documented value is 1 (https://code.claude.com/docs/en/memory).
  if (env.CLAUDE_CODE_DISABLE_AUTO_MEMORY === "1") return false
  const userDir = env.CLAUDE_CONFIG_DIR || join(homeDir, ".claude")
  for (const path of [
    join(repoRoot, ".claude", "settings.local.json"),
    join(repoRoot, ".claude", "settings.json"),
    join(userDir, "settings.json"),
  ]) {
    const value = claudeSetting(path)
    if (value !== undefined) return value
  }
  return true
}

/** A parsed TOML config; null when the file is missing; "unread" when it is not valid TOML. */
type TomlConfig = Record<string, unknown> | null | "unread"

function readToml(path: string): TomlConfig {
  const text = readText(path)
  if (text === null) return null
  try {
    return parse(text)
  } catch {
    return "unread"
  }
}

/** The root `features.memories` of a parsed Codex config: "unread" when it is not a boolean. */
function codexMemories(
  config: Record<string, unknown>,
): boolean | undefined | "unread" {
  const features = config.features
  if (features === undefined) return undefined
  if (!isObject(features)) return "unread"
  const memories = features.memories
  if (memories === undefined) return undefined
  return typeof memories === "boolean" ? memories : "unread"
}

/**
 * Turn Codex memories off. init reads the config with a TOML parser, but it
 * writes only in two simple forms (lead decision, CTX-1851): no `features`
 * table (append one), or a `[features]` header table with no `memories` key
 * (add the key). In each other form (an inline table, dotted keys, a
 * `memories` value, a file that is not valid TOML), init changes nothing and
 * names the step for the user.
 */
function codexOffOperation(cwd: string): Operation | null {
  const path = resolve(cwd, ".codex", "config.toml")
  const config = readToml(path)
  const memories =
    config && config !== "unread" ? codexMemories(config) : undefined
  if (memories === false) return null
  if (config === "unread" || withCodexMemoriesOff(readText(path)) === null) {
    return {
      type: "manual",
      description: `turn off Codex memories by hand: ${CODEX_STEP}`,
      detail: `memory init changes only a simple [features] table: ${CODEX_STEP}.`,
    }
  }
  return {
    type: "write-text",
    path,
    description: `turn off Codex memories at ${relativePath(path, cwd)}`,
    content: (existing) => withCodexMemoriesOff(existing) ?? existing ?? "",
  }
}

/** A Codex config text with `memories = false` in one of the two simple forms, or null for any other form. */
function withCodexMemoriesOff(
  existing: string | null | undefined,
): string | null {
  const text = existing ?? ""
  let config: Record<string, unknown>
  try {
    config = parse(text)
  } catch {
    return null
  }
  if (config.features === undefined) {
    const block = "[features]\nmemories = false\n"
    return text.trim() ? `${text.trimEnd()}\n\n${block}` : block
  }
  const lines = text.split("\n")
  const header = lines.findIndex((line) => /^\[features\]\s*$/.test(line))
  if (header < 0 || codexMemories(config) !== undefined) return null
  // After the last line of the table, before the blank lines that end it.
  let last = header
  for (
    let i = header + 1;
    i < lines.length && !/^\s*\[/.test(lines[i] ?? "");
    i++
  ) {
    if (lines[i]?.trim()) last = i
  }
  lines.splice(last + 1, 0, "memories = false")
  return lines.join("\n")
}

/**
 * Codex takes the project config before the user config, but it reads the
 * project config only in a project that the user trusts. Memories are off by
 * default.
 */
function codexMemoryState(
  repoRoot: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  runner: string,
): MemoryState {
  const userPath = join(
    env.CODEX_HOME || join(homeDir, ".codex"),
    "config.toml",
  )
  const user = readToml(userPath)
  const projectConfig = readToml(join(repoRoot, ".codex", "config.toml"))
  const project =
    projectConfig === "unread"
      ? "unread"
      : projectConfig
        ? codexMemories(projectConfig)
        : undefined
  if (project === "unread") return { unread: true, fix: CODEX_STEP }
  const fix = `run \`${runner} memory init\`, or ${CODEX_STEP}`
  const userMemories =
    user === "unread" ? "unread" : user ? codexMemories(user) : undefined
  const trusted =
    user !== null && user !== "unread" && codexTrusts(user, repoRoot)
  if (trusted && project !== undefined) {
    return project ? { unread: false, fix } : null
  }
  if (userMemories === "unread") {
    return {
      unread: true,
      fix: `check memories under [features] in ${userPath}`,
    }
  }
  if (userMemories !== true) return null
  return {
    unread: false,
    fix:
      project === false
        ? "your Codex config turns them on, and Codex reads .codex/config.toml only after you trust this project in Codex"
        : `your Codex config turns them on: ${fix}`,
  }
}

/** Whether a parsed user Codex config trusts the project at `repoRoot` (`projects."<path>".trust_level = "trusted"`). */
function codexTrusts(
  config: Record<string, unknown>,
  repoRoot: string,
): boolean {
  const projects = config.projects
  if (!isObject(projects)) return false
  const paths = [repoRoot]
  try {
    paths.push(realpathSync(repoRoot))
  } catch {
    // A missing folder has no other path.
  }
  return paths.some((path) => {
    const project = projects[path]
    return isObject(project) && project.trust_level === "trusted"
  })
}
