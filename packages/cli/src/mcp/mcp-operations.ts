import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"

import type { Client, McpAuthMode, Scope } from "../constants.js"
import { CLIENTS, DEFAULT_BASE_URL, MCP_AUTH_MODES } from "../constants.js"
import { entryExists } from "../fs-operations.js"
import {
  storedCaptureScript,
  withCaptureRunner,
} from "../memory/capture-runner.js"
import { resolveRepoRoot } from "../memory/paths.js"
import {
  AI_MEMORY_RULE_BODY,
  DECISIONS_INDEX_SEED,
  GLOSSARY_SEED,
  LESSONS_SEED,
  MEMORY_INDEX_SEED,
  MEMORY_README_SEED,
  MEMORY_RULE_PATH,
  MEMORY_INDEX_SEED_0_3,
  MEMORY_README_SEED_0_3,
  MEMORY_README_SEED_0_5,
  mergeGitignoreForMemory,
  SESSIONS_INDEX_SEED_0_3,
  PRDS_INDEX_SEED,
  PRODUCT_CONTEXT_SEED,
  SESSIONS_INDEX_SEED,
  SKILL_CAPTURE_ADR,
  SKILL_CAPTURE_DECISION,
  SKILL_CAPTURE_GLOSSARY,
  SKILL_CAPTURE_LESSON,
  SKILL_MEMORY_SEARCH,
} from "../memory/seed.js"
import type { JsonObject } from "./json.js"
import { isObject } from "./json.js"
import { mcpUrl, normalizeBaseUrl, relativePath, scopesFor } from "./paths.js"

export type WriteJsonOperation = {
  type: "write-json"
  path: string
  description: string
  /**
   * The repository root. The step follows no symlink below it: at apply time,
   * a write with a link on its path fails, a write replaces the file itself,
   * and a removal with a link on its path does nothing.
   */
  noLinkIn?: string
  content: (existing?: JsonObject) => JsonObject
}

type RunOperation = {
  type: "run"
  command: string[]
  description: string
  /** Variables that replace the inherited ones for this command (for example a trusted PATH). */
  env?: Record<string, string>
}

type ManualOperation = {
  type: "manual"
  description: string
  detail: string
}

export type WriteTextOperation = {
  type: "write-text"
  path: string
  description: string
  /** If true, never overwrite an existing file. */
  skipIfExists?: boolean
  /** A new file is a program that the host runs (a Cline hook). */
  executable?: boolean
  /**
   * Only a new file: the write creates the file and fails on any entry of
   * that name, also a link. A file that appears first stays.
   */
  createOnly?: boolean
  /**
   * The repository root. The step follows no symlink below it: at apply time,
   * a write with a link on its path fails, a write replaces the file itself,
   * and a removal with a link on its path does nothing.
   */
  noLinkIn?: string
  content: (existing?: string | null) => string
}

type MkdirOperation = {
  type: "mkdir"
  path: string
  description: string
}

type RemovePathOperation = {
  type: "remove-path"
  path: string
  description: string
  /** Checked as the removal runs; false leaves the path. */
  onlyIf?: () => boolean
  /**
   * With `noLinkIn`, in place of `onlyIf`: checked on the text of the file
   * that the removal reads in its held folder; false leaves the file.
   */
  onlyIfText?: (text: string) => boolean
  /**
   * The repository root. The step follows no symlink below it: at apply time,
   * a write with a link on its path fails, a write replaces the file itself,
   * and a removal with a link on its path does nothing.
   */
  noLinkIn?: string
}

/** A relative symlink at `path` that points to `target`. */
type SymlinkOperation = {
  type: "symlink"
  path: string
  target: string
  description: string
}

export type Operation =
  | SymlinkOperation
  | WriteJsonOperation
  | RunOperation
  | ManualOperation
  | WriteTextOperation
  | MkdirOperation
  | RemovePathOperation

export type OperationContext = {
  cwd: string
  homeDir: string
  commandExists: (command: string) => boolean
  /** The capture script of the repository, or null for `npx -y ctxpipe`. */
  captureScript: string | null
}

export function createOperationContext(
  overrides: Partial<OperationContext> = {},
): OperationContext {
  const resolvedCwd = resolveRepoRoot(overrides.cwd ?? process.cwd())
  return {
    homeDir: homedir(),
    commandExists: () => false,
    captureScript: storedCaptureScript(resolvedCwd),
    ...overrides,
    cwd: resolvedCwd,
  }
}

function minimalRepoConfigFields({
  org,
  baseUrl,
  captureScript,
  existing = {},
}: {
  org?: string | null
  baseUrl: string
  captureScript: string | null
  existing?: JsonObject
}): JsonObject {
  const next: JsonObject = {}
  const orgSlug =
    org ?? (typeof existing.orgSlug === "string" ? existing.orgSlug : undefined)
  if (orgSlug) next.orgSlug = orgSlug

  const urlSource =
    normalizeBaseUrl(baseUrl) !== DEFAULT_BASE_URL
      ? baseUrl
      : typeof existing.baseUrl === "string"
        ? existing.baseUrl
        : baseUrl
  const normalized = normalizeBaseUrl(urlSource)
  if (normalized !== DEFAULT_BASE_URL) {
    next.baseUrl = normalized
  }
  if (captureScript) next.memoryCaptureScript = captureScript
  return next
}

export function buildCtxpipeConfigOperation({
  baseUrl,
  org,
  context = createOperationContext(),
}: {
  baseUrl: string
  org: string
  context?: OperationContext
}): WriteJsonOperation {
  const configPath = resolve(context.cwd, ".ctxpipe", "config.json")
  return {
    type: "write-json",
    path: configPath,
    description: `write repo ctxpipe config at ${relativePath(configPath, context.cwd)}`,
    content() {
      return minimalRepoConfigFields({
        org,
        baseUrl,
        captureScript: context.captureScript,
      })
    },
  }
}

/** Memory-only init: records org/baseUrl when org is known; preserves existing org on re-run. */
export function buildMemoryConfigOperation({
  org,
  baseUrl,
  context = createOperationContext(),
}: {
  org?: string | null
  baseUrl: string
  context?: OperationContext
}): WriteJsonOperation {
  const configPath = resolve(context.cwd, ".ctxpipe", "config.json")
  return {
    type: "write-json",
    path: configPath,
    description: `write memory config at ${relativePath(configPath, context.cwd)}`,
    content(existing = {}) {
      return minimalRepoConfigFields({
        org,
        baseUrl,
        captureScript: context.captureScript,
        existing,
      })
    },
  }
}

/**
 * A seed file: written when it is absent, or when it still holds the seed of
 * an older CLI (`olderSeeds`) with no change. A file that a person changed
 * stays.
 */
function seedText(
  path: string,
  cwd: string,
  content: string,
  olderSeeds: string[] = [],
): WriteTextOperation {
  return {
    type: "write-text",
    path,
    description: `seed ${relativePath(path, cwd)} (${olderSeeds.length > 0 ? "if absent or an unchanged older seed" : "only if absent"})`,
    // An older seed is replaced only in a plain file of the repository: a
    // link can lead to the file of another checkout. The step checks again
    // as it writes. With no file yet, the step only creates one.
    ...(olderSeeds.length === 0
      ? {}
      : existsSync(path)
        ? { noLinkIn: cwd }
        : { createOnly: true }),
    content: (existing) =>
      existing == null || olderSeeds.includes(existing) ? content : existing,
  }
}

export function buildMemoryArtifactOperations({
  context = createOperationContext(),
}: {
  context?: OperationContext
} = {}): Operation[] {
  const memoryRoot = resolve(context.cwd, ".ai", "memory")
  const decisions = resolve(memoryRoot, "decisions")
  const sessions = resolve(memoryRoot, "sessions")
  const prds = resolve(memoryRoot, "PRDs")
  const events = resolve(memoryRoot, "events")
  const gitignore = resolve(context.cwd, ".gitignore")

  return [
    {
      type: "mkdir",
      path: memoryRoot,
      description: `create canonical memory root at ${relativePath(memoryRoot, context.cwd)}`,
    },
    { type: "mkdir", path: decisions, description: "create decisions/" },
    { type: "mkdir", path: sessions, description: "create sessions/" },
    { type: "mkdir", path: prds, description: "create PRDs/" },
    { type: "mkdir", path: events, description: "create events/" },
    seedText(
      resolve(memoryRoot, "README.md"),
      context.cwd,
      MEMORY_README_SEED,
      [MEMORY_README_SEED_0_3, MEMORY_README_SEED_0_5],
    ),
    seedText(resolve(memoryRoot, "index.md"), context.cwd, MEMORY_INDEX_SEED, [
      MEMORY_INDEX_SEED_0_3,
    ]),
    seedText(
      resolve(memoryRoot, "lessons-learned.md"),
      context.cwd,
      LESSONS_SEED,
    ),
    seedText(resolve(memoryRoot, "glossary.md"), context.cwd, GLOSSARY_SEED),
    seedText(
      resolve(memoryRoot, "product-context.md"),
      context.cwd,
      PRODUCT_CONTEXT_SEED,
    ),
    seedText(resolve(decisions, "index.md"), context.cwd, DECISIONS_INDEX_SEED),
    seedText(resolve(sessions, "index.md"), context.cwd, SESSIONS_INDEX_SEED, [
      SESSIONS_INDEX_SEED_0_3,
    ]),
    seedText(resolve(prds, "index.md"), context.cwd, PRDS_INDEX_SEED),
    {
      type: "write-text",
      path: resolve(events, ".gitkeep"),
      description: "keep events/ in git",
      skipIfExists: true,
      content: () => "",
    },
    {
      type: "write-text",
      path: gitignore,
      description: "ensure .ai/memory/events is gitignored",
      content: (existing) => mergeGitignoreForMemory(existing ?? null),
    },
    {
      type: "write-text",
      path: resolve(context.cwd, MEMORY_RULE_PATH),
      description: `install the memory instructions at ${MEMORY_RULE_PATH}`,
      content: () =>
        withCaptureRunner(AI_MEMORY_RULE_BODY, context.captureScript),
    },
    ...buildMemorySkillOperations(sharedSkillsRoot(context), context),
    ...buildHostSkillOperations(
      resolve(context.cwd, ".cursor", "skills"),
      context,
    ),
  ]
}

/**
 * The repository's shared skills folder, where the memory skills go once.
 * Codex reads repository skills only from there (and the shared agent layout
 * of ADR-055 keeps all skills there).
 */
function sharedSkillsRoot(context: OperationContext): string {
  return resolve(context.cwd, ".agents", "skills")
}

/**
 * The skills of a host's repository skills folder. A missing folder becomes a
 * link to the shared folder; the shared folder itself needs nothing. A real
 * host folder keeps its own copies.
 */
export function buildHostSkillOperations(
  hostSkills: string,
  context: OperationContext,
): Operation[] {
  const shared = sharedSkillsRoot(context)
  if (sameFolder(hostSkills, shared)) return []
  // A folder from an older CLI that holds only the memory skills becomes the
  // link too; a folder with any other skill keeps copies.
  const onlyMemorySkills = holdsOnlyMemorySkills(hostSkills)
  if (!entryExists(hostSkills) || onlyMemorySkills) {
    // A Windows symlink needs extra rights, so Windows keeps copies.
    if (process.platform === "win32") {
      return buildMemorySkillOperations(hostSkills, context)
    }
    const target = relative(dirname(hostSkills), shared)
    return [
      ...(onlyMemorySkills
        ? [
            {
              type: "remove-path",
              path: hostSkills,
              description: `remove the memory skill copies in ${relativePath(hostSkills, context.cwd)}`,
            } satisfies Operation,
          ]
        : []),
      {
        type: "symlink",
        path: hostSkills,
        target,
        description: `link ${relativePath(hostSkills, context.cwd)} to ${target}`,
      },
    ]
  }
  return buildMemorySkillOperations(hostSkills, context)
}

/** The memory skills, by folder name. */
const MEMORY_SKILLS: Array<[string, string]> = [
  ["capture-adr", SKILL_CAPTURE_ADR],
  ["capture-lesson", SKILL_CAPTURE_LESSON],
  ["capture-glossary", SKILL_CAPTURE_GLOSSARY],
  ["capture-decision", SKILL_CAPTURE_DECISION],
  ["memory-search", SKILL_MEMORY_SEARCH],
]

/** A real folder whose entries are only memory skill folders, each with only its SKILL.md. */
function holdsOnlyMemorySkills(dir: string): boolean {
  try {
    if (!lstatSync(dir).isDirectory()) return false
    return readdirSync(dir).every(
      (name) =>
        MEMORY_SKILLS.some(([skill]) => skill === name) &&
        lstatSync(join(dir, name)).isDirectory() &&
        readdirSync(join(dir, name)).join() === "SKILL.md",
    )
  } catch {
    return false
  }
}

function sameFolder(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return false
  }
}

/** Managed skills; always refreshed so upgrades pick up lifecycle/recall guidance. */
export function buildMemorySkillOperations(
  skillsRoot: string,
  context: OperationContext,
): WriteTextOperation[] {
  return MEMORY_SKILLS.map(([name, content]) => {
    const path = resolve(skillsRoot, name, "SKILL.md")
    return {
      type: "write-text",
      path,
      description: `install ${name} skill at ${relativePath(path, context.cwd)}`,
      content: () => withCaptureRunner(content, context.captureScript),
    }
  })
}

const API_KEY_ENV = "CTXPIPE_API_KEY"

function interpolateApiKeyEnv(client: Client): string {
  switch (client) {
    case "claude":
    case "gemini":
      return `\${${API_KEY_ENV}}`
    case "opencode":
      return `{env:${API_KEY_ENV}}`
    case "codex":
    case "cline":
    case "antigravity":
      return API_KEY_ENV
    case "cursor":
    case "vscode":
      return `\${env:${API_KEY_ENV}}`
  }
}

function mcpHeaderValue(
  client: Client,
  auth: McpAuthMode = "oauth",
): string | undefined {
  if (auth === "oauth") return undefined
  return interpolateApiKeyEnv(client)
}

function optionalApiKeyHeaders(apiKeyHeaderValue?: string) {
  return apiKeyHeaderValue
    ? { headers: { "x-api-key": apiKeyHeaderValue } }
    : {}
}

export function buildMcpOperations({
  clients,
  baseUrl,
  scope,
  auth = "oauth",
  context = createOperationContext(),
}: {
  clients: Client[]
  baseUrl: string
  scope: Scope
  auth?: McpAuthMode
  context?: OperationContext
}): Operation[] {
  return clients.flatMap((client) =>
    scopesFor(scope).flatMap((singleScope) =>
      buildClientOperations({
        client,
        baseUrl,
        scope: singleScope,
        auth,
        context,
      }),
    ),
  )
}

export function buildClientOperations({
  client,
  baseUrl,
  scope,
  auth = "oauth",
  context = createOperationContext(),
}: {
  client: Client
  baseUrl: string
  scope: "repo" | "user"
  auth?: McpAuthMode
  context?: OperationContext
}): Operation[] {
  const url = mcpUrl({ baseUrl })
  const headerValue = mcpHeaderValue(client, auth)
  switch (client) {
    case "antigravity": {
      const path =
        scope === "user"
          ? join(context.homeDir, ".gemini", "config", "mcp_config.json")
          : join(context.cwd, ".agents", "mcp_config.json")
      // The docs of Antigravity name no syntax for a variable in a header, so
      // the key itself goes, by hand, into the user file: never into a file
      // of the repository.
      if (headerValue) {
        return [
          {
            type: "manual",
            description: "show the Antigravity MCP steps",
            detail: [
              "In Antigravity, add to mcpServers in ~/.gemini/config/mcp_config.json (not in a file of the repository):",
              `"ctxpipe": { "serverUrl": "${url}", "headers": { "x-api-key": "<the value of ${headerValue}>" } }`,
            ].join("\n"),
          },
        ]
      }
      return [
        writeMcpServersOperation({
          path,
          url,
          label: "Antigravity",
          cwd: context.cwd,
          urlKey: "serverUrl",
        }),
      ]
    }
    case "cline":
      // Cline keeps its MCP servers in the storage of its host, not in a
      // file of the repository or the home directory.
      return [
        {
          type: "manual",
          description: "show the Cline MCP steps",
          // The Remote Servers form has no field for a header.
          detail: headerValue
            ? [
                "In Cline, open MCP Servers > Configure > Configure MCP Servers, and add to mcpServers:",
                `"ctxpipe": { "type": "streamableHttp", "url": "${url}", "headers": { "x-api-key": "<the value of ${headerValue}>" } }`,
              ].join("\n")
            : [
                "In Cline, open MCP Servers > Remote Servers, and add:",
                `Server Name: ctxpipe; Server URL: ${url}; Transport Type: Streamable HTTP`,
              ].join("\n"),
        },
      ]
    case "gemini":
      return [
        writeMcpServersOperation({
          path: join(
            scope === "user" ? context.homeDir : context.cwd,
            ".gemini",
            "settings.json",
          ),
          url,
          label: "Gemini CLI",
          cwd: context.cwd,
          apiKeyHeaderValue: headerValue,
          urlKey: "httpUrl",
        }),
      ]
    case "cursor":
      return [
        writeMcpServersOperation({
          path:
            scope === "user"
              ? join(context.homeDir, ".cursor", "mcp.json")
              : resolve(context.cwd, ".cursor", "mcp.json"),
          url,
          label: "Cursor",
          cwd: context.cwd,
          apiKeyHeaderValue: headerValue,
        }),
      ]
    case "claude":
      if (scope === "user" && context.commandExists("claude")) {
        return [
          {
            type: "run",
            command: [
              "claude",
              "mcp",
              "add",
              "--transport",
              "http",
              "ctxpipe",
              "--scope",
              "user",
              url,
              ...(headerValue ? ["--header", `x-api-key: ${headerValue}`] : []),
            ],
            description: "run Claude Code MCP add command",
          },
        ]
      }
      if (scope === "user" && headerValue) {
        return [
          {
            type: "manual",
            description: "show Claude Code user MCP add command",
            detail: `Run: claude mcp add --transport http ctxpipe --scope user ${url} --header 'x-api-key: ${headerValue}'`,
          },
        ]
      }
      return [
        writeMcpServersOperation({
          path: resolve(context.cwd, ".mcp.json"),
          url,
          label: "Claude Code project",
          cwd: context.cwd,
          apiKeyHeaderValue: headerValue,
        }),
      ]
    case "opencode":
      return [
        writeOpenCodeOperation({
          path:
            scope === "user"
              ? join(context.homeDir, ".config", "opencode", "opencode.json")
              : resolve(context.cwd, "opencode.json"),
          url,
          cwd: context.cwd,
          apiKeyHeaderValue: headerValue,
        }),
      ]
    case "vscode":
      if (scope === "user") {
        return [
          {
            type: "manual",
            description: "open VS Code MCP install link",
            detail: `Open vscode:mcp/install?${encodeURIComponent(
              JSON.stringify({
                name: "ctxpipe",
                type: "http",
                url,
                ...optionalApiKeyHeaders(headerValue),
              }),
            )}`,
          },
        ]
      }
      return [
        writeVsCodeOperation({
          path: resolve(context.cwd, ".vscode", "mcp.json"),
          url,
          cwd: context.cwd,
          apiKeyHeaderValue: headerValue,
        }),
      ]
    case "codex":
      if (headerValue) {
        const configPath =
          scope === "user" ? "~/.codex/config.toml" : ".codex/config.toml"
        const headerLine = `env_http_headers = { "x-api-key" = "${headerValue}" }`
        return [
          {
            type: "manual",
            description: `show Codex ${scope} MCP config snippet`,
            detail: [
              `Add to ${configPath}:`,
              "",
              "[mcp_servers.ctxpipe]",
              `url = "${url}"`,
              headerLine,
            ].join("\n"),
          },
        ]
      }
      if (scope === "user" && context.commandExists("codex")) {
        return [
          {
            type: "run",
            command: ["codex", "mcp", "add", "ctxpipe", "--url", url],
            description: "run Codex MCP add command",
          },
        ]
      }
      return [
        {
          type: "manual",
          description: "show Codex MCP add command",
          detail: `Run: codex mcp add ctxpipe --url ${url}`,
        },
      ]
  }
}

function writeMcpServersOperation({
  path,
  url,
  label,
  cwd,
  apiKeyHeaderValue,
  urlKey,
}: {
  path: string
  url: string
  label: string
  cwd: string
  apiKeyHeaderValue?: string
  /**
   * The key of the server URL in a client that names it its own way: Gemini
   * CLI `httpUrl`, Antigravity `serverUrl`. Both take streamable HTTP.
   */
  urlKey?: "httpUrl" | "serverUrl"
}): WriteJsonOperation {
  return {
    type: "write-json",
    path,
    description: `configure ${label} MCP at ${relativePath(path, cwd)}`,
    content(existing = {}) {
      const servers: JsonObject = {
        ...(isObject(existing.mcpServers) ? existing.mcpServers : {}),
      }
      servers.ctxpipe = {
        ...(urlKey ? { [urlKey]: url } : { type: "http", url }),
        ...optionalApiKeyHeaders(apiKeyHeaderValue),
      }
      return {
        ...existing,
        mcpServers: servers,
      }
    },
  }
}

function writeOpenCodeOperation({
  path,
  url,
  cwd,
  apiKeyHeaderValue,
}: {
  path: string
  url: string
  cwd: string
  apiKeyHeaderValue?: string
}): WriteJsonOperation {
  return {
    type: "write-json",
    path,
    description: `configure OpenCode MCP at ${relativePath(path, cwd)}`,
    content(existing = {}) {
      const mcp: JsonObject = {
        ...(isObject(existing.mcp) ? existing.mcp : {}),
      }
      mcp.ctxpipe = {
        type: "remote",
        url,
        enabled: true,
        ...optionalApiKeyHeaders(apiKeyHeaderValue),
        ...(apiKeyHeaderValue ? { oauth: false } : {}),
      }
      return {
        ...existing,
        mcp,
      }
    },
  }
}

function writeVsCodeOperation({
  path,
  url,
  cwd,
  apiKeyHeaderValue,
}: {
  path: string
  url: string
  cwd: string
  apiKeyHeaderValue?: string
}): WriteJsonOperation {
  return {
    type: "write-json",
    path,
    description: `configure VS Code MCP at ${relativePath(path, cwd)}`,
    content(existing = {}) {
      const servers: JsonObject = {
        ...(isObject(existing.servers) ? existing.servers : {}),
      }
      servers.ctxpipe = {
        type: "http",
        url,
        ...optionalApiKeyHeaders(apiKeyHeaderValue),
      }
      return {
        ...existing,
        servers,
      }
    },
  }
}

export function validateScope(scope: string): asserts scope is Scope {
  if (!["repo", "user", "both"].includes(scope)) {
    throw new Error("--scope must be one of: repo, user, both")
  }
}

export function validateAuthMode(auth: string): asserts auth is McpAuthMode {
  if (!MCP_AUTH_MODES.includes(auth as McpAuthMode)) {
    throw new Error("--auth must be one of: oauth, api-key")
  }
}

export function validateClients(
  clients: string[],
): asserts clients is Client[] {
  for (const client of clients) {
    if (!CLIENTS.includes(client as Client)) {
      throw new Error(
        `Unsupported client "${client}". Use: ${CLIENTS.join(", ")}`,
      )
    }
  }
}
