import { readFileSync, realpathSync } from "node:fs"
import { join, resolve } from "node:path"

import type { Client, Scope } from "../constants.js"
import { isObject } from "../mcp/json.js"
import type { Operation } from "../mcp/mcp-operations.js"
import { relativePath, scopesFor } from "../mcp/paths.js"
import { promptConfirm } from "../prompts.js"

type HostMemory = {
  label: string
  /** "is" or "are", to agree with the label. */
  verb: string
  /** The folder of the host's config in a repository: a repository with it uses the host. */
  folder: string
  /** The operation that turns the memory off in the repository at `cwd`. */
  offOperation: (cwd: string) => Operation
  /** What to do when the memory is on in the repository, or null when it is off. */
  fixWhenOn: (
    repoRoot: string,
    homeDir: string,
    env: NodeJS.ProcessEnv,
  ) => string | null
}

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
    fixWhenOn: (repoRoot, homeDir, env) =>
      claudeMemoryIsOn(repoRoot, homeDir, env)
        ? 'run `npx ctxpipe memory init`, or set "autoMemoryEnabled": false in .claude/settings.json'
        : null,
  },
  codex: {
    label: "Codex memories",
    verb: "are",
    folder: ".codex",
    offOperation(cwd) {
      const path = resolve(cwd, ".codex", "config.toml")
      return {
        type: "write-text",
        path,
        description: `turn off Codex memories at ${relativePath(path, cwd)}`,
        content: withCodexMemoriesOff,
      }
    },
    fixWhenOn: codexMemoryFix,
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
      : hosts.map((host) => HOST_MEMORY[host].offOperation(cwd)),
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
 * Codex takes the project config before the user config, but it reads the
 * project config only in a project that the user trusts. Memories are off by
 * default.
 */
function codexMemoryFix(
  repoRoot: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
): string | null {
  const userText = readText(
    join(env.CODEX_HOME || join(homeDir, ".codex"), "config.toml"),
  )
  const user = userText === null ? undefined : codexMemoriesSetting(userText)
  const projectText = readText(join(repoRoot, ".codex", "config.toml"))
  const project =
    projectText === null ? undefined : codexMemoriesSetting(projectText)
  const trusted = userText !== null && codexTrusts(userText, repoRoot)
  const fix =
    "run `npx ctxpipe memory init`, or set memories = false under [features] in .codex/config.toml"
  if (trusted && project !== undefined) return project ? fix : null
  if (user !== true) return null
  return project === false
    ? "your Codex config turns them on, and Codex reads .codex/config.toml only after you trust this project in Codex"
    : `your Codex config turns them on: ${fix}`
}

/** A table of a TOML text: its name ("" for the root), its header line (-1 for the root), and its end. */
type TomlTable = { name: string; start: number; end: number }

function tomlTables(lines: string[]): TomlTable[] {
  const tables: TomlTable[] = [{ name: "", start: -1, end: lines.length }]
  lines.forEach((line, i) => {
    const name = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/.exec(line)?.[1]
    if (!name) return
    const last = tables[tables.length - 1]
    if (last) last.end = i
    tables.push({ name, start: i, end: lines.length })
  })
  return tables
}

/** The line of a key in a table, or -1. `key` is a regular expression source. */
function keyLine(lines: string[], table: TomlTable, key: string): number {
  const pattern = new RegExp(`^\\s*${key}\\s*=`)
  for (let i = table.start + 1; i < table.end; i++) {
    if (pattern.test(lines[i] ?? "")) return i
  }
  return -1
}

/** A `memories` key of an inline table, after its `{` or a `,`. */
const INLINE_MEMORIES = /([{,]\s*)memories\s*=\s*(true|false)\b/

/**
 * A `features = { … }` line split after the end of its inline table, so that
 * a comment after the table stays out of the edit. Strings may hold braces.
 */
function splitInlineTable(line: string): [string, string] {
  let depth = 0
  let quote: string | null = null
  for (let i = line.indexOf("{"); i >= 0 && i < line.length; i++) {
    const char = line[i]
    if (quote) {
      if (char === "\\" && quote === '"') i++
      else if (char === quote) quote = null
    } else if (char === '"' || char === "'") quote = char
    else if (char === "{" || char === "[") depth++
    else if ((char === "}" || char === "]") && --depth === 0) {
      return [line.slice(0, i + 1), line.slice(i + 1)]
    }
  }
  return [line, ""]
}

/**
 * The root `features.memories` of a Codex config text, in any of its TOML
 * forms (a dotted key, an inline table, or a `[features]` table), or
 * undefined when it is not set. A profile's own features do not count.
 */
function codexMemoriesSetting(text: string): boolean | undefined {
  const lines = text.split("\n")
  const tables = tomlTables(lines)
  const root = tables[0] as TomlTable
  const value = (line: string | undefined, pattern: RegExp) => {
    const match = line === undefined ? null : pattern.exec(line)
    return match ? match[1] === "true" : undefined
  }
  const dotted = keyLine(lines, root, "features\\.memories")
  if (dotted >= 0) return value(lines[dotted], /=\s*(true|false)\b/)
  const inline = keyLine(lines, root, "features")
  if (inline >= 0) {
    const match = INLINE_MEMORIES.exec(splitInlineTable(lines[inline] ?? "")[0])
    return match ? match[2] === "true" : undefined
  }
  const table = tables.find((t) => t.name === "features")
  if (!table) return undefined
  return value(lines[keyLine(lines, table, "memories")], /=\s*(true|false)\b/)
}

/** A Codex config text with the root `features.memories` set to false, in the form that the text already uses. */
function withCodexMemoriesOff(existing: string | null | undefined): string {
  const text = existing ?? ""
  const lines = text.split("\n")
  const tables = tomlTables(lines)
  const root = tables[0] as TomlTable
  const dotted = keyLine(lines, root, "features\\.memories")
  if (dotted >= 0) {
    lines[dotted] = "features.memories = false"
    return lines.join("\n")
  }
  const inline = keyLine(lines, root, "features")
  if (inline >= 0) {
    const [table, rest] = splitInlineTable(lines[inline] ?? "")
    lines[inline] = `${
      INLINE_MEMORIES.test(table)
        ? table.replace(INLINE_MEMORIES, "$1memories = false")
        : /\{\s*\}/.test(table)
          ? table.replace(/\{\s*\}/, "{ memories = false }")
          : table.replace(/\{\s*/, "{ memories = false, ")
    }${rest}`
    return lines.join("\n")
  }
  const table = tables.find((t) => t.name === "features")
  if (table) {
    const key = keyLine(lines, table, "memories")
    if (key >= 0) {
      lines[key] = "memories = false"
      return lines.join("\n")
    }
    // After the last key of the table, before the blank lines that end it.
    let last = table.start
    for (let i = table.start + 1; i < table.end; i++) {
      if (lines[i]?.trim()) last = i
    }
    lines.splice(last + 1, 0, "memories = false")
    return lines.join("\n")
  }
  // Other dotted `features.*` keys at the root: a `[features]` table would define the table again.
  let lastDotted = -1
  for (let i = 0; i < root.end; i++) {
    if (/^\s*features\./.test(lines[i] ?? "")) lastDotted = i
  }
  if (lastDotted >= 0) {
    lines.splice(lastDotted + 1, 0, "features.memories = false")
    return lines.join("\n")
  }
  const block = "[features]\nmemories = false\n"
  return text.trim() ? `${text.trimEnd()}\n\n${block}` : block
}

/** Whether a user Codex config trusts the project at `repoRoot` (`[projects."<path>"] trust_level = "trusted"`). */
function codexTrusts(text: string, repoRoot: string): boolean {
  const lines = text.split("\n")
  const paths = new Set([repoRoot])
  try {
    paths.add(realpathSync(repoRoot))
  } catch {
    // A missing folder has no other path.
  }
  return tomlTables(lines).some((table) => {
    const quoted = /^projects\.("(?:[^"\\]|\\.)*")$/.exec(table.name)?.[1]
    if (!quoted || !paths.has(JSON.parse(quoted) as string)) return false
    const key = keyLine(lines, table, "trust_level")
    return key >= 0 && /=\s*"trusted"/.test(lines[key] ?? "")
  })
}
