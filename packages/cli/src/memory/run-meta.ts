import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { log, note } from "@clack/prompts"

import { resolveCtxpipeBaseUrl } from "../auth.js"
import { type Client, CLIENT_LABELS, CLIENTS } from "../constants.js"
import { captureRunner, storedCaptureScript } from "./capture-runner.js"
import { openCandidates } from "./capture.js"
import { captureHookFiles, hasCaptureHook } from "./harness.js"
import { HOST_MEMORY, type MemoryHost } from "./host-memory.js"
import { resolveMemoryRoot, resolveRepoRoot } from "./paths.js"
import { legacyRecordCounts } from "./records.js"
import { type UncommittedMemory, uncommittedMemory } from "./uncommitted.js"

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
  /** The hosts of this repository that keep their own memory, and whether it is on. */
  hostMemory: Array<{
    host: MemoryHost
    on: boolean
    /** True when the setting could not be read; then `on` is true too. */
    unread: boolean
    fix: string | null
  }>
  mode: "markdown-only"
}

function captureHosts(cwd: string): Client[] {
  const files = captureHookFiles(cwd, homedir())
  return CLIENTS.filter((host) => files[host].some(hasCaptureHook))
}

function collectStatus(baseUrl: string): StatusSnapshot {
  const cwd = resolveRepoRoot()
  const memoryRoot = resolveMemoryRoot(cwd)
  const hosts = captureHosts(cwd)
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
    captureHosts: hosts,
    // A host counts when it has a capture hook or its config folder is in the repository.
    hostMemory: (Object.keys(HOST_MEMORY) as MemoryHost[])
      .filter(
        (host) =>
          hosts.includes(host) ||
          existsSync(join(cwd, HOST_MEMORY[host].folder)),
      )
      .map((host) => {
        const state = HOST_MEMORY[host].state(
          cwd,
          homedir(),
          process.env,
          captureRunner(storedCaptureScript(cwd)),
        )
        return {
          host,
          on: state !== null,
          unread: state?.unread ?? false,
          fix: state?.fix ?? null,
        }
      }),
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
    hostMemoryCheck(status.hostMemory),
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

function hostMemoryCheck(
  hostMemory: StatusSnapshot["hostMemory"],
): DoctorCheck {
  const on = hostMemory.filter((entry) => entry.on)
  if (on.length > 0) {
    return {
      name: "host-memory",
      status: "warn",
      detail: on
        .map(({ host, unread, fix }) =>
          unread
            ? `could not read the ${HOST_MEMORY[host].label} setting: ${fix}`
            : `${HOST_MEMORY[host].label} ${HOST_MEMORY[host].verb} on, so .ai/memory is not the one agent memory: ${fix}`,
        )
        .join("; "),
    }
  }
  return {
    name: "host-memory",
    status: "ok",
    detail:
      hostMemory.length > 0
        ? `${hostMemory.map(({ host }) => HOST_MEMORY[host].label).join(", ")} off in this repo`
        : "no host in this repo keeps its own memory",
  }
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
