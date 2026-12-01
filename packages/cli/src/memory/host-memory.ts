import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"

import type { Client, Scope } from "../constants.js"
import { isObject } from "../mcp/json.js"
import type { Operation, OperationContext } from "../mcp/mcp-operations.js"
import { relativePath, scopesFor } from "../mcp/paths.js"
import { promptConfirm } from "../prompts.js"

/**
 * The hosts that keep their own memory beside `.ai/memory`: Claude Code auto
 * memory (`autoMemoryEnabled`, https://code.claude.com/docs/en/memory) and
 * Codex memories (`[features] memories`, off by default,
 * https://learn.chatgpt.com/docs/config-file/config-reference).
 */
export const HOST_MEMORY_LABELS = {
  claude: "Claude Code auto memory",
  codex: "Codex memories",
} as const satisfies Partial<Record<Client, string>>

type MemoryHost = keyof typeof HOST_MEMORY_LABELS

export function hostsWithOwnMemory(clients: readonly Client[]): MemoryHost[] {
  return clients.filter((c): c is MemoryHost => c in HOST_MEMORY_LABELS)
}

const FEATURES_HEADER = /^\s*\[\s*features\s*\]\s*(#.*)?$/
const TABLE_HEADER = /^\s*\[/
const MEMORIES_KEY = /^\s*memories\s*=/
const DOTTED_MEMORIES_KEY = /^\s*features\.memories\s*=/

/** The `[features]` table of a TOML text: its header line and its end (exclusive). */
function featuresTable(lines: string[]): { start: number; end: number } | null {
  const start = lines.findIndex((line) => FEATURES_HEADER.test(line))
  if (start < 0) return null
  const next = lines.findIndex(
    (line, i) => i > start && TABLE_HEADER.test(line),
  )
  return { start, end: next < 0 ? lines.length : next }
}

/** `features.memories` of a Codex config text, or undefined when it is not set. */
export function codexMemoriesSetting(text: string): boolean | undefined {
  const lines = text.split("\n")
  const firstTable = lines.findIndex((line) => TABLE_HEADER.test(line))
  const topLevel = firstTable < 0 ? lines : lines.slice(0, firstTable)
  const table = featuresTable(lines)
  const keyLine =
    topLevel.find((line) => DOTTED_MEMORIES_KEY.test(line)) ??
    (table
      ? lines
          .slice(table.start + 1, table.end)
          .find((line) => MEMORIES_KEY.test(line))
      : undefined)
  const value = keyLine ? /=\s*(true|false)\b/.exec(keyLine)?.[1] : undefined
  return value === undefined ? undefined : value === "true"
}

/** A Codex config text with `memories = false` in its `[features]` table. */
function withCodexMemoriesOff(existing: string | null | undefined): string {
  const text = existing ?? ""
  const lines = text.split("\n")
  const dotted = lines.findIndex((line) => DOTTED_MEMORIES_KEY.test(line))
  if (dotted >= 0) {
    lines[dotted] = "features.memories = false"
    return lines.join("\n")
  }
  const table = featuresTable(lines)
  if (!table) {
    const block = "[features]\nmemories = false\n"
    return text.trim() ? `${text.trimEnd()}\n\n${block}` : block
  }
  const body = lines.slice(table.start + 1, table.end)
  const key = body.findIndex((line) => MEMORIES_KEY.test(line))
  if (key >= 0) {
    lines[table.start + 1 + key] = "memories = false"
    return lines.join("\n")
  }
  // After the last key of the table, before the blank lines that end it.
  let last = table.start
  body.forEach((line, i) => {
    if (line.trim()) last = table.start + 1 + i
  })
  lines.splice(last + 1, 0, "memories = false")
  return lines.join("\n")
}

/**
 * Turn off the hosts' own memory in the repository, so that `.ai/memory` is
 * its one agent memory. Only repository files change: a home file would turn
 * the memory off in every other project of the user too.
 */
function buildHostMemoryOffOperations({
  clients,
  scope,
  context,
}: {
  clients: Client[]
  scope: Scope
  context: OperationContext
}): Operation[] {
  if (!scopesFor(scope).includes("repo")) return []
  return hostsWithOwnMemory(clients).map((host): Operation => {
    if (host === "claude") {
      const path = resolve(context.cwd, ".claude", "settings.json")
      return {
        type: "write-json",
        path,
        description: `turn off ${HOST_MEMORY_LABELS.claude} at ${relativePath(path, context.cwd)}`,
        content: (existing = {}) => ({ ...existing, autoMemoryEnabled: false }),
      }
    }
    const path = resolve(context.cwd, ".codex", "config.toml")
    return {
      type: "write-text",
      path,
      description: `turn off ${HOST_MEMORY_LABELS.codex} at ${relativePath(path, context.cwd)}`,
      content: withCodexMemoriesOff,
    }
  })
}

/**
 * The host memory part of init: the off operations and a summary line. When
 * the user gave no flag, the wizard asks; without a wizard, init turns the
 * memory off. `--keep-host-memory` keeps it on.
 */
export async function planHostMemory({
  interactive,
  keepHostMemory,
  clients,
  scope,
  context,
}: {
  interactive: boolean
  keepHostMemory: boolean | undefined
  clients: Client[]
  scope: Scope
  context: OperationContext
}): Promise<{ operations: Operation[]; summary: string[] }> {
  const hosts = scopesFor(scope).includes("repo")
    ? hostsWithOwnMemory(clients)
    : []
  if (hosts.length === 0) return { operations: [], summary: [] }
  const labels = hosts.map((host) => HOST_MEMORY_LABELS[host]).join(" and ")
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
      : buildHostMemoryOffOperations({ clients, scope, context }),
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
 * Whether the host's own memory is on in this repository: the first setting
 * in the host's order wins, else the host's default. Claude Code: the
 * environment, `.claude/settings.local.json`, `.claude/settings.json`, user
 * settings; on by default. Codex: the project config (Codex reads it only in
 * a trusted project), the user config; off by default.
 */
export function hostMemoryIsOn(
  host: MemoryHost,
  repoRoot: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
): boolean {
  if (host === "claude") {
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
  const userDir = env.CODEX_HOME || join(homeDir, ".codex")
  for (const path of [
    join(repoRoot, ".codex", "config.toml"),
    join(userDir, "config.toml"),
  ]) {
    const text = readText(path)
    const value = text === null ? undefined : codexMemoriesSetting(text)
    if (value !== undefined) return value
  }
  return false
}
