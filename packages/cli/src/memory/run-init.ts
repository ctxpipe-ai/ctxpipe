import { confirmAndApply, isInteractive } from "../commands.js"
import type { Client, Scope } from "../constants.js"
import { CLIENT_LABELS } from "../constants.js"
import type { Operation, OperationContext } from "../mcp/mcp-operations.js"
import {
  buildMemoryArtifactOperations,
  buildMemoryConfigOperation,
  createOperationContext,
  validateClients,
  validateScope,
} from "../mcp/mcp-operations.js"
import { promptMemoryInitWizard } from "../prompts.js"
import { commandExists } from "../system.js"
import {
  assertCaptureScriptStaysInRepository,
  validateCaptureScript,
} from "./capture-runner.js"
import { planClaudeInstructionFiles } from "./claude-instruction-files.js"
import {
  buildMemoryHookOperations,
  codexHookApprovalOperations,
} from "./hooks.js"
import { planHostMemory } from "./host-memory.js"
import { buildLegacyRecordMove, describeRecordMove } from "./records.js"
import { buildMemoryUpgradeOperations } from "./upgrade.js"

type MemoryInitRunOpts = {
  baseUrl: string
  org?: string
  scope?: string
  captureScript?: string
  /** Keep the hosts' own memory on; undefined: the wizard asks, else init turns it off. */
  keepHostMemory?: boolean
  keepClaudeInstructionFiles?: boolean
  agents: string[]
  dryRun: boolean
  json: boolean
  nonInteractive: boolean
}

export async function runMemoryInit(opts: MemoryInitRunOpts): Promise<void> {
  const interactive = isInteractive(opts)
  const answers: {
    org: string | null
    baseUrl: string
    agents: Client[]
    scope: string | null
    dryRun: boolean
  } = {
    org: opts.org ?? null,
    baseUrl: opts.baseUrl,
    agents: [...opts.agents] as Client[],
    scope: opts.scope ?? null,
    dryRun: opts.dryRun,
  }

  if (interactive) {
    const wizard = await promptMemoryInitWizard({
      org: answers.org,
      baseUrl: answers.baseUrl,
      agents: answers.agents,
      scope: answers.scope,
    })
    if (wizard.org !== undefined) answers.org = wizard.org
    if (wizard.scope) answers.scope = wizard.scope
    if (wizard.agents) answers.agents = wizard.agents
  } else {
    if (answers.agents.length === 0) {
      throw new Error("Missing --agents for non-interactive memory init")
    }
    if (!answers.scope) answers.scope = "repo"
  }

  const scope = answers.scope
  const agents = answers.agents
  if (!scope) throw new Error("Missing --scope")
  validateScope(scope)
  validateClients(agents)

  const context = createOperationContext({ commandExists })
  if (opts.captureScript) {
    validateCaptureScript(context.cwd, opts.captureScript)
    context.captureScript = opts.captureScript
  }
  const configOp = buildMemoryConfigOperation({
    org: answers.org,
    baseUrl: answers.baseUrl,
    context,
  })
  const hostMemory = await planHostMemory({
    interactive,
    keepHostMemory: opts.keepHostMemory,
    clients: agents,
    scope,
    cwd: context.cwd,
    homeDir: context.homeDir,
  })
  // The host memory steps are not part of the kit plan: doctor reports each in a check of its own.
  const operations = [
    configOp,
    ...planMemoryKit({ agents, scope, context }),
    ...hostMemory.operations,
    ...(await planClaudeInstructionFiles({
      interactive,
      keep: opts.keepClaudeInstructionFiles,
      clients: agents,
      scope,
      cwd: context.cwd,
      homeDir: context.homeDir,
    })),
  ]

  const orgLine = answers.org
    ? `Organization ${answers.org}`
    : "Organization none (local Markdown memory)"
  const modeLine =
    "Markdown-only memory — candidates via hooks; promote with capture skills"

  assertCaptureScriptStaysInRepository(operations, context)
  await confirmAndApply({
    operations,
    json: opts.json,
    nonInteractive: opts.nonInteractive,
    interactive,
    dryRun: answers.dryRun,
    introShown: interactive,
    setupSummary: [
      orgLine,
      scopeLabel(scope),
      `Agents ${agents.map((a) => CLIENT_LABELS[a]).join(", ")}`,
      modeLine,
      ...hostMemory.summary,
    ],
    successMessage: "Local memory is configured",
    outroMessage:
      "Memory setup complete. Restart the agent host to pick up hooks and rules.",
    installsMcp: false,
  })
}

/**
 * Each operation of `memory init` except the config file: the memory files,
 * the upgrade of an older layout, and the hooks, rules and skills of each
 * host. `memory doctor` plans the same to find an older setup.
 */
export function planMemoryKit({
  agents,
  scope,
  context,
}: {
  agents: Client[]
  scope: Scope
  context: OperationContext
}): Operation[] {
  const hookOps = buildMemoryHookOperations({ clients: agents, scope, context })
  const records = buildLegacyRecordMove(context)
  return [
    ...buildMemoryUpgradeOperations({ context }),
    ...buildMemoryArtifactOperations({ context }),
    ...records.operations,
    // A 0.2.0 record that does not fit stays where it is; say so.
    ...(records.kept.length > 0
      ? [
          {
            type: "manual",
            description: "keep the 0.2.0 records that do not fit",
            detail: describeRecordMove(records).kept,
          } satisfies Operation,
        ]
      : []),
    ...hookOps,
    ...codexHookApprovalOperations(hookOps),
  ]
}

function scopeLabel(scope: string): string {
  if (scope === "repo") return "Scope This repo"
  if (scope === "user") return "Scope Globally"
  if (scope === "both") return "Scope This repo and globally"
  return `Scope ${scope}`
}
