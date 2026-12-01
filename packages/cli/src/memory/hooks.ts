import { join, resolve } from "node:path"

import type { Client, Scope } from "../constants.js"
import { operationChanges } from "../fs-operations.js"
import { isObject } from "../mcp/json.js"
import type {
  Operation,
  OperationContext,
  WriteJsonOperation,
  WriteTextOperation,
} from "../mcp/mcp-operations.js"
import {
  buildHostSkillOperations,
  buildMemorySkillOperations,
  createOperationContext,
} from "../mcp/mcp-operations.js"
import { relativePath, scopesFor } from "../mcp/paths.js"
import { captureRunner, withCaptureRunner } from "./capture-runner.js"
import { activeTomlCommands, hookCommands } from "./harness.js"
import {
  AI_MEMORY_RULE_BODY,
  MEMORY_RULE_POINTER,
  MEMORY_RULE_POINTER_TEXT,
} from "./seed.js"

const capture = (
  script: string | null,
  host: Client,
  verb: "observe" | "finalize",
  event: string,
) =>
  `${captureRunner(script, host)} memory capture ${verb} --host ${host} --event ${event}`

function cursorHooks(script: string | null) {
  return {
    beforeSubmitPrompt: [
      { command: capture(script, "cursor", "observe", "beforeSubmitPrompt") },
    ],
    // afterFileEdit / postToolUse mint tool dumps (MCP schemas, grep, test edits).
    // Cursor capture is prompt + Stop only; those events are stripped on merge.
    stop: [{ command: capture(script, "cursor", "finalize", "stop") }],
  }
}

function claudeHookBlock(script: string | null) {
  return {
    UserPromptSubmit: [
      {
        hooks: [
          {
            type: "command",
            command: capture(script, "claude", "observe", "UserPromptSubmit"),
          },
        ],
      },
    ],
    // Stop carries last_assistant_message; finalize observes it and ends the turn.
    // PostToolUse classified tool dumps as lessons — same Cursor hole. Prompt + Stop only.
    Stop: [
      {
        hooks: [
          {
            type: "command",
            command: capture(script, "claude", "finalize", "Stop"),
          },
        ],
      },
    ],
  }
}

/** VS Code agent hooks (`.github/hooks/*.json`, `~/.copilot/hooks/`); Claude-compatible shape. */
function vscodeHooks(script: string | null) {
  return {
    hooks: {
      UserPromptSubmit: [
        {
          type: "command",
          command: capture(script, "vscode", "observe", "UserPromptSubmit"),
        },
      ],
      Stop: [
        {
          type: "command",
          command: capture(script, "vscode", "finalize", "Stop"),
        },
      ],
    },
  }
}

/**
 * OpenCode: observe each user prompt. Observe is not awaited so npx start-up
 * never delays a prompt. Nothing runs at the end of a turn (ADR-024). The
 * command runs from the repository root (\`worktree\`), where a capture script
 * path resolves; \`directory\` is where the session started.
 */
export const OPENCODE_PLUGIN = `// ctxpipe local memory capture. Managed by \`ctxpipe memory init\`; edits are overwritten.
export const CtxpipeMemory = async ({ $, directory, worktree }) => {
  const observe = (payload) => {
    const input = new Response(JSON.stringify({ cwd: directory, ...payload }))
    return $\`npx -y ctxpipe memory capture observe --host opencode --event UserPromptSubmit < \${input}\`
      .cwd(worktree || directory)
      .quiet()
      .nothrow()
      .text()
  }

  return {
    "chat.message": async (input, output) => {
      const prompt = output.parts
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join("\\n")
      if (!prompt.trim()) return
      observe({ prompt, session_id: input.sessionID }).catch(() => {})
    },
  }
}
`

const MEMORY_INSTRUCTION_MARKER_START = "<!-- BEGIN ctxpipe-memory-capture -->"
const MEMORY_INSTRUCTION_MARKER_END = "<!-- END ctxpipe-memory-capture -->"

/**
 * The AGENTS.md block (and the other instruction files): in a repository a
 * pointer to the memory instructions, at user scope the instructions.
 */
function memoryInstructionBody(scope: "repo" | "user"): string {
  const body =
    scope === "repo"
      ? `## Local memory (ctxpipe)\n\n${MEMORY_RULE_POINTER_TEXT}`
      : AI_MEMORY_RULE_BODY
  return `${MEMORY_INSTRUCTION_MARKER_START}\n${body.trim()}\n${MEMORY_INSTRUCTION_MARKER_END}\n`
}

export const CODEX_HOOKS_MARKER_START = "# BEGIN ctxpipe-memory-capture"
const CODEX_HOOKS_MARKER_END = "# END ctxpipe-memory-capture"

// No PostToolUse: it captured tool output (tool dumps, and log lines or records
// that a session read), the same hole as Claude and Cursor. Prompt + Stop only.
function codexHooksToml(script: string | null): string {
  const toml = (command: string) => JSON.stringify(command)
  return `${CODEX_HOOKS_MARKER_START}
[[hooks.UserPromptSubmit]]
[[hooks.UserPromptSubmit.hooks]]
type = "command"
command = ${toml(capture(script, "codex", "observe", "UserPromptSubmit"))}

[[hooks.Stop]]
[[hooks.Stop.hooks]]
type = "command"
command = ${toml(capture(script, "codex", "finalize", "Stop"))}
${CODEX_HOOKS_MARKER_END}
`
}

/**
 * Our capture command: `npx -y ctxpipe` (also with a version pin, which init
 * replaces with the unpinned one), or the capture script of the repository.
 */
function commandIsCtxpipeCapture(cmd: unknown, script: string | null): boolean {
  if (typeof cmd !== "string") return false
  if (/\bctxpipe(@\S+)? memory capture\b/.test(cmd)) return true
  return (
    script !== null && cmd.includes(script) && cmd.includes("memory capture")
  )
}

/**
 * A capture hook that runs the CLI another way, for example through a script
 * of the repository that the config does not name. Init then keeps the host's
 * hooks as they are, so that the host does not capture twice.
 */
function isForeignCaptureCommand(cmd: string, script: string | null): boolean {
  return cmd.includes("memory capture") && !commandIsCtxpipeCapture(cmd, script)
}

function hasForeignCaptureHook(hooks: unknown, script: string | null): boolean {
  return hookCommands(hooks).some((cmd) => isForeignCaptureCommand(cmd, script))
}

/** Strip our capture hooks from a matcher group; keep sibling handlers. */
function stripCtxpipeFromHookEntry(
  entry: unknown,
  script: string | null,
): unknown | null {
  if (!isObject(entry)) return entry
  const hooks = (entry as { hooks?: unknown }).hooks
  if (Array.isArray(hooks)) {
    const kept = hooks.filter((hook) => {
      if (!isObject(hook)) return true
      return !commandIsCtxpipeCapture(
        (hook as { command?: unknown }).command,
        script,
      )
    })
    if (kept.length === 0) return null
    return { ...entry, hooks: kept }
  }
  if (
    commandIsCtxpipeCapture((entry as { command?: unknown }).command, script)
  ) {
    return null
  }
  return entry
}

function dedupeHookEntries(
  existing: unknown[],
  ours: unknown[],
  script: string | null,
): unknown[] {
  const filtered = existing
    .map((entry) => stripCtxpipeFromHookEntry(entry, script))
    .filter((entry): entry is NonNullable<typeof entry> => entry != null)
  return [...filtered, ...ours]
}

function mergeCursorHooks(
  existing: Record<string, unknown>,
  script: string | null,
): Record<string, unknown> {
  if (hasForeignCaptureHook(existing.hooks, script)) return existing
  const hooks = isObject(existing.hooks) ? { ...existing.hooks } : {}
  for (const [key, ours] of Object.entries(cursorHooks(script))) {
    const prev = Array.isArray(hooks[key]) ? (hooks[key] as unknown[]) : []
    hooks[key] = dedupeHookEntries(prev, ours, script)
  }
  // Drop legacy Cursor observe hooks that classified MCP/grep/test dumps as lessons.
  for (const key of ["afterFileEdit", "postToolUse"]) {
    const prev = Array.isArray(hooks[key]) ? (hooks[key] as unknown[]) : []
    const kept = prev
      .map((entry) => stripCtxpipeFromHookEntry(entry, script))
      .filter((entry): entry is NonNullable<typeof entry> => entry != null)
    if (kept.length === 0) delete hooks[key]
    else hooks[key] = kept
  }
  return {
    ...existing,
    version: typeof existing.version === "number" ? existing.version : 1,
    hooks,
  }
}

function mergeClaudeHooks(
  existing: Record<string, unknown>,
  script: string | null,
): Record<string, unknown> {
  if (hasForeignCaptureHook(existing.hooks, script)) return existing
  const existingHooks = isObject(existing.hooks) ? existing.hooks : {}
  const next: Record<string, unknown> = { ...existingHooks }
  for (const [key, ours] of Object.entries(claudeHookBlock(script))) {
    const prev = Array.isArray((existingHooks as Record<string, unknown>)[key])
      ? ((existingHooks as Record<string, unknown[]>)[key] as unknown[])
      : []
    next[key] = dedupeHookEntries(prev, ours, script)
  }
  // Drop leftover Claude observe hooks that classified tool dumps as lessons.
  for (const key of ["PostToolUse"]) {
    const prev = Array.isArray(next[key]) ? (next[key] as unknown[]) : []
    const kept = prev
      .map((entry) => stripCtxpipeFromHookEntry(entry, script))
      .filter((entry): entry is NonNullable<typeof entry> => entry != null)
    if (kept.length === 0) delete next[key]
    else next[key] = kept
  }
  return {
    ...existing,
    hooks: next,
  }
}

function upsertMarkedText(
  existing: string | null | undefined,
  block: string,
  start: string,
  end: string,
): string {
  const prev = existing ?? ""
  const startIdx = prev.indexOf(start)
  const endIdx = prev.indexOf(end)
  if (startIdx >= 0 && endIdx > startIdx) {
    const before = prev.slice(0, startIdx).trimEnd()
    const after = prev.slice(endIdx + end.length).trimStart()
    return `${[before, block.trim(), after].filter(Boolean).join("\n\n")}\n`
  }
  if (!prev.trim()) return `${block.trim()}\n`
  return `${prev.trimEnd()}\n\n${block.trim()}\n`
}

function upsertInstructionMarkdown(
  existing: string | null | undefined,
  scope: "repo" | "user",
): string {
  return upsertMarkedText(
    existing,
    memoryInstructionBody(scope),
    MEMORY_INSTRUCTION_MARKER_START,
    MEMORY_INSTRUCTION_MARKER_END,
  )
}

/** Modular Copilot `*.instructions.md` with applyTo so the host auto-attaches. */
function upsertCopilotInstructionsMd(
  existing: string | null | undefined,
  scope: "repo" | "user",
): string {
  const body = upsertInstructionMarkdown(existing, scope)
  // Idempotent: generated header is `---\napplyTo: ...` (no blank line after ---).
  if (/^---\r?\napplyTo:/m.test(body) || /^applyTo:/m.test(body)) return body
  return `---\napplyTo: "**"\ndescription: "ctxpipe local Markdown memory capture"\n---\n\n${body}`
}

function upsertCodexConfigToml(
  existing: string | null | undefined,
  script: string | null,
): string {
  const commands = activeTomlCommands(existing ?? "")
  if (commands.some((cmd) => isForeignCaptureCommand(cmd, script))) {
    return existing ?? ""
  }
  return upsertMarkedText(
    existing,
    codexHooksToml(script),
    CODEX_HOOKS_MARKER_START,
    CODEX_HOOKS_MARKER_END,
  )
}

function mergeOpenCodeInstructions(
  existing: Record<string, unknown>,
  instructionPath: string,
): Record<string, unknown> {
  const prev = Array.isArray(existing.instructions)
    ? (existing.instructions as unknown[]).filter(
        (x): x is string => typeof x === "string",
      )
    : []
  const next = prev.includes(instructionPath)
    ? prev
    : [...prev, instructionPath]
  return {
    ...existing,
    $schema:
      typeof existing.$schema === "string"
        ? existing.$schema
        : "https://opencode.ai/config.json",
    instructions: next,
  }
}

function buildCursorHooksOperation({
  path,
  context,
}: {
  path: string
  context: OperationContext
}): WriteJsonOperation {
  return {
    type: "write-json",
    path,
    description: `install Cursor memory capture hooks at ${relativePath(path, context.cwd)}`,
    content(existing = {}) {
      return mergeCursorHooks(existing, context.captureScript)
    },
  }
}

function buildClaudeCaptureHooksOperation({
  path,
  context = createOperationContext(),
}: {
  path: string
  context?: OperationContext
}): WriteJsonOperation {
  return {
    type: "write-json",
    path,
    description: `install Claude Code capture hooks at ${relativePath(path, context.cwd)}`,
    content(existing = {}) {
      return mergeClaudeHooks(existing, context.captureScript)
    },
  }
}

function buildCodexHooksOperation({
  path,
  context,
}: {
  path: string
  context: OperationContext
}): WriteTextOperation {
  return {
    type: "write-text",
    path,
    description: `install Codex memory capture hooks at ${relativePath(path, context.cwd)}`,
    content(existing) {
      return upsertCodexConfigToml(existing, context.captureScript)
    },
  }
}

function buildVscodeHooksOperation({
  path,
  context,
}: {
  path: string
  context: OperationContext
}): WriteJsonOperation {
  return {
    type: "write-json",
    path,
    description: `install VS Code memory capture hooks at ${relativePath(path, context.cwd)}`,
    content: () => vscodeHooks(context.captureScript),
  }
}

function buildOpenCodePluginOperation({
  path,
  context,
}: {
  path: string
  context: OperationContext
}): WriteTextOperation {
  return {
    type: "write-text",
    path,
    description: `install OpenCode memory capture plugin at ${relativePath(path, context.cwd)}`,
    content: () => withCaptureRunner(OPENCODE_PLUGIN, context.captureScript),
  }
}

function buildInstructionFileOperation({
  path,
  context,
  label,
  scope,
  copilotInstructionsMd = false,
}: {
  path: string
  context: OperationContext
  label: string
  /** A repository file points to the memory instructions; a user file holds them. */
  scope: "repo" | "user"
  /** When true, wrap with applyTo frontmatter for auto-attach. */
  copilotInstructionsMd?: boolean
}): WriteTextOperation {
  return {
    type: "write-text",
    path,
    description: `install ${label} memory capture instructions at ${relativePath(path, context.cwd)}`,
    content(existing) {
      return copilotInstructionsMd
        ? upsertCopilotInstructionsMd(existing, scope)
        : upsertInstructionMarkdown(existing, scope)
    },
  }
}

function buildOpenCodeConfigOperation({
  path,
  context,
  instructionPath,
}: {
  path: string
  context: OperationContext
  instructionPath: string
}): WriteJsonOperation {
  return {
    type: "write-json",
    path,
    description: `wire OpenCode instructions for memory capture at ${relativePath(path, context.cwd)}`,
    content(existing = {}) {
      return mergeOpenCodeInstructions(existing, instructionPath)
    },
  }
}

/**
 * Codex runs project hooks only after the user approves them in `/hooks`, so
 * init names that step when it writes Codex hooks. The 0.2.0 repair does not.
 */
export function codexHookApprovalOperations(hookOps: Operation[]): Operation[] {
  const writesCodexHooks = hookOps.some(
    (op) =>
      op.type === "write-text" &&
      op.path.endsWith(join(".codex", "config.toml")) &&
      operationChanges(op),
  )
  if (!writesCodexHooks) return []
  return [
    {
      type: "manual",
      description: "approve the memory hooks in Codex with /hooks",
      detail:
        "Codex: trust the project, then approve the memory hooks in /hooks. Codex skips the hooks until you approve them.",
    },
  ]
}

/**
 * A repository's capture script never goes into a user-scope file: such a
 * file applies to every later checkout, which could run its own file at that
 * path.
 */
function scopeContext(
  context: OperationContext,
  scope: "repo" | "user",
): OperationContext {
  return scope === "repo" ? context : { ...context, captureScript: null }
}

/** Install host hooks / instruction artifacts for selected agents. */
export function buildMemoryHookOperations({
  clients,
  scope,
  context = createOperationContext(),
}: {
  clients: Client[]
  scope: Scope
  context?: OperationContext
}): Operation[] {
  const ops: Operation[] = []
  const scopes = scopesFor(scope)

  if (clients.includes("cursor")) {
    for (const s of scopes) {
      const ctx = scopeContext(context, s)
      if (s === "repo") {
        ops.push(
          buildCursorHooksOperation({
            path: resolve(ctx.cwd, ".cursor", "hooks.json"),
            context: ctx,
          }),
        )
      } else if (s === "user") {
        ops.push(
          buildCursorHooksOperation({
            path: join(ctx.homeDir, ".cursor", "hooks.json"),
            context: ctx,
          }),
        )
      }
    }
  }

  if (clients.includes("claude")) {
    for (const s of scopes) {
      const ctx = scopeContext(context, s)
      const claudeRoot =
        s === "repo"
          ? resolve(ctx.cwd, ".claude")
          : join(ctx.homeDir, ".claude")
      const rulePath = join(claudeRoot, "rules", "ai-memory.md")
      ops.push(
        buildClaudeCaptureHooksOperation({
          path: join(claudeRoot, "settings.json"),
          context: ctx,
        }),
        // Claude Code loads .claude/rules every session, whether it reads
        // CLAUDE.md or falls back to AGENTS.md; never create CLAUDE.md, which
        // would switch that fallback off.
        {
          type: "write-text",
          path: rulePath,
          description: `install Claude Code memory rule at ${relativePath(rulePath, ctx.cwd)}`,
          content: () =>
            s === "repo" ? MEMORY_RULE_POINTER : AI_MEMORY_RULE_BODY,
        },
        ...(s === "repo"
          ? buildHostSkillOperations(join(claudeRoot, "skills"), ctx)
          : buildMemorySkillOperations(join(claudeRoot, "skills"), ctx)),
      )
    }
  }

  if (clients.includes("codex")) {
    for (const s of scopes) {
      const ctx = scopeContext(context, s)
      if (s === "repo") {
        ops.push(
          buildCodexHooksOperation({
            path: resolve(ctx.cwd, ".codex", "config.toml"),
            context: ctx,
          }),
        )
        ops.push(
          buildInstructionFileOperation({
            path: resolve(ctx.cwd, "AGENTS.md"),
            context: ctx,
            label: "Codex",
            scope: "repo",
          }),
        )
      } else if (s === "user") {
        ops.push(
          buildCodexHooksOperation({
            path: join(ctx.homeDir, ".codex", "config.toml"),
            context: ctx,
          }),
        )
        ops.push(
          buildInstructionFileOperation({
            path: join(ctx.homeDir, ".codex", "AGENTS.md"),
            context: ctx,
            label: "Codex user",
            scope: "user",
          }),
        )
      }
    }
  }

  if (clients.includes("opencode")) {
    for (const s of scopes) {
      const ctx = scopeContext(context, s)
      if (s === "repo") {
        const instructionRel = ".opencode/memory-capture.md"
        ops.push(
          buildInstructionFileOperation({
            path: resolve(ctx.cwd, instructionRel),
            context: ctx,
            label: "OpenCode",
            scope: "repo",
          }),
        )
        ops.push(
          buildOpenCodeConfigOperation({
            path: resolve(ctx.cwd, "opencode.json"),
            context: ctx,
            instructionPath: instructionRel,
          }),
        )
        ops.push(
          buildInstructionFileOperation({
            path: resolve(ctx.cwd, "AGENTS.md"),
            context: ctx,
            label: "OpenCode AGENTS",
            scope: "repo",
          }),
        )
        ops.push(
          buildOpenCodePluginOperation({
            path: resolve(ctx.cwd, ".opencode", "plugins", "ctxpipe-memory.js"),
            context: ctx,
          }),
        )
      } else if (s === "user") {
        const instructionRel = "memory-capture.md"
        ops.push(
          buildInstructionFileOperation({
            path: join(ctx.homeDir, ".config", "opencode", instructionRel),
            context: ctx,
            label: "OpenCode user",
            scope: "user",
          }),
        )
        ops.push(
          buildInstructionFileOperation({
            path: join(ctx.homeDir, ".config", "opencode", "AGENTS.md"),
            context: ctx,
            label: "OpenCode user AGENTS",
            scope: "user",
          }),
        )
        ops.push(
          buildOpenCodeConfigOperation({
            path: join(ctx.homeDir, ".config", "opencode", "opencode.json"),
            context: ctx,
            instructionPath: instructionRel,
          }),
        )
        ops.push(
          buildOpenCodePluginOperation({
            path: join(
              ctx.homeDir,
              ".config",
              "opencode",
              "plugins",
              "ctxpipe-memory.js",
            ),
            context: ctx,
          }),
        )
      }
    }
  }

  if (clients.includes("vscode")) {
    for (const s of scopes) {
      const ctx = scopeContext(context, s)
      if (s === "repo") {
        ops.push(
          buildInstructionFileOperation({
            path: resolve(ctx.cwd, ".github", "copilot-instructions.md"),
            context: ctx,
            label: "VS Code Copilot",
            scope: "repo",
          }),
        )
        ops.push(
          buildInstructionFileOperation({
            path: resolve(
              ctx.cwd,
              ".github",
              "instructions",
              "ctxpipe-memory.instructions.md",
            ),
            context: ctx,
            label: "VS Code modular",
            scope: "repo",
            copilotInstructionsMd: true,
          }),
        )
        ops.push(
          buildVscodeHooksOperation({
            path: resolve(ctx.cwd, ".github", "hooks", "ctxpipe-memory.json"),
            context: ctx,
          }),
        )
      } else if (s === "user") {
        ops.push(
          buildInstructionFileOperation({
            path: join(ctx.homeDir, ".copilot", "copilot-instructions.md"),
            context: ctx,
            label: "VS Code Copilot user",
            scope: "user",
          }),
        )
        ops.push(
          buildInstructionFileOperation({
            path: join(
              ctx.homeDir,
              ".copilot",
              "instructions",
              "ctxpipe-memory.instructions.md",
            ),
            context: ctx,
            label: "VS Code Copilot user modular",
            scope: "user",
            copilotInstructionsMd: true,
          }),
        )
        ops.push(
          buildVscodeHooksOperation({
            path: join(ctx.homeDir, ".copilot", "hooks", "ctxpipe-memory.json"),
            context: ctx,
          }),
        )
      }
    }
  }

  return ops
}
