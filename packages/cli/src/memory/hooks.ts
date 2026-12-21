import { existsSync, readFileSync, statSync } from "node:fs"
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
  MEMORY_RULE_PATH,
  memoryRulePointerText,
} from "./seed.js"

// Capture observes the prompts of a person. Claude Code and Codex also get a
// reply hook (`Stop`), which only records the agent's last reply for the
// capture event of the next prompt (ADR-024). No hook runs at the start of a
// session (CTX-2224). Init strips our hooks of other events, which older
// versions installed.
const observe = (script: string | null, host: Client, event: string) =>
  `${captureRunner(script, host)} memory capture observe --host ${host} --event ${event}`

function cursorHooks(script: string | null) {
  return {
    beforeSubmitPrompt: [
      { command: observe(script, "cursor", "beforeSubmitPrompt") },
    ],
  }
}

/** Hook groups in the shape of Claude Code, which Gemini CLI also reads. */
function hookGroups(script: string | null, host: Client, events: string[]) {
  return Object.fromEntries(
    events.map((event) => [
      event,
      [{ hooks: [{ type: "command", command: observe(script, host, event) }] }],
    ]),
  )
}

/**
 * The Antigravity hooks (`.agents/hooks.json`, `~/.gemini/config/hooks.json`):
 * one named group. `PreInvocation` runs before each model call, with the
 * latest prompt of the person. Antigravity has no runner, so no reply hook
 * (ADR-024).
 */
function buildAntigravityHooksOperation({
  path,
  context,
}: {
  path: string
  context: OperationContext
}): WriteJsonOperation {
  const script = context.captureScript
  const hook = (event: string) => [
    { type: "command", command: observe(script, "antigravity", event) },
  ]
  return {
    type: "write-json",
    path,
    description: `install Antigravity capture hooks at ${relativePath(path, context.cwd)}`,
    content(existing = {}) {
      // Our group of an older init goes; a capture hook of another tool stays.
      const groups = Object.fromEntries(
        Object.entries(existing).filter(([name]) => name !== "ctxpipe-memory"),
      )
      if (hasForeignCaptureHook(groups, script)) return groups
      return {
        ...groups,
        "ctxpipe-memory": {
          PreInvocation: hook("PreInvocation"),
        },
      }
    },
  }
}

/**
 * A Cline hook: a program named after its event, in `.clinerules/hooks/`
 * (or `~/Documents/Cline/Hooks/`). It gets the payload on stdin.
 */
function clineHook(script: string | null, event: string): string {
  return `#!/bin/sh
# ctxpipe memory capture: \`memory init\` writes this Cline hook.
exec ${observe(script, "cline", event)}
`
}

/** A Cline hook that `memory init` wrote, of any version: only such a file is ours. */
function isOurClineHook(text: string): boolean {
  return /^#!\/bin\/sh\n# ctxpipe memory capture: `memory init` writes this Cline hook\.\nexec [^\n]+ memory capture observe --host cline --event \w+\n$/.test(
    text,
  )
}

/** VS Code agent hooks (`.github/hooks/*.json`, `~/.copilot/hooks/`); Claude-compatible shape. */
function vscodeHooks(script: string | null) {
  return {
    hooks: {
      UserPromptSubmit: [
        {
          type: "command",
          command: observe(script, "vscode", "UserPromptSubmit"),
        },
      ],
    },
  }
}

/**
 * OpenCode: observe each prompt of the person. One default export serves
 * both plugin APIs: OpenCode 2.x calls `setup` and its `prompt` hook, and
 * OpenCode 1.x calls `server` and its `chat.message` hook (ADR-024). Capture
 * starts as a detached process that gets the prompt on stdin, so it never
 * delays a prompt. Nothing runs at the end of a turn. The command runs from
 * the project root, where a capture script path resolves; the payload names
 * the folder of the session.
 */
export const OPENCODE_PLUGIN = `// ctxpipe local memory capture. Managed by \`ctxpipe memory init\`; edits are overwritten.
import { spawn } from "node:child_process"

const observe = (root, cwd, prompt, sessionID) => {
  if (!prompt.trim()) return
  try {
    // The shell of the platform: also cmd.exe on Windows.
    const child = spawn(
      "npx -y ctxpipe memory capture observe --host opencode --event UserPromptSubmit",
      { shell: true, windowsHide: true, cwd: root, detached: true, stdio: ["pipe", "ignore", "ignore"] },
    )
    child.on("error", () => {})
    child.stdin.on("error", () => {})
    child.stdin.end(JSON.stringify({ cwd, prompt, session_id: sessionID }))
    child.unref()
  } catch {
    // fail-open: never break the session
  }
}

export default {
  id: "ctxpipe-memory",
  // OpenCode 2.x
  async setup(ctx) {
    const cwd = ctx.location.directory
    const root = ctx.location.project?.directory || cwd
    await ctx.session.hook("prompt", (event) => {
      observe(root, cwd, event.prompt?.text ?? "", event.sessionID)
    })
  },
  // OpenCode 1.x
  async server({ directory, worktree }) {
    const cwd = directory
    const root = worktree || directory
    return {
      "chat.message": async (message, output) => {
        const prompt = output.parts
          .filter((part) => part.type === "text" && typeof part.text === "string")
          .map((part) => part.text)
          .join("\\n")
        observe(root, cwd, prompt, message.sessionID)
      },
    }
  },
}
`

/** The heading of the section that memory init owns in an instruction file. */
const MEMORY_SECTION_HEADING = "## Local memory (ctxpipe)"
const POINTER_LINES = memoryRulePointerText("").trim().split("\n")

/** The memory instructions that the files of `scope` point to. */
function memoryRulePath(scope: "repo" | "user"): string {
  return scope === "repo" ? MEMORY_RULE_PATH : `~/${MEMORY_RULE_PATH}`
}

/**
 * The section in AGENTS.md and the other instruction files: a heading and one
 * paragraph that points to the memory instructions of the scope.
 */
function memorySection(scope: "repo" | "user"): string {
  return `${MEMORY_SECTION_HEADING}\n\n${memoryRulePointerText(memoryRulePath(scope)).trim()}`
}

/**
 * CLI 0.3.0 to 0.5.x fenced the kit's text with `BEGIN` and `END
 * ctxpipe-memory-capture` comments (`<!-- … -->` in Markdown, `# …` in TOML).
 * Init only finds them to replace them: no new file gets them. Returns the
 * end of the fenced block that starts at line `i`, or `i + 1` for a lone
 * comment line (a person removed the other one). Null when line `i` is no
 * fence line.
 */
function legacyFenceEnd(
  lines: string[],
  i: number,
  fence: (word: "BEGIN" | "END") => string,
): number | null {
  const line = lines[i]?.trim()
  if (line === fence("END")) return i + 1
  if (line !== fence("BEGIN")) return null
  let end = i + 1
  while (
    end < lines.length &&
    lines[end]?.trim() !== fence("END") &&
    lines[end]?.trim() !== fence("BEGIN")
  ) {
    end++
  }
  return lines[end]?.trim() === fence("END") ? end + 1 : i + 1
}

/**
 * Puts `replacement` in place of the first range of `lines`, and removes each
 * other range. Each other line stays as it was, except a blank line that keeps
 * the next text apart from the replacement, or a doubled blank line where a
 * range was.
 */
function spliceRanges(
  lines: string[],
  ranges: Array<[number, number]>,
  replacement: string[],
): string {
  const out: string[] = []
  let at = 0
  ranges.forEach(([start, end], index) => {
    out.push(...lines.slice(at, start))
    let skip = end
    const nextLine = lines[end]
    if (index === 0 && replacement.length > 0) {
      out.push(...replacement)
      if (nextLine !== undefined && nextLine.trim() !== "") out.push("")
    } else if (
      (out.length === 0 || out.at(-1)?.trim() === "") &&
      nextLine?.trim() === ""
    ) {
      // Keep one blank line where the range was, and no blank line at the
      // end of the file.
      if (end < lines.length - 1) skip += 1
      else while (out.at(-1)?.trim() === "") out.pop()
    }
    at = skip
  })
  out.push(...lines.slice(at))
  return out.join("\n")
}

/**
 * The line ranges (start, end) of each memory section: the fenced block of
 * an older CLI, or the heading with the pointer paragraph after it. The
 * pointer starts with its known first line and ends at a blank line, a
 * heading, or after its known last line. A heading with no pointer after it
 * is a section of the heading line only, so a person's text stays.
 */
function memorySectionRanges(lines: string[]): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  let i = 0
  while (i < lines.length) {
    const fenceEnd = legacyFenceEnd(
      lines,
      i,
      (word) => `<!-- ${word} ctxpipe-memory-capture -->`,
    )
    if (fenceEnd !== null) {
      ranges.push([i, fenceEnd])
      i = fenceEnd
      continue
    }
    const line = lines[i]?.trim() ?? ""
    if (line === MEMORY_SECTION_HEADING) {
      let next = i + 1
      while (next < lines.length && lines[next]?.trim() === "") next++
      if (lines[next]?.trimEnd() !== POINTER_LINES[0]) {
        ranges.push([i, i + 1])
        i += 1
        continue
      }
      while (
        next < lines.length &&
        lines[next]?.trim() !== "" &&
        !lines[next]?.startsWith("#")
      ) {
        next++
        if (lines[next - 1]?.trimEnd() === POINTER_LINES.at(-1)) break
      }
      ranges.push([i, next])
      i = next
      continue
    }
    i++
  }
  return ranges
}

/**
 * Puts `replacement` in place of the first memory section of `text`, and
 * removes each other one (a teammate's older CLI can add a fenced block next
 * to the plain section). An empty `replacement` removes each section. Each
 * other line stays as it was, except a blank line that keeps the next text
 * apart from the section, or a doubled blank line where a section was. Null
 * when the text has no memory section.
 */
function replaceMemorySection(
  text: string,
  replacement: string,
): string | null {
  const lines = text.split("\n")
  const ranges = memorySectionRanges(lines)
  if (ranges.length === 0) return null
  return spliceRanges(lines, ranges, replacement ? [replacement] : [])
}

/** The events of our Codex hooks. */
const CODEX_HOOK_EVENTS = ["UserPromptSubmit", "Stop"] as const

/** Our Codex hook entry of one event. Init finds it again by its `command` line. */
function codexHookEntry(
  event: (typeof CODEX_HOOK_EVENTS)[number] | "SessionStart",
  script: string | null,
): string[] {
  return [
    `[[hooks.${event}]]`,
    `[[hooks.${event}.hooks]]`,
    'type = "command"',
    `command = ${JSON.stringify(observe(script, "codex", event))}`,
  ]
}

/** Our Codex hook entries: the prompt hook and the reply hook (ADR-024). */
function codexHooksToml(script: string | null): string[] {
  return CODEX_HOOK_EVENTS.flatMap((event) => codexHookEntry(event, script))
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

/**
 * Remove our hooks of the events that older versions hooked (tool dumps,
 * edits, and the Stop hook). Init does this also when another capture hook
 * stays, and it keeps the handlers of other tools.
 */
function stripRetiredHooks(
  hooks: Record<string, unknown>,
  events: string[],
  script: string | null,
): void {
  for (const key of events) {
    if (!Array.isArray(hooks[key])) continue
    const kept = (hooks[key] as unknown[])
      .map((entry) => stripCtxpipeFromHookEntry(entry, script))
      .filter((entry): entry is NonNullable<typeof entry> => entry != null)
    if (kept.length === 0) delete hooks[key]
    else hooks[key] = kept
  }
}

/**
 * The `hooks` of a host's settings with our hooks in them. With another
 * capture hook, init adds none of ours, and it also strips our hooks of the
 * `retired.foreign` events.
 */
function mergeHooks(
  existing: Record<string, unknown>,
  ours: Record<string, unknown[]>,
  retired: { always: string[]; foreign: string[] },
  script: string | null,
): Record<string, unknown> {
  const hooks: Record<string, unknown> = isObject(existing.hooks)
    ? { ...existing.hooks }
    : {}
  const foreign = hasForeignCaptureHook(existing.hooks, script)
  if (!foreign) {
    for (const [key, entries] of Object.entries(ours)) {
      const prev = Array.isArray(hooks[key]) ? (hooks[key] as unknown[]) : []
      hooks[key] = dedupeHookEntries(prev, entries, script)
    }
  }
  stripRetiredHooks(
    hooks,
    foreign ? [...retired.always, ...retired.foreign] : retired.always,
    script,
  )
  return hooks
}

function mergeCursorHooks(
  existing: Record<string, unknown>,
  script: string | null,
): Record<string, unknown> {
  return {
    ...existing,
    version: typeof existing.version === "number" ? existing.version : 1,
    hooks: mergeHooks(
      existing,
      cursorHooks(script),
      {
        always: ["afterFileEdit", "postToolUse", "stop", "sessionStart"],
        foreign: [],
      },
      script,
    ),
  }
}

function mergeClaudeHooks(
  existing: Record<string, unknown>,
  script: string | null,
): Record<string, unknown> {
  // Our `Stop` hook is the reply hook. With another capture hook, a `Stop`
  // hook of ours is the retired `finalize` of an older init.
  return {
    ...existing,
    hooks: mergeHooks(
      existing,
      hookGroups(script, "claude", ["UserPromptSubmit", "Stop"]),
      { always: ["PostToolUse", "SessionStart"], foreign: ["Stop"] },
      script,
    ),
  }
}

/**
 * Gemini CLI hooks in `settings.json`: `BeforeAgent` runs after the person
 * submits a prompt. Gemini CLI has no runner, so no reply hook (ADR-024).
 */
function buildGeminiHooksOperation({
  path,
  context,
}: {
  path: string
  context: OperationContext
}): WriteJsonOperation {
  return {
    type: "write-json",
    path,
    description: `install Gemini CLI capture hooks at ${relativePath(path, context.cwd)}`,
    content(existing = {}) {
      return {
        ...existing,
        hooks: mergeHooks(
          existing,
          hookGroups(context.captureScript, "gemini", ["BeforeAgent"]),
          { always: ["SessionStart"], foreign: [] },
          context.captureScript,
        ),
      }
    },
  }
}

function upsertInstructionMarkdown(
  existing: string | null | undefined,
  scope: "repo" | "user",
): string {
  const prev = existing ?? ""
  const section = memorySection(scope)
  const replaced = replaceMemorySection(prev, section)
  if (replaced !== null) return replaced
  if (!prev.trim()) return `${section}\n`
  return `${prev.trimEnd()}\n\n${section}\n`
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

/**
 * Removes our `SessionStart` hook of an older init from the lines of a Codex
 * config (ADR-024, CTX-2224): its `[[hooks.SessionStart.hooks]]` table, and
 * the `[[hooks.SessionStart]]` group above it when no other hook stays in
 * that group.
 */
function removeCodexSessionStart(lines: string[], script: string | null) {
  const table = (line: string | undefined) =>
    /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/.exec(line ?? "")?.[1]
  for (let i = lines.length - 1; i >= 0; i--) {
    if (table(lines[i]) !== "hooks.SessionStart.hooks") continue
    let end = i + 1
    while (end < lines.length && table(lines[end]) === undefined) end++
    const body = lines.slice(i + 1, end)
    if (
      !body.some(
        (line) =>
          /^\s*command\s*=/.test(line) && commandIsCtxpipeCapture(line, script),
      )
    )
      continue
    let start = i
    let group = i - 1
    while (group >= 0 && table(lines[group]) === undefined) group--
    // The group goes too when it holds no other hook: no hook table before
    // ours (the nearest table is the group) and none after it.
    if (
      table(lines[group]) === "hooks.SessionStart" &&
      table(lines[end]) !== "hooks.SessionStart.hooks"
    )
      start = group
    // A blank line or a comment after the last key stays with the next table.
    while (end > i + 1 && /^\s*(#.*)?$/.test(lines[end - 1] ?? "")) end--
    lines.splice(start, end - start)
    i = start
  }
}

function upsertCodexConfigToml(
  existing: string | null | undefined,
  script: string | null,
): string {
  const commands = activeTomlCommands(existing ?? "")
  if (commands.some((cmd) => isForeignCaptureCommand(cmd, script))) {
    return existing ?? ""
  }
  const block = codexHooksToml(script)
  const lines = (existing ?? "").split("\n")
  // Remove the fenced block of an older CLI (also a lone comment line), and
  // put our entry where it was.
  const fences: Array<[number, number]> = []
  for (let i = 0; i < lines.length;) {
    const end = legacyFenceEnd(
      lines,
      i,
      (word) => `# ${word} ctxpipe-memory-capture`,
    )
    if (end === null) i++
    else {
      fences.push([i, end])
      i = end
    }
  }
  if (fences.length > 0) return spliceRanges(lines, fences, block)
  // Each entry of ours is the `command =` line of a hook of its event that
  // runs our capture command. Rewrite only that line, so a key that a person
  // added stays, and add an entry that is missing.
  const missing: string[] = []
  for (const event of CODEX_HOOK_EVENTS) {
    const entry = codexHookEntry(event, script)
    let table = ""
    const ours = lines.findIndex((line) => {
      const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/.exec(line)
      if (header?.[1]) table = header[1]
      return (
        table === `hooks.${event}.hooks` &&
        /^\s*command\s*=/.test(line) &&
        commandIsCtxpipeCapture(line, script)
      )
    })
    if (ours >= 0) lines[ours] = entry.at(-1) ?? ""
    else missing.push(...entry)
  }
  removeCodexSessionStart(lines, script)
  const prev = lines.join("\n")
  if (missing.length === 0) return prev
  if (!prev.trim()) return `${missing.join("\n")}\n`
  return `${prev.trimEnd()}\n\n${missing.join("\n")}\n`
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
  /** Picks the memory instructions that the section points to: the repository's or the user's. */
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
export function hookApprovalOperations(hookOps: Operation[]): Operation[] {
  const writes = (path: RegExp) =>
    hookOps.some(
      (op) =>
        op.type === "write-text" && path.test(op.path) && operationChanges(op),
    )
  const ops: Operation[] = []
  if (writes(/[\\/]\.codex[\\/]config\.toml$/)) {
    ops.push({
      type: "manual",
      description: "approve the memory hooks in Codex with /hooks",
      detail:
        "Codex: trust the project, then approve the memory hooks in /hooks. Codex skips the hooks until you approve them.",
    })
  }
  if (writes(/[\\/](\.clinerules[\\/]hooks|Cline[\\/]Hooks)[\\/]/)) {
    ops.push({
      type: "manual",
      description: "turn on the memory hooks in Cline",
      detail:
        "Cline: keep Enable Hooks on in the Cline feature settings, and trust the workspace. Cline runs no hook of a workspace that is not trusted, and it runs these hooks only on macOS and Linux.",
    })
  }
  return ops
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

  if (clients.includes("antigravity")) {
    for (const s of scopes) {
      const ctx = scopeContext(context, s)
      ops.push(
        buildAntigravityHooksOperation({
          path:
            s === "repo"
              ? join(ctx.cwd, ".agents", "hooks.json")
              : join(ctx.homeDir, ".gemini", "config", "hooks.json"),
          context: ctx,
        }),
        buildInstructionFileOperation({
          // The Antigravity rules docs name `~/.gemini/GEMINI.md` as a global
          // rules file of the app, the CLI and the IDE. Gemini CLI reads it
          // too, and both kits write the same block.
          path:
            s === "repo"
              ? join(ctx.cwd, "AGENTS.md")
              : join(ctx.homeDir, ".gemini", "GEMINI.md"),
          context: ctx,
          label: s === "repo" ? "Antigravity" : "Antigravity user",
          scope: s,
        }),
      )
    }
  }

  if (clients.includes("cline")) {
    for (const s of scopes) {
      const ctx = scopeContext(context, s)
      const root =
        s === "repo"
          ? join(ctx.cwd, ".clinerules")
          : join(ctx.homeDir, "Documents", "Cline")
      // Cline also reads one legacy `.clinerules` file, but the kit needs the
      // folder of that name.
      if (existsSync(root) && !statSync(root).isDirectory()) {
        ops.push({
          type: "manual",
          description: `move the Cline rules file ${relativePath(root, ctx.cwd)} into a folder`,
          detail: `Cline: ${relativePath(root, ctx.cwd)} is a file, but Cline keeps its hooks and rules in a folder of that name. Move the file into such a folder (for example as .clinerules/rules.md), then run memory init again.`,
        })
        continue
      }
      // Only the prompt hook: Cline has no runner, so no reply hook
      // (ADR-024). The task-start hooks of an older init go (CTX-2224).
      const hookPath = (name: string) =>
        join(root, s === "repo" ? "hooks" : "Hooks", name)
      const hookText = (path: string) =>
        existsSync(path) ? readFileSync(path, "utf8") : undefined
      const path = hookPath("UserPromptSubmit")
      const own = hookText(path)
      if (own !== undefined && !isOurClineHook(own)) {
        // A hook of the person with the same name stays as it is. One that
        // already runs capture needs no step.
        if (!own.includes("memory capture"))
          ops.push({
            type: "manual",
            description: `keep your Cline hook ${relativePath(path, ctx.cwd)}`,
            detail: `Cline: ${relativePath(path, ctx.cwd)} is your own hook, so init did not change it. For memory capture, add this command to it: ${observe(ctx.captureScript, "cline", "UserPromptSubmit")}`,
          })
      } else {
        ops.push({
          type: "write-text",
          path,
          executable: true,
          description: `install the Cline UserPromptSubmit capture hook at ${relativePath(path, ctx.cwd)}`,
          content: () => clineHook(ctx.captureScript, "UserPromptSubmit"),
        })
      }
      for (const name of ["TaskStart", "TaskResume"]) {
        const retired = hookPath(name)
        const text = hookText(retired)
        if (text === undefined || !isOurClineHook(text)) continue
        ops.push({
          type: "remove-path",
          path: retired,
          description: `remove the retired Cline ${name} hook at ${relativePath(retired, ctx.cwd)}`,
        })
      }
      ops.push(
        buildInstructionFileOperation({
          path: join(root, s === "repo" ? "" : "Rules", "ctxpipe-memory.md"),
          context: ctx,
          label: s === "repo" ? "Cline" : "Cline user",
          scope: s,
        }),
      )
    }
  }

  if (clients.includes("gemini")) {
    for (const s of scopes) {
      const ctx = scopeContext(context, s)
      const root = s === "repo" ? ctx.cwd : ctx.homeDir
      ops.push(
        buildGeminiHooksOperation({
          path: join(root, ".gemini", "settings.json"),
          context: ctx,
        }),
        // Gemini CLI reads GEMINI.md, not AGENTS.md.
        buildInstructionFileOperation({
          path:
            s === "repo"
              ? join(root, "GEMINI.md")
              : join(root, ".gemini", "GEMINI.md"),
          context: ctx,
          label: s === "repo" ? "Gemini CLI" : "Gemini CLI user",
          scope: s,
        }),
      )
    }
  }

  if (clients.includes("cursor")) {
    for (const s of scopes) {
      const ctx = scopeContext(context, s)
      if (s === "repo") {
        ops.push(
          buildCursorHooksOperation({
            path: resolve(ctx.cwd, ".cursor", "hooks.json"),
            context: ctx,
          }),
          // Cursor reads the pointer in AGENTS.md (ADR-024, CTX-2224).
          buildInstructionFileOperation({
            path: resolve(ctx.cwd, "AGENTS.md"),
            context: ctx,
            label: "Cursor",
            scope: "repo",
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
        // In a repository, the pointer goes only to AGENTS.md, which Claude
        // Code reads with no CLAUDE.md (ADR-024, CTX-2224); never create
        // CLAUDE.md, which would switch that off. The user rule imports the
        // one copy of the user instructions: Claude Code loads the import of a
        // user memory file at launch, with no tool call and no approval dialog
        // (https://code.claude.com/docs/en/memory).
        s === "repo"
          ? buildInstructionFileOperation({
              path: resolve(ctx.cwd, "AGENTS.md"),
              context: ctx,
              label: "Claude Code",
              scope: "repo",
            })
          : {
              type: "write-text",
              path: rulePath,
              description: `install Claude Code memory rule at ${relativePath(rulePath, ctx.cwd)}`,
              content: () => `@${memoryRulePath("user")}\n`,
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

  // The user-scope rules and instruction files point to one copy of the
  // instructions in the home directory, as the repository files do to
  // MEMORY_RULE_PATH.
  if (scopes.includes("user") && clients.some((c) => c !== "cursor")) {
    const rulePath = join(context.homeDir, MEMORY_RULE_PATH)
    ops.push({
      type: "write-text",
      path: rulePath,
      description: `install the memory instructions at ${relativePath(rulePath, context.cwd)}`,
      content: () => AI_MEMORY_RULE_BODY,
    })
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
