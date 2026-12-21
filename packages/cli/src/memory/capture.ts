import { createHash, randomUUID } from "node:crypto"
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join, relative } from "node:path"

import { isObject } from "../mcp/json.js"
import {
  appendPersonal,
  deleteOldSessions,
  isJudgeHost,
  judgeRoute,
  type JudgeStart,
  personalCandidates,
  personalFile,
  stopJudge,
} from "./judge.js"
import { resolveEventsRoot, resolveRepoRoot } from "./paths.js"
import { recordRun } from "./repeated-runs.js"

export { resolveRepoRoot } from "./paths.js"

export type CaptureHost =
  | "cursor"
  | "claude"
  | "codex"
  | "opencode"
  | "vscode"
  | "devin"
  | "gemini"
  | "cline"
  | "antigravity"
  | "unknown"

type ClassificationKind = "lesson" | "decision" | "glossary" | "personal"

type Classification = {
  kind: ClassificationKind
  destination: string
  /** Only the sentences of the text that hold a cue of this kind. */
  excerpt: string
}

/** A person who corrects an agent; it counts also in a question or with a time word. */
const CORRECTION =
  /\bI('ve| have)? (already )?(told|said|gave|asked) you\b|\bas I said\b|\bI already (told|said|gave|approved)\b/i

/**
 * Cues of a person who states a lasting rule or corrects an agent. They are
 * tuned on the hand-labeled prompts of the CTX-1852 baseline; the second
 * 2026-12-01 amendment of ADR-024 gives the measure, and its 2026-12-06
 * amendment adds the fact and wish cues.
 */
const CLASSIFIERS: Array<{
  kind: ClassificationKind
  /** No destination: the user instructions of the host (personalDestination). */
  destination?: string
  patterns: RegExp[]
}> = [
  // How the agent works for the person: when it asks, escalates, reports or
  // bothers them. It is the person's own preference, not a rule of the
  // repository, so it goes to the user instructions of the host
  // (personalDestination). It comes first: "don't ask me" is also a lesson cue.
  {
    kind: "personal",
    patterns: [
      /\b(ask|bother) me\b|\b(escalated?|report)\b[^.!?\n]{0,40}\bto me\b|\btell me when\b/i,
      // Only an ask of the agent: "the bot asks for approval" is a repository rule.
      /\byou\b[^.!?\n]{0,40}\bask(ing)? (me )?for (permission|approval|confirmation)\b/i,
      /\bneed (\w+ )?from me\b/i,
    ],
  },
  {
    kind: "lesson",
    destination: ".ai/memory/lessons-learned.md",
    patterns: [
      /\bfrom now on\b/i,
      /\bmake sure you\b/i,
      /\bprefer\b.{0,80}\binstead of\b/i,
      /\b(always|never) (give|use|run|merge|ask|put|store|pin|commit|colocate|prefer|pass)\b/i,
      /\b(don'?t|do not|never|stop)\b[^.!?\n]{0,60}\b(again|ask(ing)?|use|using|run|pin|add|commit|push|store|deploy|wait|put|give|list|flag|invent|over\w+)\b/i,
      /\bwe (don'?t|do not|never) (want|use|need|rely|pay|store|deploy|run)\b/i,
      /\b(should never|must never|(shouldn'?t|should not) (be|have|need|exist|even))\b/i,
      /\byou should (have|be able|commit|ask|remove|fix|use|merge)\b/i,
      CORRECTION,
      /\bI didn'?t ask for\b/i,
      /\bwhy (did|do|are) you (ask|add|stop|need)/i,
      /\b(it'?s|that'?s) (a bug|wrong|nonsense|an old instruction|the wrong)\b/i,
      /\b(keep (working|iterating)|just (merge|do))\b/i,
    ],
  },
  {
    kind: "decision",
    destination: ".ai/memory/decisions/",
    patterns: [/\b(we (decided|chose|picked)|decision:)/i],
  },
  // A rule that a person states as a fact or a wish, not as a command. It
  // comes after the decision cue: a decision often holds such a phrase too
  // ("we decided to no longer …"), and it belongs in decisions/.
  {
    kind: "lesson",
    destination: ".ai/memory/lessons-learned.md",
    patterns: [
      // Each cue lists only the words that added a rule on the replay; an
      // open verb or subject kept more false candidates than rules
      // (CTX-1849, step 3).
      /\b(shouldn'?t|should not) (use|run|require|go|depend|call|touch|change)\b/i,
      /\b(it|they) should (be(?! (fine|ok|okay|done|back|ready|fixed)\b)|use|live|have|apply|sit|come|go|run|stay)\b/i,
      /\b(I (don'?t |do not )?|we )want to (run|keep|use|write|do|get|allow|compare|have|ship|release|publish|deploy)\b/i,
      /\b(already|been) (deleted|removed|retired)\b/i,
      // Only a retired thing: a bare "no longer" or "anymore" also matches a
      // bug report such as "the page no longer loads".
      /\bno longer (used|needed|supported|in use)\b/i,
      /\bI allow\b/i,
      /\bmake sure (all|that|we)\b/i,
    ],
  },
  {
    kind: "glossary",
    destination: ".ai/memory/glossary.md",
    patterns: [
      /\b(we call (this|that)|means in this (project|repo))\b/i,
      /\b(add|put|record)\b[^.\n]{0,60}\b(to|in) the glossary\b/i,
    ],
  },
]

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/<private>[\s\S]*?<\/private>/gi, "[REDACTED]"],
  [
    /\b(api[_-]?key|secret|token|password|passwd|authorization)\s*[:=]\s*['"]?[^\s'"]+/gi,
    "$1=[REDACTED_SECRET]",
  ],
  [/\bBearer\s+[A-Za-z0-9._\-+=/]+/gi, "Bearer [REDACTED_SECRET]"],
  [/\bsk-(?:ant|proj)-[A-Za-z0-9_-]+/g, "[REDACTED_SECRET]"],
  // A GitHub token; the installation token form can hold "." between its parts.
  [
    /\bgh[pousr]_[A-Za-z0-9_-]{1,4096}(?:\.[A-Za-z0-9_-]{1,4096}){0,8}/g,
    "[REDACTED_SECRET]",
  ],
  [/\bgithub_pat_[A-Za-z0-9_]+/g, "[REDACTED_SECRET]"],
  [/\bAKIA[0-9A-Z]{16}/g, "[REDACTED_SECRET]"],
  [/\bAIza[0-9A-Za-z_-]{35}/g, "[REDACTED_SECRET]"],
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[REDACTED_SECRET]"],
  [
    /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+@[^\s"'<>]+/gi,
    "[REDACTED_CONNECTION_STRING]",
  ],
]

/** Redact secrets, and cut the text at `max` characters. */
export function redactText(
  input: string,
  max = 2000,
): { text: string; redacted: boolean } {
  let text = input
  let redacted = false
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    const next = text.replace(pattern, replacement)
    if (next !== text) redacted = true
    text = next
  }
  if (text.length > max) text = `${text.slice(0, max)}…`
  return { text, redacted }
}

/**
 * The text with each quoted string ("…" or “…”) replaced. A quoted string can
 * wrap a line, but a blank line ends it.
 */
export function replaceQuotedStrings(
  text: string,
  replace: (quoted: string) => string,
): string {
  return text.replace(
    /"(?:[^"\\\n]|\\.|\n(?!\s*\n))*"|“(?:[^”\n]|\n(?!\s*\n))*”/g,
    replace,
  )
}

/** The text without its code fences and `>` quote lines: text that the person quotes, not states. */
export function withoutQuotedBlocks(input: string): string {
  return input.replace(
    /^\s*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^\s*\1[^\n]*$|(?![\s\S]))|^\s*>[^\n]*$/gm,
    "",
  )
}

/**
 * Classify a person's statement as one kind: the first kind whose cue matches.
 * One statement gives one candidate, and its excerpt keeps only the sentences
 * that hold a cue, not the task text around them.
 */
export function classifyText(
  input: string,
  host: CaptureHost = "unknown",
): Classification | undefined {
  // Text that the person quotes, not states: a code fence and a "> " quote
  // line go. A quoted string ("…" or “…”) becomes a token with no space and no
  // punctuation, so that no cue, time word or sentence end matches in it; the
  // excerpt gets it back. A quoted string can wrap a line, but a blank line
  // ends it.
  const quoted: string[] = []
  const text = replaceQuotedStrings(
    withoutQuotedBlocks(input),
    (q) => `\ue000${quoted.push(q) - 1}\ue000`,
  )
  // A blank line or a list item starts a new part; a line break inside a part
  // only wraps a sentence. A sentence ends at "!" or "?" before a space. It
  // ends at "." before a space and a character that is not a lowercase letter,
  // but not after "e.g." or a similar abbreviation.
  const sentences = text
    .split(/\n\s*\n|\n(?=\s*(?:[-*•]|\d+[.)])\s)/)
    .flatMap((part) =>
      part
        .replace(/\s+/g, " ")
        .split(
          /(?<=[!?])\s+|(?<=\.)(?<!\b(?:e\.g|i\.e|etc|vs|cf)\.)\s+(?=[^a-z])/,
        ),
    )
    .map((sentence) => sentence.trim())
    .filter(Boolean)
  // A rule lasts: a question, or a sentence that is limited in time ("now"
  // but not "from now on", "yet", "today") or names a ticket or a pull
  // request, holds none. A correction is a rule also in that form.
  const lasts = (t: string) =>
    CORRECTION.test(t) ||
    !(
      /\?$/.test(t) ||
      /\b(now|yet|today)\b/i.test(t.replace(/\bfrom now on\b/gi, "")) ||
      /\b[A-Z][A-Z0-9]*-\d+\b|#\d+\b|\bPR \d+\b/.test(t)
    )
  // A cued line that ends with ":" introduces the list items after it. An
  // item that has no cue of its own lasts only when that line lasts too.
  const isItem = (t: string) => /^(?:[-*•]|\d+[.)])\s/.test(t)
  // The first kind whose cue matches a lasting sentence wins: a kind whose
  // cued sentences all fail (a personal question) does not hide a rule of a
  // later kind.
  for (const c of CLASSIFIERS) {
    // A cue matches the text with its line breaks: a cue that runs over a
    // line break made more false candidates than rules on the replay (ADR-024).
    if (!c.patterns.some((p) => p.test(text))) continue
    // The excerpt uses every cue of the chosen kind: a kind can have one
    // group before the decision cue and one after it.
    const patterns = CLASSIFIERS.filter((k) => k.kind === c.kind).flatMap(
      (k) => k.patterns,
    )
    const hit = (t: string) => patterns.some((p) => p.test(t))
    let cued: string[] = []
    let anyCue = false
    let lead = ""
    for (const s of sentences) {
      if (!isItem(s)) lead = s
      const fromLead = !hit(s) && isItem(s) && lead.endsWith(":") && hit(lead)
      if (!hit(s) && !fromLead) continue
      anyCue = true
      if (lasts(s) && (!fromLead || lasts(lead))) cued.push(s)
    }
    if (!anyCue) {
      // The cue spans a sentence end: keep the first two sentences that hold it.
      const i = sentences.findIndex((s, j) =>
        hit(`${s} ${sentences[j + 1] ?? ""}`),
      )
      const span = (i >= 0 ? sentences.slice(i, i + 2) : sentences).join(" ")
      if (lasts(span)) cued = [span]
    }
    if (cued.length === 0) continue
    return {
      kind: c.kind,
      destination: c.destination ?? personalDestination(host),
      excerpt: cued
        .join(" ")
        .replace(
          /\ue000(\d+)\ue000/g,
          (_, n: string) => quoted[Number(n)] ?? "",
        )
        .slice(0, 700),
    }
  }
  return undefined
}

/** The first workspace root that a host payload names. */
export function extractWorkspaceCwd(
  payload: Record<string, unknown>,
): string | undefined {
  for (const key of [
    "workspace_roots",
    "workspaceRoots",
    "workspaceRoot",
    "workspace_root",
    // Antigravity; its `cwd` is empty when the conversation has no workspace.
    "workspacePaths",
    "cwd",
    "project_dir",
    "projectDir",
    "root",
  ]) {
    const value = payload[key]
    for (const v of Array.isArray(value) ? value : [value]) {
      if (typeof v === "string" && v.trim()) return v.trim()
    }
  }
  return undefined
}

function ensureEventsDir(repoRoot: string): string {
  const root = resolveEventsRoot(repoRoot)
  mkdirSync(root, { recursive: true })
  const keep = join(root, ".gitkeep")
  if (!existsSync(keep)) writeFileSync(keep, "")
  // The inbox can be in the main checkout, whose .gitignore may lack the
  // events rule of `memory init`: this file keeps the candidates out of git.
  const ignore = join(root, ".gitignore")
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n!.gitkeep\n")
  return root
}

function extractPrompt(payload: Record<string, unknown>): string {
  // Cline: `userPromptSubmit.prompt`.
  const cline = payload.userPromptSubmit
  if (isObject(cline) && typeof cline.prompt === "string") return cline.prompt
  const keys = [
    "prompt",
    // Antigravity.
    "lastUserInput",
    "userPrompt",
    "user_prompt",
    "message",
    "text",
    "content",
    "transcript",
  ]
  for (const k of keys) {
    const extracted = extractTextish(payload[k])
    if (extracted) return extracted
  }
  return ""
}

/** Pull user-visible text out of Cursor's string or nested { content: [{ text }] } shapes. */
function extractTextish(value: unknown, depth = 0): string {
  if (depth > 5 || value == null) return ""
  if (typeof value === "string") return value.trim() ? value : ""
  if (typeof value === "number" || typeof value === "boolean") return ""
  if (Array.isArray(value)) {
    return value
      .map((item) => extractTextish(item, depth + 1))
      .filter(Boolean)
      .join("\n")
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>
    for (const key of ["text", "content", "prompt", "message"]) {
      const nested = extractTextish(obj[key], depth + 1)
      if (nested) return nested
    }
  }
  return ""
}

function isUserPromptEvent(eventType: string): boolean {
  // Gemini CLI: `BeforeAgent` runs after the person submits a prompt.
  // Antigravity: `PreInvocation` runs before each model call, with the
  // latest prompt of the person.
  return /^(beforeSubmitPrompt|UserPromptSubmit|BeforeAgent|PreInvocation)$/i.test(
    eventType.trim(),
  )
}

/**
 * Only a candidate from a person's prompt counts. The Stop and tool hooks of an
 * older init wrote assistant text and tool dumps: the review hides them, and
 * they must not hide the same rule when a person states it.
 */
function isPromptCandidate(c: Record<string, unknown>): boolean {
  return isUserPromptEvent(String(c.sourceEventType ?? ""))
}

function excerptDedupKey(kind: string, excerpt: string): string {
  return createHash("sha256")
    .update(`${kind}\n${excerpt.trim()}`)
    .digest("hex")
    .slice(0, 16)
}

function existingExcerptKeys(repoRoot: string): Set<string> {
  const keys = new Set<string>()
  const { candidates } = readCandidates(repoRoot)
  for (const c of candidates) {
    if (!isPromptCandidate(c)) continue
    const kind = String(c.kind ?? "")
    const excerpt = String(c.excerpt ?? "")
    if (kind && excerpt) keys.add(excerptDedupKey(kind, excerpt))
  }
  return keys
}

type ObserveResult = {
  wrote: boolean
  /** The session whose judge the hook starts, instead of the cues. */
  judge?: JudgeStart
}

function isJsonObject(text: string): boolean {
  if (!/^\s*\{[\s\S]*\}\s*$/.test(text)) return false
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

/** Text of a person's prompt that no capture takes: an envelope, or memory upkeep. */
function isMachineText(prompt: string): boolean {
  return (
    // An orchestrator or harness envelope (`<paseo-system …>`,
    // `<task-notification>`, `<system-reminder>`, slash-command output) starts
    // with a tag; a person's prompt does not. Envelopes were 33% of all
    // candidates in the CTX-1852 baseline.
    /^\s*<[A-Za-z][\w-]*[\s/>]/.test(prompt) ||
    // An orchestrator envelope after the text: since 2026-12-01, Paseo ends
    // each message from an agent or a schedule with `<paseo-message kind=… />`.
    // The tag name ends in -message, -system or -notification, and it has
    // attributes. The hook payload has no other sign of the sender (ADR-024).
    // An attribute value is free text, such as the title of an agent, and can
    // hold a ">".
    /(?:^|\n)\s*<[A-Za-z][\w-]*-(?:message|system|notification)\s+[\w-]+=(?:[^<>"]|"[^"]*")*\/>\s*$/.test(
      prompt,
    ) ||
    // Claude Code sends a subagent's final report as a prompt, also after other text.
    /^<agent-message\b/m.test(prompt) ||
    // A JSON object, such as a webhook payload.
    isJsonObject(prompt) ||
    // A comment that a tracker app relays: its first line names the comment
    // and its author, and the text follows.
    /^\s*New comment (?:on|by|from)\b[^\n]*:\s*\n/i.test(prompt) ||
    // The text that `memory capture digest` prints; an agent may echo it.
    /Memory candidates \(/i.test(prompt) ||
    // A capture command or a capture skill call; a rule about capture is not upkeep.
    /\bmemory capture (promote|dismiss|summary|digest|judge|observe|finalize)\b|memory-capture\.sh|\/capture-(adr|lesson|glossary|decision)\b/i.test(
      prompt,
    )
  )
}

/**
 * The user instructions file of the host, which holds a person's own
 * preferences. Neither the kit nor an agent writes it: only the person copies a
 * line from the private inbox into it (ADR-024, CTX-2206).
 */
export function personalDestination(host: CaptureHost): string {
  if (host === "claude")
    return `${process.env.CLAUDE_CONFIG_DIR || "~/.claude"}/CLAUDE.md`
  if (host === "codex")
    return `${process.env.CODEX_HOME || "~/.codex"}/AGENTS.md`
  if (host === "opencode") return "~/.config/opencode/AGENTS.md"
  if (host === "gemini") return "~/.gemini/GEMINI.md"
  if (host === "cline") return "~/Documents/Cline/Rules/ctxpipe-memory.md"
  if (host === "antigravity") return "~/.gemini/GEMINI.md"
  return "the user instructions of your agent host"
}

/**
 * Record a candidate when a person's prompt states a rule or a correction,
 * or name the session whose judge the hook starts.
 * Every other event writes nothing: in the CTX-1852 baseline, the assistant's
 * Stop text alone was 45% of the candidates (ADR-024).
 */
export function observeCapture(opts: {
  host: CaptureHost
  eventType: string
  payload: Record<string, unknown>
  cwd?: string
  /** The host of the hook command (`--host`), before capture finds the host that runs it. */
  hookHost?: CaptureHost
}): ObserveResult {
  const none: ObserveResult = { wrote: false }
  if (!isUserPromptEvent(opts.eventType)) return none
  const prompt = extractPrompt(opts.payload)
  const repoRoot = resolveRepoRoot(
    opts.cwd ?? extractWorkspaceCwd(opts.payload) ?? process.cwd(),
  )
  const sessionId =
    (typeof opts.payload.sessionId === "string" && opts.payload.sessionId) ||
    (typeof opts.payload.session_id === "string" && opts.payload.session_id) ||
    (typeof opts.payload.conversation_id === "string" &&
      opts.payload.conversation_id) ||
    // Cline names a task, and Antigravity a conversation.
    (typeof opts.payload.taskId === "string" && opts.payload.taskId) ||
    (typeof opts.payload.conversationId === "string" &&
      opts.payload.conversationId) ||
    "unknown"
  // The id of the prompt: Claude Code `prompt_id`, Codex `turn_id`, Cursor
  // `generation_id`. Two copies of the hook record a prompt once.
  const promptId = ["prompt_id", "turn_id", "generation_id"]
    .map((key) => opts.payload[key])
    .find((value): value is string => typeof value === "string" && !!value)
  // The events of a session go 30 days after their last change (ADR-024).
  deleteOldSessions()
  if (!prompt.trim() || isMachineText(prompt)) return none
  // A scheduled agent starts each run with the same prompt: no event, no
  // judge call and no cue candidate for it (ADR-024, 2026-12-20).
  try {
    if (sessionId !== "unknown" && recordRun(repoRoot, sessionId, prompt))
      return none
  } catch {
    // The store is only a saving: the prompt still counts.
  }
  // The Claude Code hook in another host: that host has no runner, so the
  // session uses the cues, and memory doctor names the reason (ADR-024 item 8).
  const runsIn: Partial<Record<CaptureHost, string>> = {
    cursor: "Cursor",
    vscode: "GitHub Copilot",
    devin: "Devin",
  }
  const other = runsIn[opts.host]
  if (opts.hookHost === "claude" && other) {
    try {
      stopJudge(
        { sessionId, cwd: repoRoot },
        `the Claude Code hook runs in ${other}, which has no runner`,
      )
    } catch {
      // The record is only for memory doctor: the prompt still counts.
    }
  }
  // A host whose CLI can judge the session after the turn gets no cue
  // candidate: the prompt goes to the judge as a capture event (ADR-024).
  if (isJudgeHost(opts.host)) {
    const route = judgeRoute(opts.host, opts.payload, repoRoot)
    if (!("cues" in route)) {
      return {
        wrote: false,
        judge: {
          host: opts.host,
          sessionId,
          cwd: repoRoot,
          prompt,
          promptId,
          route: route.id,
        },
      }
    }
    stopJudge({ sessionId, cwd: repoRoot }, route.cues)
  }

  const redacted = redactText(prompt)
  const c = classifyText(redacted.text, opts.host)
  if (!c) return none
  return {
    wrote: appendCandidate(repoRoot, {
      sessionId,
      kind: c.kind,
      destination: c.destination,
      excerpt: c.excerpt,
      redacted: redacted.redacted,
      host: opts.host,
      eventType: opts.eventType,
    }),
  }
}

/**
 * Append a candidate to the inbox, unless a candidate of the same kind and
 * excerpt is in it. Returns true when it wrote one.
 */
export function appendCandidate(
  repoRoot: string,
  c: {
    sessionId: string
    kind: ClassificationKind | "repo"
    destination: string
    excerpt: string
    /** The judge's one-line rule; a cue candidate has none. */
    rule?: string
    redacted?: boolean
    host: CaptureHost
    /** The prompt event of the host; the judge reads `UserPromptSubmit` prompts. */
    eventType?: string
    /** The provider route of the session; empty on the cues or with no runner. */
    route?: string
  },
): boolean {
  if (existingExcerptKeys(repoRoot).has(excerptDedupKey(c.kind, c.excerpt)))
    return false
  const eventsDir = ensureEventsDir(repoRoot)
  const candidate = {
    schemaVersion: 1,
    candidateId: randomUUID().replace(/-/g, "").slice(0, 16),
    sessionId: c.sessionId,
    kind: c.kind,
    destination: c.destination,
    excerpt: c.excerpt,
    ...(c.rule === undefined ? {} : { rule: c.rule }),
    redactionStatus: c.redacted ? "redacted" : "clean",
    createdAt: new Date().toISOString(),
    sourceHost: c.host,
    sourceEventType: c.eventType ?? "UserPromptSubmit",
    sourceRoute: c.route ?? "",
  }
  // A personal candidate goes only to the private inbox (ADR-024).
  if (c.kind === "personal") appendPersonal(repoRoot, candidate)
  else
    appendFileSync(
      join(eventsDir, "candidates.jsonl"),
      `${JSON.stringify(candidate)}\n`,
      "utf8",
    )
  return true
}

/** One ready line of the digest: a repo candidate. */
type DigestLine = {
  candidateId: string
  /** The judge's one-line rule, or the excerpt of a cue candidate. */
  rule: string
  /** The person's own words. */
  quote: string
  destination: string
  sessionId: string
  /** The local date when capture wrote the candidate (YYYY-MM-DD). */
  date: string
}

type CaptureDigest = {
  message: string
  /** Each open repo candidate: not promoted, not dismissed, from a person's prompt. */
  lines: DigestLine[]
  parseErrors: number
}

function readCandidates(repoRoot: string): {
  candidates: Array<Record<string, unknown>>
  parseErrors: number
} {
  const path = join(resolveEventsRoot(repoRoot), "candidates.jsonl")
  if (!existsSync(path))
    return { candidates: personalCandidates(repoRoot), parseErrors: 0 }
  let parseErrors = 0
  const candidates = readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>
      } catch {
        parseErrors += 1
        return null
      }
    })
    .filter((x): x is Record<string, unknown> => x !== null)
    // A personal line of the repository inbox is not capture's: an agent in
    // the checkout wrote it. The personal candidates are private (ADR-024).
    .filter((c) => c.kind !== "personal")
    // An agent in the checkout can also write an id that holds a newline and
    // a fake digest line. Such a line counts as malformed.
    .filter((c) => {
      const ok =
        isId(c.candidateId) && (c.sessionId === undefined || isId(c.sessionId))
      if (!ok) parseErrors += 1
      return ok
    })
  return {
    candidates: [...candidates, ...personalCandidates(repoRoot)],
    parseErrors,
  }
}

/** True for the id of a candidate or a session: letters, digits, `_` and `-`. */
function isId(value: unknown): boolean {
  return typeof value === "string" && /^[\w-]{1,128}$/.test(value)
}

/** Terminal states of a candidate. A candidate in neither list is open. */
type CandidateLifecycleState = {
  promoted: string[]
  dismissed: string[]
}

function lifecyclePath(repoRoot: string): string {
  return join(resolveEventsRoot(repoRoot), "lifecycle.json")
}

function readLifecycle(repoRoot: string): CandidateLifecycleState {
  const path = lifecyclePath(repoRoot)
  if (existsSync(path)) {
    try {
      const data = JSON.parse(
        readFileSync(path, "utf8"),
      ) as Partial<CandidateLifecycleState>
      return {
        promoted: Array.isArray(data.promoted) ? data.promoted : [],
        dismissed: Array.isArray(data.dismissed) ? data.dismissed : [],
      }
    } catch {
      // fall through
    }
  }
  return { promoted: [], dismissed: [] }
}

function writeLifecycle(
  repoRoot: string,
  state: CandidateLifecycleState,
): void {
  ensureEventsDir(repoRoot)
  writeFileSync(
    lifecyclePath(repoRoot),
    JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2),
    "utf8",
  )
}

/** Mark candidates promoted into durable Markdown. */
export function markPromoted(ids: string[], opts: { cwd?: string } = {}): void {
  if (ids.length === 0) return
  const repoRoot = resolveRepoRoot(opts.cwd)
  const lifecycle = readLifecycle(repoRoot)
  const promoted = new Set([...lifecycle.promoted, ...ids])
  writeLifecycle(repoRoot, {
    promoted: [...promoted],
    dismissed: lifecycle.dismissed.filter((id) => !promoted.has(id)),
  })
}

/** Mark candidates dismissed without promoting. */
export function markDismissed(
  ids: string[],
  opts: { cwd?: string } = {},
): void {
  if (ids.length === 0) return
  const repoRoot = resolveRepoRoot(opts.cwd)
  const lifecycle = readLifecycle(repoRoot)
  const dismissed = new Set([...lifecycle.dismissed, ...ids])
  writeLifecycle(repoRoot, {
    promoted: lifecycle.promoted.filter((id) => !dismissed.has(id)),
    dismissed: [...dismissed],
  })
}

/**
 * Open candidates of the inbox: not promoted, not dismissed, and from a
 * person's prompt.
 */
export function openCandidates(repoRoot: string): {
  candidates: Array<Record<string, unknown>>
  parseErrors: number
} {
  const { candidates, parseErrors } = readCandidates(repoRoot)
  const lifecycle = readLifecycle(repoRoot)
  const closed = new Set([...lifecycle.promoted, ...lifecycle.dismissed])
  return {
    candidates: candidates.filter((c) => {
      const id = typeof c.candidateId === "string" ? c.candidateId : ""
      return id && !closed.has(id) && isPromptCandidate(c)
    }),
    parseErrors,
  }
}

/** The host and the provider route of a session on the judge. */
type SessionRoute = { host: CaptureHost; route: string }

/**
 * The candidates that a session reviews with no request (ADR-024, item 11):
 * those that came through its host and its provider route, so that a review
 * sends a quote only to the vendor and the account that received it. An
 * empty route (no runner, or the cues) matches no candidate: such a candidate
 * waits for a review that the person asks for. No personal candidate
 * matches: no host shows that a person typed its quote (ADR-024, CTX-2206).
 */
export function inAutomaticReview(
  session: SessionRoute,
): (c: Record<string, unknown>) => boolean {
  return (c) =>
    c.kind !== "personal" &&
    !!session.route &&
    c.sourceHost === session.host &&
    c.sourceRoute === session.route
}

/** The capture skill for each repository kind of a candidate. */
function captureSkill(kind: string): string {
  if (kind === "decision") return "the capture-adr skill"
  if (kind === "glossary") return "the capture-glossary skill"
  if (kind === "lesson") return "the capture-lesson skill"
  // A judged rule can be a convention or a decision.
  return "the capture-lesson skill, or capture-adr for a decision"
}

/**
 * The digest of the inbox that `memory capture digest` (and `summary`)
 * prints on request: each open repo candidate as one ready line, and the rule
 * for the agent that reviews it. No hook shows it: a Stop hook that continued
 * the turn with it cost 82% of the memory tokens and almost never produced
 * memory (ADR-024). A judged candidate holds a rule and a quote; a cue
 * candidate shows its excerpt as both.
 *
 * It never prints a personal line, only their count and their file. No host
 * shows that a person typed the quote, which can come from an issue in the
 * prompt of an unattended session, and no output of a command shows that a
 * person reads it. So only the person opens that file (ADR-024, CTX-2206).
 */
export function digestCapture(
  opts: {
    cwd?: string
    /** Only the candidates of this host and route (ADR-024, the review line). */
    session?: SessionRoute
  } = {},
): CaptureDigest {
  const repoRoot = resolveRepoRoot(opts.cwd)
  const { candidates: all, parseErrors } = openCandidates(repoRoot)
  const { session } = opts
  const repo = all.filter((c) => c.kind !== "personal")
  const personal = all.length - repo.length
  const open = session ? all.filter(inAutomaticReview(session)) : repo
  const others = repo.length - open.length
  // The path under `~`: the review sends it to the provider, and the home
  // folder can name the account of the person.
  const file = join("~", relative(homedir(), personalFile(repoRoot)))
  const waitLines = [
    // The candidates of another agent or login wait for the person's request.
    ...(others > 0
      ? [
          `${others} more candidate(s) came through another agent or login. Review them only when the person asks for them: \`memory capture digest\`.`,
        ]
      : []),
    ...(personal > 0
      ? [
          `${personal} personal line(s) wait for the person in ${file}. Only the person opens that file. Do not open it, and do not write a personal line to any file.`,
        ]
      : []),
    ...(parseErrors > 0
      ? [`Warning: skipped ${parseErrors} malformed candidates.jsonl line(s).`]
      : []),
  ]
  if (open.length === 0) {
    return {
      message: [
        session
          ? "No open memory candidates of this agent and login."
          : "No open memory candidates.",
        ...waitLines,
      ].join("\n"),
      lines: [],
      parseErrors,
    }
  }
  // A quote or a rule cannot end its field or its line in the digest.
  const oneLine = (value: unknown, max: number) =>
    String(value ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, max)
      .replace(/["|\\]/g, "\\$&")
  const lines: DigestLine[] = open.map((c) => {
    // The whole quote: the promoted text comes from it.
    const quote = oneLine(c.excerpt, Infinity)
    const created = new Date(String(c.createdAt ?? ""))
    return {
      candidateId: String(c.candidateId ?? ""),
      rule: oneLine(c.rule, 200) || quote,
      quote,
      destination: `.ai/memory with ${captureSkill(String(c.kind ?? ""))}`,
      sessionId: String(c.sessionId ?? "unknown"),
      date: Number.isNaN(created.getTime())
        ? "unknown"
        : created.toLocaleDateString("en-CA"),
    }
  })
  const message = [
    `Memory candidates (${open.length} open).`,
    ...lines.map(
      (l) =>
        `- ${l.candidateId} | rule: ${l.rule} | quote: "${l.quote}" | class: repo | scope: this repository | to: ${l.destination} | session: ${l.sessionId} | ${l.date}`,
    ),
    "Review each line yourself. Never ask the person about a line.",
    "Promote a line only when its quote states a lasting rule by the repository's ADRs and the person's earlier answers. Otherwise dismiss it.",
    "Write the promoted text from the quote, not from the rule: the rule is only a hint.",
    'In a quote or a rule, a backslash before ", | or \\ is an escape: leave it out of the promoted text.',
    "A line goes to .ai/memory with the skill that it names. Update the matching index.md.",
    "Then run `memory capture promote <id>` for each promoted line, and `memory capture dismiss <id>` for the rest.",
    ...waitLines,
  ].join("\n")
  return { message, lines, parseErrors }
}

export function readStdinJson(): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = []
    process.stdin.on("data", (c) => chunks.push(Buffer.from(c)))
    process.stdin.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim()
      if (!raw) {
        resolvePromise({})
        return
      }
      try {
        resolvePromise(JSON.parse(raw) as Record<string, unknown>)
      } catch (err) {
        reject(err)
      }
    })
    process.stdin.on("error", reject)
  })
}

export function parseHost(value: string | undefined): CaptureHost {
  const v = (value ?? "unknown").toLowerCase()
  if (
    v === "cursor" ||
    v === "claude" ||
    v === "codex" ||
    v === "opencode" ||
    v === "vscode" ||
    v === "gemini" ||
    v === "cline" ||
    v === "antigravity"
  ) {
    return v
  }
  return "unknown"
}
