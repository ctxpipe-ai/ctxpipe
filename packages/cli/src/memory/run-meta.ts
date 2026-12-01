import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve, sep } from "node:path"

import { log, note } from "@clack/prompts"

import { resolveCtxpipeBaseUrl } from "../auth.js"
import { type Client, CLIENT_LABELS, CLIENTS } from "../constants.js"
import { entryExists, operationChanges } from "../fs-operations.js"
import { createOperationContext } from "../mcp/mcp-operations.js"
import { commandExists, withoutHomeFiles } from "../system.js"
import { captureRunner, storedCaptureScript } from "./capture-runner.js"
import { openCandidates } from "./capture.js"
import { captureHookFiles, hasCaptureHook, installedHosts } from "./harness.js"
import { resolveMemoryRoot, resolveRepoRoot } from "./paths.js"
import { legacyRecordCounts } from "./records.js"
import { planMemoryKit } from "./run-init.js"
import { type UncommittedMemory, uncommittedMemory } from "./uncommitted.js"
import { findLegacyMemoryEntries } from "./upgrade.js"

export async function runMemoryStatus(opts: {
  baseUrl: string
  json: boolean
}): Promise<void> {
  const cwd = resolveRepoRoot()
  const baseUrl = resolveCtxpipeBaseUrl(cwd, opts.baseUrl)
  const state = collectStatus(baseUrl)
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(state, null, 2)}\n`)
    return
  }
  note(formatStatusText(state), "ctxpipe memory status")
}

export async function runMemoryDoctor(opts: {
  baseUrl: string
  json: boolean
}): Promise<void> {
  const cwd = resolveRepoRoot()
  const baseUrl = resolveCtxpipeBaseUrl(cwd, opts.baseUrl)
  const status = collectStatus(baseUrl)
  const checks = collectDoctorChecks(status)
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ ...status, checks }, null, 2)}\n`)
    return
  }
  note(
    [formatStatusText(status), "", "Checks:", ...checks.map(formatCheck)].join(
      "\n",
    ),
    "ctxpipe memory doctor",
  )
}

export async function runMemoryStop(opts: { json: boolean }): Promise<void> {
  if (opts.json) {
    process.stdout.write(
      `${JSON.stringify({
        status: "noop",
        detail: "No local memory runtime to stop (Markdown-only mode).",
      })}\n`,
    )
    return
  }
  log.info("No local memory runtime to stop (Markdown-only mode, ADR-024).")
}

type StatusSnapshot = {
  baseUrl: string
  cwd: string
  memoryRoot: string
  memoryRootExists: boolean
  indexExists: boolean
  eventsDirExists: boolean
  /** The `.md` files in each 0.2.0 record folder (`lesson/`, `decision/`), by folder. */
  legacyRecords: Record<string, number>
  /** null outside a git repository. */
  uncommitted: UncommittedMemory | null
  /** Candidates in the inbox that are not promoted or dismissed yet. */
  openCandidates: number
  /** The agent hosts with a memory capture hook, in the repository or the home directory. */
  captureHosts: Client[]
  mode: "markdown-only"
}

function captureHosts(cwd: string): Client[] {
  const files = captureHookFiles(cwd, homedir())
  return CLIENTS.filter((host) => files[host].some(hasCaptureHook))
}

function collectStatus(baseUrl: string): StatusSnapshot {
  const cwd = resolveRepoRoot()
  const memoryRoot = resolveMemoryRoot(cwd)
  return {
    baseUrl,
    cwd,
    memoryRoot,
    memoryRootExists: existsSync(memoryRoot),
    indexExists: existsSync(join(memoryRoot, "index.md")),
    eventsDirExists: existsSync(join(memoryRoot, "events")),
    legacyRecords: legacyRecordCounts(cwd),
    uncommitted: uncommittedMemory(cwd),
    openCandidates: openCandidates(cwd).candidates.length,
    captureHosts: captureHosts(cwd),
    mode: "markdown-only",
  }
}

type DoctorCheck = {
  name: string
  status: "ok" | "warn" | "error"
  detail: string
}

function collectDoctorChecks(status: StatusSnapshot): DoctorCheck[] {
  // The advice names the capture script of the repository, which pins the CLI, when it has one.
  const runner = captureRunner(storedCaptureScript(status.cwd))
  return [
    {
      name: "memory-root",
      status: status.memoryRootExists ? "ok" : "warn",
      detail: status.memoryRootExists
        ? `${status.memoryRoot} present`
        : `${status.memoryRoot} missing — run \`${runner} memory init\``,
    },
    {
      name: "index",
      status: status.indexExists ? "ok" : "warn",
      detail: status.indexExists
        ? "index.md present"
        : "index.md missing — re-run memory init or create from seed",
    },
    {
      name: "events",
      status: status.eventsDirExists ? "ok" : "warn",
      detail: status.eventsDirExists
        ? "events/ present (gitignored candidate inbox)"
        : "events/ missing — re-run memory init",
    },
    captureHooksCheck(status.captureHosts, runner),
    ...setupCheck(status.cwd, runner),
    layoutCheck(status.legacyRecords, runner),
    uncommittedCheck(status.uncommitted),
    {
      name: "candidates",
      status: status.openCandidates === 0 ? "ok" : "warn",
      detail:
        status.openCandidates === 0
          ? "no open candidates"
          : `${status.openCandidates} open — review with \`${runner} memory capture summary\``,
    },
  ]
}

function captureHooksCheck(hosts: Client[], runner: string): DoctorCheck {
  if (hosts.length === 0) {
    return {
      name: "capture-hooks",
      status: "warn",
      detail: `no agent host has a memory capture hook — run \`${runner} memory init\``,
    }
  }
  return {
    name: "capture-hooks",
    status: "ok",
    detail: `capture hooks for ${hosts.map((host) => CLIENT_LABELS[host]).join(", ")}${
      hosts.includes("codex")
        ? " (Codex runs its hooks only after you approve them in /hooks)"
        : ""
    }`,
  }
}

/**
 * An install of an older CLI: `memory init` for the hosts that have the
 * memory kit in a scope would change a file. Each scope is planned with its
 * own hosts, so a current install never gets advice to add a host. Not the
 * config file, which keeps only the keys of init.
 */
function setupCheck(cwd: string, runner: string): DoctorCheck[] {
  const context = createOperationContext({ cwd, commandExists })
  const kit = installedHosts(cwd, context.homeDir)
  // A 0.2.0 memory MCP entry or hook marks its host too.
  const legacy = withoutHomeFiles(findLegacyMemoryEntries(context))
  const agentsOf = (scope: "repo" | "user") =>
    CLIENTS.filter(
      (host) =>
        kit[scope].includes(host) ||
        legacy.some((entry) => entry.scope === scope && entry.host === host),
    )
  const agents = { repo: agentsOf("repo"), user: agentsOf("user") }
  // Each changed path counts for one scope only, so a current scope never
  // gets a command. A path in the repository counts for the repository, or
  // for the user scope when no host has the kit in the repository; with no
  // `.ai/memory`, it is not set up here (the memory-root check says that). A
  // path outside the repository counts for the user scope.
  const hasMemory = existsSync(resolve(cwd, ".ai", "memory"))
  const owner = (path: string): "repo" | "user" | null => {
    if (!path.startsWith(cwd + sep)) return "user"
    if (agents.repo.length > 0) return "repo"
    return hasMemory ? "user" : null
  }
  const commands = (["repo", "user"] as const).flatMap((scope) => {
    if (agents[scope].length === 0) return []
    // Only a change to a path that exists: a missing file is for the other
    // checks, not a sign of an older setup.
    const older = planMemoryKit({ agents: agents[scope], scope, context }).some(
      (op) =>
        "path" in op &&
        owner(op.path) === scope &&
        entryExists(op.path) &&
        operationChanges(op),
    )
    return older
      ? [
          `\`${runner} memory init --agents ${agents[scope].join(",")} --scope ${scope}\``,
        ]
      : []
  })
  if (commands.length === 0) {
    return kit.repo.length + kit.user.length === 0
      ? []
      : [{ name: "setup", status: "ok", detail: "current" }]
  }
  return [
    {
      name: "setup",
      status: "warn",
      detail: `older than this CLI — run ${commands.join(" and ")}`,
    },
  ]
}

function layoutCheck(
  legacyRecords: Record<string, number>,
  runner: string,
): DoctorCheck {
  const folders = Object.entries(legacyRecords)
  if (folders.length === 0) {
    return { name: "layout", status: "ok", detail: "no 0.2.0 record folders" }
  }
  return {
    name: "layout",
    status: "warn",
    detail: `0.2.0 records in ${folders.map(([dir, n]) => `${dir}/ (${n})`).join(", ")} — run \`${runner} memory init\` to move them into lessons-learned.md and decisions/`,
  }
}

function uncommittedCheck(uncommitted: UncommittedMemory | null): DoctorCheck {
  if (!uncommitted) {
    return {
      name: "uncommitted",
      status: "warn",
      detail: "not a git repository — memory cannot be committed or shared",
    }
  }
  if (uncommitted.files.length === 0) {
    return {
      name: "uncommitted",
      status: "ok",
      detail: "durable memory is committed",
    }
  }
  return {
    name: "uncommitted",
    status: "warn",
    detail: `${uncommitted.files.join(", ")} uncommitted on ${uncommitted.branch} — commit with the work they came from`,
  }
}

function formatStatusText(state: StatusSnapshot): string {
  return [
    `mode:           ${state.mode}`,
    `memory root:    ${state.memoryRoot}${state.memoryRootExists ? "" : " (missing)"}`,
    `index.md:       ${state.indexExists ? "yes" : "missing"}`,
    `events/:        ${state.eventsDirExists ? "yes" : "missing"}`,
    `uncommitted:    ${
      !state.uncommitted
        ? "n/a (not a git repository)"
        : state.uncommitted.files.length === 0
          ? "none"
          : `${state.uncommitted.files.join(", ")} on ${state.uncommitted.branch}`
    }`,
    `candidates:     ${state.openCandidates} open`,
  ].join("\n")
}

function formatCheck(check: DoctorCheck): string {
  const badge =
    check.status === "ok" ? "✓" : check.status === "warn" ? "!" : "✗"
  return `  ${badge} ${check.name}: ${check.detail}`
}
