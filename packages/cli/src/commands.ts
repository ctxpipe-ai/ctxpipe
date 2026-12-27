import { stdin as input, stdout as output } from "node:process"

import { intro, log, note, outro, tasks } from "@clack/prompts"

import {
  fetchSession,
  loginWithDeviceFlow,
  readStoredAuth,
  removeStoredAuth,
  resolveCtxpipeBaseUrl,
  sessionUser,
  userLabel,
} from "./auth.js"
import type { Client, McpAuthMode } from "./constants.js"
import { CLIENT_COMMANDS, CLIENT_LABELS, CLIENTS } from "./constants.js"
import type { ApplyOperationResult } from "./fs-operations.js"
import {
  applyOperation,
  applyOperations,
  operationChanges,
  withoutUnreadableJsonWrite,
} from "./fs-operations.js"
import { diagnoseMcpEndpoint, formatMcpDoctorResult } from "./mcp/doctor.js"
import {
  buildCtxpipeConfigOperation,
  buildMcpOperations,
  buildMemoryArtifactOperations,
  createOperationContext,
  type Operation,
  validateAuthMode,
  validateClients,
  validateScope,
} from "./mcp/mcp-operations.js"
import { normalizeBaseUrl } from "./mcp/paths.js"
import { assertCaptureScriptStaysInRepository } from "./memory/capture-runner.js"
import { planClaudeInstructionFiles } from "./memory/claude-instruction-files.js"
import {
  buildMemoryHookOperations,
  hookApprovalOperations,
} from "./memory/hooks.js"
import { planHostMemory } from "./memory/host-memory.js"
import { buildMemoryUpgradeOperations } from "./memory/upgrade.js"
import { promptConfirm, promptInitWizard, promptMcpWizard } from "./prompts.js"
import {
  commandAnswers,
  installedWithoutCommand,
  PROBE_TIMEOUT_MS,
  probeCommand,
} from "./system.js"
import {
  brandName,
  describeAppliedItem,
  describeOperation,
  printDoctorTable,
  writeResult,
} from "./ui.js"
import { packageVersion } from "./version.js"

export function isInteractive(opts: {
  nonInteractive?: boolean
  json?: boolean
}): boolean {
  return !opts.nonInteractive && !opts.json && input.isTTY && output.isTTY
}

type InitRunOpts = {
  baseUrl: string
  org?: string
  scope?: string
  agents: string[]
  dryRun: boolean
  json: boolean
  nonInteractive: boolean
  mcp: boolean
  auth?: string
  /** Tri-state: true = always enable, false = always skip, undefined = ask in interactive mode. */
  memory?: boolean
  /** Keep the hosts' own memory on; undefined: the wizard asks, else init turns it off. */
  keepHostMemory?: boolean
  keepClaudeInstructionFiles?: boolean
}

type McpAddRunOpts = {
  baseUrl: string
  scope?: string
  clients: string[]
  dryRun: boolean
  json: boolean
  nonInteractive: boolean
  auth?: string
}

function describeMcpAuth(auth: McpAuthMode): string {
  if (auth === "oauth") return "OAuth"
  return "API key (env CTXPIPE_API_KEY)"
}

function resolveMcpAuthMode(auth?: string | null): McpAuthMode {
  const mode = auth?.trim() || "oauth"
  validateAuthMode(mode)
  return mode
}

export async function runInit(opts: InitRunOpts): Promise<void> {
  const interactive = isInteractive(opts)
  const answers: {
    org: string | null
    baseUrl: string
    agents: string[]
    scope: string | null
    nonInteractive: boolean
    dryRun: boolean
    json: boolean
    mcp: boolean
    auth: string | null
    memory: boolean | undefined
  } = {
    org: opts.org ?? null,
    baseUrl: opts.baseUrl,
    agents: [...opts.agents],
    scope: opts.scope ?? null,
    nonInteractive: opts.nonInteractive,
    dryRun: opts.dryRun,
    json: opts.json,
    mcp: opts.mcp,
    auth: opts.auth ?? null,
    memory: opts.memory,
  }

  if (interactive) {
    Object.assign(answers, await promptInitWizard(answers))
  } else {
    if (!answers.org) throw new Error("Missing --org for non-interactive init")
    if (!answers.scope)
      throw new Error("Missing --scope for non-interactive init")
    if (
      answers.agents.length === 0 &&
      (answers.mcp || answers.memory === true)
    ) {
      throw new Error("Missing --agents for non-interactive init")
    }
  }

  const org = answers.org
  const scope = answers.scope
  const agents = answers.agents
  if (!org) throw new Error("Missing --org")
  if (!scope) throw new Error("Missing --scope")
  validateScope(scope)
  validateClients(agents)
  // In non-interactive mode an unspecified --memory means "do not enable".
  const memoryEnabled = answers.memory === true
  const mcpAuth = answers.mcp ? resolveMcpAuthMode(answers.auth) : "oauth"

  const context = createOperationContext({ commandExists: commandAnswers })
  const ctxpipeConfig = buildCtxpipeConfigOperation({
    baseUrl: answers.baseUrl,
    org,
    context,
  })
  const mcpOps = answers.mcp
    ? buildMcpOperations({
        clients: agents,
        baseUrl: answers.baseUrl,
        scope,
        auth: mcpAuth,
        context,
      })
    : []
  const upgradeOps = memoryEnabled
    ? buildMemoryUpgradeOperations({ context })
    : []
  const memoryOps = memoryEnabled
    ? buildMemoryArtifactOperations({ context })
    : []
  const hookOps = memoryEnabled
    ? buildMemoryHookOperations({ clients: agents, scope, context })
    : []
  const hostMemory = memoryEnabled
    ? await planHostMemory({
        interactive,
        keepHostMemory: opts.keepHostMemory,
        clients: agents,
        scope,
        cwd: context.cwd,
        homeDir: context.homeDir,
      })
    : { operations: [], summary: [] }
  const operations = [
    ctxpipeConfig,
    ...mcpOps,
    ...upgradeOps,
    ...memoryOps,
    ...hookOps,
    ...hostMemory.operations,
    ...(memoryEnabled
      ? await planClaudeInstructionFiles({
          interactive,
          keep: opts.keepClaudeInstructionFiles,
          clients: agents,
          scope,
          cwd: context.cwd,
          homeDir: context.homeDir,
        })
      : []),
    ...hookApprovalOperations(hookOps),
  ]

  assertCaptureScriptStaysInRepository(operations, context)
  await confirmAndApply({
    operations,
    json: opts.json,
    nonInteractive: opts.nonInteractive,
    interactive,
    dryRun: answers.dryRun,
    introShown: interactive,
    setupSummary: [
      `Organization ${org}`,
      `Scope ${scopeLabel(scope)}`,
      `Agents ${agentsLabel(agents, answers.mcp)}`,
      `MCP auth ${describeMcpAuth(mcpAuth)}`,
      `Memory ${memoryEnabled ? "enabled (Markdown .ai/memory + capture hooks)" : "disabled"}`,
      ...hostMemory.summary,
    ],
    installsMcp: answers.mcp,
  })
}

export async function runAuthLogin(opts: { baseUrl: string }): Promise<void> {
  const baseUrl = resolveCtxpipeBaseUrl(process.cwd(), opts.baseUrl)
  const auth = await loginWithDeviceFlow({ baseUrl })
  const session = await fetchSession({
    baseUrl,
    accessToken: auth.accessToken,
  }).catch(() => null)
  log.success(`Signed in as ${userLabel(session) ?? "ctxpipe"}.`)
}

export async function runAuthWhoami(opts: {
  baseUrl: string
  json: boolean
}): Promise<void> {
  const baseUrl = resolveCtxpipeBaseUrl(process.cwd(), opts.baseUrl)
  const auth = await readStoredAuth(baseUrl)
  if (!auth) {
    const result = { status: "signed-out", baseUrl: normalizeBaseUrl(baseUrl) }
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2))
      return
    }
    log.warn("Not signed in.")
    return
  }
  const session = await fetchSession({ baseUrl, accessToken: auth.accessToken })
  const result = {
    status: "ok",
    baseUrl: normalizeBaseUrl(baseUrl),
    user: sessionUser(session),
  }
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2))
    return
  }
  log.success(`Signed in as ${userLabel(session) ?? "ctxpipe"}.`)
}

export async function runAuthLogout(opts: {
  baseUrl: string
  json: boolean
}): Promise<void> {
  const baseUrl = resolveCtxpipeBaseUrl(process.cwd(), opts.baseUrl)
  await removeStoredAuth(baseUrl)
  const result = { status: "ok", baseUrl: normalizeBaseUrl(baseUrl) }
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2))
    return
  }
  log.success("Signed out.")
}

export async function runMcpAdd(opts: McpAddRunOpts): Promise<void> {
  const interactive = isInteractive(opts)
  const values = {
    baseUrl: opts.baseUrl,
    clients: [...opts.clients],
    scope: opts.scope ?? null,
    auth: opts.auth ?? null,
    dryRun: opts.dryRun,
  }

  if (interactive) {
    Object.assign(values, await promptMcpWizard(values))
  } else {
    if (!values.scope)
      throw new Error("Missing --scope for non-interactive mcp add")
    if (values.clients.length === 0) {
      throw new Error("Missing --client for non-interactive mcp add")
    }
  }

  const scope = values.scope
  const clients = values.clients
  if (!scope) throw new Error("Missing --scope")
  validateScope(scope)
  validateClients(clients)
  const mcpAuth = resolveMcpAuthMode(values.auth)

  const operations = buildMcpOperations({
    clients,
    baseUrl: values.baseUrl,
    scope,
    auth: mcpAuth,
    context: createOperationContext({ commandExists: commandAnswers }),
  })
  // mcp add does not toggle memory; users opt-in through `ctxpipe memory init`.

  await confirmAndApply({
    operations,
    json: opts.json,
    nonInteractive: opts.nonInteractive,
    interactive,
    dryRun: values.dryRun,
    introShown: interactive,
    setupSummary: [
      `Scope ${scopeLabel(scope)}`,
      `Agents ${agentsLabel(clients, true)}`,
      `MCP auth ${describeMcpAuth(mcpAuth)}`,
    ],
    installsMcp: true,
  })
}

export function runDoctor(opts: { json: boolean }): void {
  const probes = CLIENTS.map(
    (client) => [client, probeCommand(CLIENT_COMMANDS[client])] as const,
  )
  const clientNotes = Object.fromEntries(
    probes
      .filter(([, probe]) => probe === "no-answer")
      .map(([client]) => [
        client,
        `The --version probe did not answer in ${PROBE_TIMEOUT_MS / 1_000} s.`,
      ]),
  ) as Partial<Record<Client, string>>
  const data = {
    version: packageVersion,
    node: process.version,
    cwd: process.cwd(),
    package: "ctxpipe",
    detectedClients: Object.fromEntries(
      probes.map(([client, probe]) => [
        client,
        probe !== "missing" || installedWithoutCommand(client),
      ]),
    ) as Record<Client, boolean>,
    ...(Object.keys(clientNotes).length > 0 ? { clientNotes } : {}),
  }

  if (opts.json) {
    console.log(JSON.stringify(data, null, 2))
    return
  }

  printDoctorTable(data)
}

export async function runMcpDoctor(opts: {
  url: string
  timeoutMs: number
  json: boolean
}): Promise<void> {
  const apiKey = process.env.CTXPIPE_API_KEY?.trim()
  const result = await diagnoseMcpEndpoint({
    url: opts.url,
    timeoutMs: opts.timeoutMs,
    ...(apiKey ? { apiKey } : {}),
  })
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log(formatMcpDoctorResult(result))
  }
  if (result.status === "failed") process.exitCode = 1
}

type ConfirmAndApplyOpts = {
  operations: Operation[]
  json: boolean
  nonInteractive: boolean
  interactive: boolean
  dryRun: boolean
  introShown: boolean
  setupSummary?: string[]
  successMessage?: string
  outroMessage?: string
  /** Whether the operations set up the ctxpipe MCP server. */
  installsMcp: boolean
}

export async function confirmAndApply({
  operations: planned,
  json,
  nonInteractive,
  interactive,
  dryRun,
  introShown,
  setupSummary,
  successMessage = "ctxpipe is connected",
  outroMessage = "Setup complete.",
  installsMcp,
}: ConfirmAndApplyOpts): Promise<void> {
  // List and apply only what changes, so a re-run or a new repository shows no
  // cleanup of files that have nothing to clean.
  const operations = planned
    .map((op) => withoutUnreadableJsonWrite(op, process.cwd()))
    // Each step on one file that is not valid JSON names the same manual step.
    .filter(
      (op, index, all) =>
        op.type !== "manual" ||
        all.findIndex((other) => other.description === op.description) ===
          index,
    )
    .filter(operationChanges)
  if (operations.length === 0) {
    writeResult(json, { status: "noop", operations: [] })
    return
  }

  const summary = operations.map(describeOperation)
  if (json) {
    if (!dryRun && !nonInteractive) {
      throw new Error(
        "Refusing to apply changes without --non-interactive in JSON mode",
      )
    }
    const result = dryRun
      ? { status: "dry-run", operations: summary }
      : applyOperations(operations)
    writeResult(json, result)
    return
  }

  if (!introShown) {
    intro(`${brandName()} setup`)
  }
  if (setupSummary && setupSummary.length > 0) {
    note(setupSummary.join("\n"), "Setup choices")
  }
  note(
    operations.map((op) => `+ ${describeOperation(op)}`).join("\n"),
    dryRun ? "Planned changes" : "Ready to apply",
  )

  if (dryRun) {
    outro("Dry run complete. No files or client configs were changed.")
    return
  }

  if (!nonInteractive) {
    if (!interactive) {
      throw new Error(
        "Refusing to apply changes without --non-interactive in non-interactive mode",
      )
    }
    const ok = await promptConfirm("Apply these changes?", true)
    if (!ok) {
      outro("No changes made.")
      return
    }
  }

  const applied: ApplyOperationResult[] = []
  // A task that throws leaves the spinner of `tasks` on, and the process does
  // not end. So a failed step stops the later steps, and init throws after
  // the spinner stops.
  let failure: unknown
  await tasks(
    operations.map((op) => ({
      title: describeOperation(op),
      task: () => {
        if (failure !== undefined) return "Skipped: an earlier step failed"
        try {
          const result = applyOperation(op)
          applied.push(result)
          return describeAppliedItem(result)
        } catch (error) {
          failure = error
          return `Failed: ${error instanceof Error ? error.message : String(error)}`
        }
      },
    })),
  )
  if (failure !== undefined) throw failure
  if (applied.some((item) => item.status === "manual")) {
    note(applied.map(describeAppliedItem).join("\n"), "Manual follow-up")
  }
  log.success(successMessage)
  if (installsMcp) {
    log.info(
      "Your agents may ask you to approve ctxpipe the first time they use MCP.",
    )
  }
  outro(outroMessage)
}

function scopeLabel(scope: string): string {
  if (scope === "repo") return "This repo"
  if (scope === "user") return "Globally"
  if (scope === "both") return "This repo and globally"
  return scope
}

function agentsLabel(clients: string[], mcpEnabled: boolean): string {
  if (!mcpEnabled) return "MCP disabled"
  if (clients.length === 0) return "None selected"
  return clients
    .map((client) => CLIENT_LABELS[client as Client] ?? client)
    .join(", ")
}
