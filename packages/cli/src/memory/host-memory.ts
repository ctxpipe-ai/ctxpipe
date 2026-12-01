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
  const flag = env.CLAUDE_CODE_DISABLE_AUTO_MEMORY
  if (flag === "1" || flag === "true") return false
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

/**
 * The `features.memories` setting of a Codex config, read only in two simple
 * forms (lead decision, CTX-1851): no `features` key or table at all, or one
 * `[features]` table with at most one plain `memories = true|false` line. Any
 * other form (an inline table, a dotted key, a comment on the key, a file
 * that is not valid TOML) is
 * "unread": init does not change it, and the user does the step.
 */
type CodexFeatures =
  | { form: "none" }
  | { form: "table"; header: number; end: number; memories?: boolean }
  | { form: "unread" }

function codexFeatures(lines: string[]): CodexFeatures {
  try {
    parse(lines.join("\n"))
  } catch {
    return { form: "unread" }
  }
  const mentions = lines.flatMap((line, i) =>
    /^\s*\[?\s*features\b/.test(line) ? [i] : [],
  )
  if (mentions.length === 0) return { form: "none" }
  const header = mentions[0] ?? -1
  if (mentions.length > 1 || !/^\[features\]\s*$/.test(lines[header] ?? "")) {
    return { form: "unread" }
  }
  const next = lines.findIndex((line, i) => i > header && /^\s*\[/.test(line))
  const end = next < 0 ? lines.length : next
  const keys = lines
    .slice(header + 1, end)
    .filter((line) => /^\s*memories\b/.test(line))
  if (keys.length === 0) return { form: "table", header, end }
  const value = /^memories = (true|false)\s*$/.exec(keys[0] ?? "")?.[1]
  if (keys.length > 1 || !value) return { form: "unread" }
  return { form: "table", header, end, memories: value === "true" }
}

function codexOffOperation(cwd: string): Operation | null {
  const path = resolve(cwd, ".codex", "config.toml")
  const features = codexFeatures((readText(path) ?? "").split("\n"))
  if (features.form === "table" && features.memories === false) return null
  if (
    features.form === "unread" ||
    (features.form === "table" && features.memories === true)
  ) {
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
    content: withCodexMemoriesOff,
  }
}

/** A Codex config text with `memories = false`, in one of the two simple forms; else the text as it is. */
function withCodexMemoriesOff(existing: string | null | undefined): string {
  const text = existing ?? ""
  const lines = text.split("\n")
  const features = codexFeatures(lines)
  if (features.form === "none") {
    const block = "[features]\nmemories = false\n"
    return text.trim() ? `${text.trimEnd()}\n\n${block}` : block
  }
  if (features.form !== "table" || features.memories !== undefined) return text
  // After the last line of the table, before the blank lines that end it.
  let last = features.header
  for (let i = features.header + 1; i < features.end; i++) {
    if (lines[i]?.trim()) last = i
  }
  lines.splice(last + 1, 0, "memories = false")
  return lines.join("\n")
}

function codexMemoriesSetting(
  text: string | null,
): boolean | undefined | "unread" {
  if (text === null) return undefined
  const features = codexFeatures(text.split("\n"))
  if (features.form === "unread") return "unread"
  return features.form === "table" ? features.memories : undefined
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
  const userText = readText(userPath)
  const project = codexMemoriesSetting(
    readText(join(repoRoot, ".codex", "config.toml")),
  )
  if (project === "unread") return { unread: true, fix: CODEX_STEP }
  const fix = `run \`${runner} memory init\`, or ${CODEX_STEP}`
  const trusted = userText !== null && codexTrusts(userText, repoRoot)
  if (trusted && project !== undefined) {
    return project ? { unread: false, fix } : null
  }
  const user = codexMemoriesSetting(userText)
  if (user === "unread") {
    return {
      unread: true,
      fix: `check memories under [features] in ${userPath}`,
    }
  }
  if (user !== true) return null
  return {
    unread: false,
    fix:
      project === false
        ? "your Codex config turns them on, and Codex reads .codex/config.toml only after you trust this project in Codex"
        : `your Codex config turns them on: ${fix}`,
  }
}

/** Whether a user Codex config trusts the project at `repoRoot` (`[projects."<path>"]` with `trust_level = "trusted"`). */
function codexTrusts(text: string, repoRoot: string): boolean {
  const paths = new Set([repoRoot])
  try {
    paths.add(realpathSync(repoRoot))
  } catch {
    // A missing folder has no other path.
  }
  let inProject = false
  for (const line of text.split("\n")) {
    const header = /^\s*\[\s*projects\.("(?:[^"\\]|\\.)*")\s*\]\s*$/.exec(line)
    if (header?.[1]) inProject = paths.has(JSON.parse(header[1]) as string)
    else if (/^\s*\[/.test(line)) inProject = false
    else if (inProject && /^\s*trust_level\s*=\s*"trusted"/.test(line)) {
      return true
    }
  }
  return false
}
