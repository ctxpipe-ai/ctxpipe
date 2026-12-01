import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"

import { parse } from "smol-toml"

import type { Client, Scope } from "../constants.js"
import { isObject } from "../mcp/json.js"
import type { Operation } from "../mcp/mcp-operations.js"
import { relativePath, scopesFor } from "../mcp/paths.js"
import { promptConfirm } from "../prompts.js"

/** The setting in the committed config of a repository: true, false, undefined (not set), or "unread". */
export type CommittedSetting = boolean | undefined | "unread"

type HostMemory = {
  label: string
  /** "is" or "are", to agree with the label. */
  verb: string
  /** The folder of the host's config in a repository: a repository with it uses the host. */
  folder: string
  /** The committed file that holds the setting. */
  file: string
  /** The step that turns the memory off by hand. */
  step: string
  /**
   * The operation that turns the memory off in the settings under `root` (the
   * repository, or the home directory), or null when it is off. `cwd` is for
   * the path in the description.
   */
  offOperation: (root: string, cwd: string) => Operation | null
  /**
   * The setting in the config under `root`: the committed config of a
   * repository, or the user config of the home directory.
   */
  committed: (root: string) => CommittedSetting
}

function codexStep(file: string): string {
  return `set \`memories = false\` under \`[features]\` in ${file}`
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
    file: ".claude/settings.json",
    step: 'set "autoMemoryEnabled": false in .claude/settings.json',
    offOperation(root, cwd) {
      const path = resolve(root, ".claude", "settings.json")
      // write-json reads a file that is not valid JSON as {}: do not write over it.
      if (HOST_MEMORY.claude.committed(root) === "unread") {
        return {
          type: "manual",
          description: `turn off Claude Code auto memory by hand: set "autoMemoryEnabled": false in ${relativePath(path, cwd)}`,
          detail: `memory init does not change a settings file that is not valid JSON: set "autoMemoryEnabled": false in ${relativePath(path, cwd)}.`,
        }
      }
      return {
        type: "write-json",
        path,
        description: `turn off Claude Code auto memory at ${relativePath(path, cwd)}`,
        content: (existing = {}) => ({ ...existing, autoMemoryEnabled: false }),
      }
    },
    committed(repoRoot) {
      const text = readText(join(repoRoot, ".claude", "settings.json"))
      if (text === null || text === "unread") return text ?? undefined
      try {
        const parsed: unknown = JSON.parse(text)
        if (!isObject(parsed)) return "unread"
        const value = parsed.autoMemoryEnabled
        if (value === undefined) return undefined
        return typeof value === "boolean" ? value : "unread"
      } catch {
        return "unread"
      }
    },
  },
  codex: {
    label: "Codex memories",
    verb: "are",
    folder: ".codex",
    file: ".codex/config.toml",
    step: codexStep(".codex/config.toml"),
    offOperation: codexOffOperation,
    committed: (repoRoot) => codexSetting(readCodexConfig(repoRoot)),
  },
} as const satisfies Partial<Record<Client, HostMemory>>

export type MemoryHost = keyof typeof HOST_MEMORY

function hostsWithOwnMemory(clients: readonly Client[]): MemoryHost[] {
  return clients.filter((c): c is MemoryHost => c in HOST_MEMORY)
}

/**
 * The host memory part of init: the off operations and a summary line. At
 * repository scope, they change the committed settings of the repository; it
 * reaches a checkout only when that checkout has the commit. At user scope,
 * they change the user settings, which reach each new session at once; a
 * value that the user set there stays. When the user gave no flag, the wizard
 * asks; without a wizard, init turns the memory off. `--keep-host-memory`
 * keeps it.
 */
export async function planHostMemory({
  interactive,
  keepHostMemory,
  clients,
  scope,
  cwd,
  homeDir,
}: {
  interactive: boolean
  keepHostMemory: boolean | undefined
  clients: Client[]
  scope: Scope
  cwd: string
  homeDir: string
}): Promise<{ operations: Operation[]; summary: string[] }> {
  const hosts = hostsWithOwnMemory(clients)
  const scopes = scopesFor(scope)
  const targets = [
    ...(scopes.includes("repo")
      ? hosts.map((host) => ({ host, root: cwd, where: "in this repo" }))
      : []),
    ...(scopes.includes("user")
      ? hosts
          // A value that the user set stays; a file that init cannot read gets the manual step.
          .filter(
            (host) => typeof HOST_MEMORY[host].committed(homeDir) !== "boolean",
          )
          .map((host) => ({
            host,
            root: homeDir,
            where: "in your user settings",
          }))
      : []),
  ]
  if (targets.length === 0) return { operations: [], summary: [] }
  const labels = [
    ...new Set(targets.map(({ host }) => HOST_MEMORY[host].label)),
  ].join(" and ")
  const places = [...new Set(targets.map(({ where }) => where))].join(" and ")
  const keep =
    keepHostMemory ??
    (interactive &&
      !(await promptConfirm(
        `Turn off ${labels} ${places}, so that .ai/memory is the one agent memory?`,
        true,
      )))
  if (keep) return { operations: [], summary: [`${labels} kept on`] }
  const planned = targets.map((target) => ({
    ...target,
    operation: HOST_MEMORY[target.host].offOperation(target.root, cwd),
  }))
  return {
    operations: planned.flatMap(({ operation }) => operation ?? []),
    // A manual step is not done yet: the plan lists it, and the summary does not claim it.
    summary: planned.map(({ host, operation, where }) =>
      operation?.type === "manual"
        ? `${HOST_MEMORY[host].label} not changed ${where}: turn them off by hand`
        : `${HOST_MEMORY[host].label} off ${where}`,
    ),
  }
}

/** The text of a file: null when it is missing, "unread" when it is there but cannot be read. */
function readText(path: string): string | null | "unread" {
  try {
    return readFileSync(path, "utf8")
  } catch (error) {
    return isObject(error) && error.code === "ENOENT" ? null : "unread"
  }
}

/** The Codex config of a repository: its text and parsed value, null when it is missing, "unread" when it cannot be read or parsed. */
type CodexConfig =
  | { text: string; config: Record<string, unknown> }
  | null
  | "unread"

function readCodexConfig(repoRoot: string): CodexConfig {
  const text = readText(join(repoRoot, ".codex", "config.toml"))
  if (text === null || text === "unread") return text
  try {
    return { text, config: parse(text) }
  } catch {
    return "unread"
  }
}

function codexSetting(toml: CodexConfig): CommittedSetting {
  if (toml === "unread") return "unread"
  return toml ? codexMemories(toml.config) : undefined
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
function codexOffOperation(root: string, cwd: string): Operation | null {
  const path = resolve(root, ".codex", "config.toml")
  const toml = readCodexConfig(root)
  if (codexSetting(toml) === false) return null
  if (
    toml === "unread" ||
    withCodexMemoriesOff(toml?.text ?? "", toml?.config ?? {}) === null
  ) {
    const step = codexStep(relativePath(path, cwd))
    return {
      type: "manual",
      description: `turn off Codex memories by hand: ${step}`,
      detail: `memory init changes only a simple [features] table: ${step}.`,
    }
  }
  return {
    type: "write-text",
    path,
    description: `turn off Codex memories at ${relativePath(path, cwd)}`,
    // The hooks step can change the file before this step: parse it again.
    content: (existing) => {
      const text = existing ?? ""
      try {
        return withCodexMemoriesOff(text, parse(text)) ?? text
      } catch {
        return text
      }
    },
  }
}

/** A Codex config text with `memories = false` in one of the two simple forms, or null for any other form. */
function withCodexMemoriesOff(
  text: string,
  config: Record<string, unknown>,
): string | null {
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
