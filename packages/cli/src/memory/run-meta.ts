import { existsSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { log, note } from "@clack/prompts"

import { resolveCtxpipeBaseUrl } from "../auth.js"
import { type Client, CLIENT_LABELS, CLIENTS } from "../constants.js"
import {
  entryExists,
  isUnreadableJson,
  operationChanges,
  writesOverUnreadableJson,
} from "../fs-operations.js"
import { createOperationContext } from "../mcp/mcp-operations.js"
import { relativePath } from "../mcp/paths.js"
import { commandExists, isInside, withoutHomeFiles } from "../system.js"
import { captureRunner, storedCaptureScript } from "./capture-runner.js"
import { openCandidates } from "./capture.js"
import { claudeAgentsMdCheck } from "./claude-instruction-files.js"
import { captureHookFiles, hasCaptureHook, installedHosts } from "./harness.js"
import {
  type CommittedSetting,
  HOST_MEMORY,
  type MemoryHost,
} from "./host-memory.js"
import { instructionSizeCheck } from "./instruction-size.js"
import { judgeCueReasons, judgeFailures } from "./judge.js"
import { lessonHeadingsCheck } from "./lesson-headings.js"
import { resolveMemoryRoot, resolveRepoRoot } from "./paths.js"
import { legacyRecordCounts } from "./records.js"
import { skippedRuns } from "./repeated-runs.js"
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
  /** The failures of the judge that the inbox records, oldest first. */
  judgeFailures: Array<{ at: string; error: string }>
  /** Why the latest prompt of a Claude Code or Codex session went to the cues, oldest first. */
  judgeCueReasons: Array<{ at: string; reason: string }>
  /** The sessions of the last 30 days that capture skipped as repeated runs of a scheduled agent. */
  skippedRuns: number
  /** The agent hosts with a memory capture hook, in the repository or the home directory. */
  captureHosts: Client[]
  /** The hosts of this repository that keep their own memory, and what its committed config sets. */
  hostMemory: Array<{
    host: MemoryHost
    setting: CommittedSetting
    /** The setting in the user config of the home directory. */
    user: CommittedSetting
    /** True when `memory init` can turn the memory off; else only the manual step can. */
    initFixes: boolean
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
    judgeFailures: judgeFailures(cwd),
    judgeCueReasons: judgeCueReasons(cwd),
    skippedRuns: skippedRuns(cwd),
    captureHosts: hosts,
    // A host counts when it has a capture hook or its config folder is in the repository.
    hostMemory: (Object.keys(HOST_MEMORY) as MemoryHost[])
      .filter(
        (host) =>
          hosts.includes(host) ||
          existsSync(join(cwd, HOST_MEMORY[host].folder)),
      )
      .map((host) => ({
        host,
        setting: HOST_MEMORY[host].committed(cwd),
        user: HOST_MEMORY[host].committed(homedir()),
        initFixes: HOST_MEMORY[host].offOperation(cwd, cwd)?.type !== "manual",
      })),
    mode: "markdown-only",
  }
}

export type DoctorCheck = {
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
    hostMemoryCheck(status.hostMemory, runner),
    ...claudeAgentsMdCheck(status.cwd, homedir(), runner),
    ...(status.memoryRootExists ? setupCheck(status.cwd, runner) : []),
    layoutCheck(status.legacyRecords, runner),
    uncommittedCheck(status.uncommitted),
    instructionSizeCheck(status.cwd),
    ...(status.memoryRootExists
      ? [lessonHeadingsCheck(status.memoryRoot)]
      : []),
    {
      name: "candidates",
      status: status.openCandidates === 0 ? "ok" : "warn",
      detail:
        status.openCandidates === 0
          ? "no open candidates"
          : `${status.openCandidates} open — review with \`${runner} memory capture digest\``,
    },
    judgeCheck(status.judgeFailures),
    judgeRouteCheck(
      status.judgeCueReasons,
      status.captureHosts,
      status.skippedRuns,
    ),
  ]
}

function judgeCheck(failures: StatusSnapshot["judgeFailures"]): DoctorCheck {
  const last = failures.at(-1)
  if (!last) return { name: "judge", status: "ok", detail: "no judge failures" }
  return {
    name: "judge",
    status: "warn",
    detail: `${failures.length} judge failure(s); the last at ${last.at}: ${last.error}`,
  }
}

/**
 * The sessions whose latest prompt went to the cues, with each reason once,
 * newest first. A later prompt of a session that goes to the judge removes
 * its reason.
 */
function judgeRouteCheck(
  cues: StatusSnapshot["judgeCueReasons"],
  hosts: Client[],
  skipped: number,
): DoctorCheck {
  // A host with no runner always uses the cues (ADR-024 item 9).
  const notes = hosts.flatMap((host) => {
    if (host === "claude" || host === "codex") return []
    if (host === "cursor")
      return [
        "Cursor uses the cues: its headless CLI sends its request in Cursor's own protocol, so no canary can show that the call has no tools",
      ]
    if (host === "vscode")
      return [
        "GitHub Copilot uses the cues: its hooks give no reply text, and its headless CLI has no mode with no tools",
      ]
    return [`${CLIENT_LABELS[host]} uses the cues: it has no proven runner`]
  })
  // A scheduled agent repeats its first prompt: no judge call (ADR-024).
  if (skipped > 0)
    notes.push(
      `capture skipped ${skipped} repeated run(s) of a scheduled agent in the last 30 days`,
    )
  if (cues.length === 0) {
    return {
      name: "judge-route",
      status: "ok",
      detail: ["no Claude Code or Codex session uses the cues", ...notes].join(
        "; ",
      ),
    }
  }
  const reasons = [...new Set(cues.map((c) => c.reason).reverse())]
  return {
    name: "judge-route",
    status: "warn",
    detail: [
      `the latest prompt of ${cues.length} session(s) went to the cues, not to the judge, the last at ${cues.at(-1)?.at}: ${reasons.join("; ")}`,
      ...notes,
    ].join("; "),
  }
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
    }${
      hosts.includes("cline")
        ? " (Cline runs its hooks only with Enable Hooks on, in a trusted workspace, on macOS and Linux)"
        : ""
    }`,
  }
}

/**
 * The doctor reads the committed config of the repository and the user
 * settings, and the committed config takes precedence. It does not copy the
 * other rules by which each host merges settings and environment variables
 * (lead decision, CTX-1851), so it says that they can still change the result.
 */
function hostMemoryCheck(
  hostMemory: StatusSnapshot["hostMemory"],
  runner: string,
): DoctorCheck {
  if (hostMemory.length === 0) {
    return {
      name: "host-memory",
      status: "ok",
      detail: "no host in this repo keeps its own memory",
    }
  }
  const override =
    "An environment variable or another settings file on a machine can still change this."
  // Project settings take precedence: the user setting counts only when the
  // repository sets nothing.
  const notOff = hostMemory.filter(
    ({ setting, user }) =>
      setting !== false && !(setting === undefined && user === false),
  )
  if (notOff.length > 0) {
    return {
      name: "host-memory",
      status: "warn",
      detail: `${notOff
        .map(({ host, setting, user, initFixes }) => {
          const { label, verb, file, step } = HOST_MEMORY[host]
          if (setting === "unread") return `could not read ${file}: ${step}`
          // init keeps a value that the user set, so only the repository setting can win over it.
          const userOn = setting === undefined && user === true
          const state =
            setting === true
              ? `on in ${file}`
              : userOn
                ? `on in your user settings and not set in ${file}`
                : `not set in ${file}`
          const fix = initFixes
            ? `run \`${runner} memory init\`${userOn ? "" : " (with --scope both for your user settings too)"}, or ${step}`
            : step
          return `${label} ${verb} ${state}: ${fix}`
        })
        .join("; ")}. ${override}`,
    }
  }
  return {
    name: "host-memory",
    status: "ok",
    detail: `${[
      offIn(
        hostMemory.filter(({ setting }) => setting === false),
        "the committed config",
      ),
      offIn(
        hostMemory.filter(({ setting }) => setting !== false),
        "your user settings",
      ),
    ]
      .filter((line) => line !== "")
      .join("; ")}. ${override}`,
  }
}

function offIn(items: StatusSnapshot["hostMemory"], place: string): string {
  if (items.length === 0) return ""
  return `${items.map(({ host }) => HOST_MEMORY[host].label).join(", ")} off in ${place}`
}

/**
 * An install of an older CLI: for each scope with a host that has the memory
 * kit, the dry-run plan of `memory init` would change a file that exists. A
 * missing file is for the other checks; a repository with no `.ai/memory` is
 * for the memory-root check. Not the config file, which keeps only the keys
 * of init.
 */
function setupCheck(cwd: string, runner: string): DoctorCheck[] {
  const context = createOperationContext({ cwd, commandExists })
  if (samePath(cwd, context.homeDir)) {
    return [
      {
        name: "setup",
        status: "ok",
        detail:
          "skipped: this repository is your home folder, so repo and home files are the same files",
      },
    ]
  }
  const kit = installedHosts(cwd, context.homeDir)
  // A 0.2.0 memory MCP entry or hook marks its host too.
  const legacy = withoutHomeFiles(findLegacyMemoryEntries(context))
  // A JSON hook file that is not valid JSON hides the kit in it: count its host.
  const hookFiles = captureHookFiles(cwd, context.homeDir)
  const unreadable = new Set<string>()
  const commands = (["repo", "user"] as const).flatMap((scope) => {
    const agents = CLIENTS.filter(
      (host) =>
        kit[scope].includes(host) ||
        legacy.some((entry) => entry.scope === scope && entry.host === host) ||
        hookFiles[host].some(
          (path) =>
            path.endsWith(".json") &&
            isInside(cwd, path) === (scope === "repo") &&
            isUnreadableJson(path),
        ),
    )
    if (agents.length === 0) return []
    const plan = planMemoryKit({ agents, scope, context })
    // A file that is not valid JSON is for the json-files check, not an older install.
    for (const op of plan.filter(writesOverUnreadableJson)) {
      if ("path" in op) unreadable.add(relativePath(op.path, cwd))
    }
    const older = plan.some(
      (op) =>
        "path" in op &&
        entryExists(op.path) &&
        !writesOverUnreadableJson(op) &&
        operationChanges(op),
    )
    return older
      ? [
          `\`${runner} memory init --agents ${agents.join(",")} --scope ${scope}\``,
        ]
      : []
  })
  const jsonFiles: DoctorCheck[] =
    unreadable.size === 0
      ? []
      : [
          {
            name: "json-files",
            status: "warn",
            detail: `could not read ${[...unreadable].join(", ")}: not valid JSON, so memory init does not change these files. Fix them, and run memory init again.`,
          },
        ]
  if (commands.length === 0) {
    return kit.repo.length + kit.user.length === 0
      ? jsonFiles
      : [{ name: "setup", status: "ok", detail: "current" }, ...jsonFiles]
  }
  return [
    {
      name: "setup",
      status: "warn",
      detail: `older than this CLI — run ${commands.join(" and ")}`,
    },
    ...jsonFiles,
  ]
}

/** False when either path does not exist (a HOME that is missing, in a container for example). */
function samePath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return false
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
