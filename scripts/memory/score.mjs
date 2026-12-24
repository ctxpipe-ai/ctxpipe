#!/usr/bin/env node
// Score how agents use the memory kit (`.ai/memory`) in this repository.
//
// The script reads Claude Code session transcripts and the capture inbox, and
// prints aggregate numbers only: memory reads, the token cost of the memory
// instructions and of the Stop follow-up turns, and the capture quality.
// It never prints transcript text. The hill-climb of CTX-1853 uses it as its
// score function; CTX-1852 holds the baseline and the method.
//
// Usage:
//   node scripts/memory/score.mjs [--since YYYY-MM-DD] [--until YYYY-MM-DD]
//     [--projects DIR]... [--cwd REGEX] [--repo DIR] [--labels FILE]
//     [--replay FILE]
//
//   --projects  Claude Code projects folder (default: ~/.claude/projects).
//   --cwd       Regex for the session working folder (default: this repo,
//               its sibling clones `<repo>-*`, and Paseo worktrees of it).
//   --repo      Checkout whose AGENTS.md and skills count as always loaded
//               (default: this repo). Candidates come from every checkout
//               that the default --cwd names.
//   --labels    JSONL of {"candidateId", "useful": true|false, "reason"?}
//               hand labels; adds the classifier precision and the count of
//               each reason.
//   --replay    JSONL of {"text", "from": "person"|"agent", "rule"?: true}
//               prompts; replays each one through the capture code of this
//               checkout and adds its precision and recall. Run the script
//               with bun for this option: it imports TypeScript.

import { createHash } from "node:crypto"
import {
  createReadStream,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"

// The capture skills and the recall skill of the memory kit.
const MEMORY_SKILL = /^(capture-|memory-search)/
const CAPTURE_CMD =
  /memory[ -]capture(?:\.sh)?\b.*\b(promote|dismiss|summary|list)\b/
// A shell command that changes a memory file: a redirect, `tee`, `sed -i`, or a script that opens one for writing.
const MEMORY_WRITE =
  /(>>?|\btee)\s*\S*\.ai\/memory\/|sed -i[^|;&]*\.ai\/memory\/|open\([^)]*\.ai\/memory\/[^)]*\)[\s\S]*\.write\(/
const CANDIDATES_FOLLOW_UP = /Memory candidates \(/
const UNCOMMITTED_FOLLOW_UP = /Uncommitted memory \(/
const isFollowUp = (text) =>
  CANDIDATES_FOLLOW_UP.test(text) || UNCOMMITTED_FOLLOW_UP.test(text)
// Anthropic list prices relative to one uncached input token.
const PRICE = { input: 1, cacheWrite: 1.25, cacheRead: 0.1, output: 5 }
const charsToTokens = (chars) => Math.round(chars / 4)

function parseArgs(argv) {
  const args = {
    projects: [],
    since: "",
    until: "",
    cwd: "",
    repo: resolve(dirname(fileURLToPath(import.meta.url)), "../.."),
    labels: "",
    replay: "",
  }
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, "")
    const value = argv[++i]
    if (key === "projects") args.projects.push(value)
    else if (key in args) args[key] = value
    else throw new Error(`unknown option --${key}`)
  }
  if (args.projects.length === 0)
    args.projects.push(join(homedir(), ".claude/projects"))
  const escape = (p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  args.cwd ||= checkoutRoots(args.repo)
    .map((r) => `^${escape(r)}(/|$)`)
    .join("|")
  args.inWindow = (timestamp) =>
    (!args.since || timestamp >= args.since) &&
    (!args.until || timestamp < args.until)
  return args
}

// The folders that hold checkouts of the repository: clones next to the main checkout (`ctxpipe`, `ctxpipe-foo`) that
// share its origin, and each Paseo worktree folder (~/.paseo/worktrees/<id>/) whose worktrees share it.
function checkoutRoots(repo) {
  const origin = gitConfigOrigin(repo)
  if (!origin) return [repo]
  const main = dirname(commonGitDir(repo))
  const siblings = safeReaddir(dirname(main))
    .filter((n) => n === basename(main) || n.startsWith(`${basename(main)}-`))
    .map((n) => join(dirname(main), n))
    .filter((dir) => gitConfigOrigin(dir) === origin)
  const paseo = join(homedir(), ".paseo/worktrees")
  const worktreeRoots = safeReaddir(paseo)
    .map((id) => join(paseo, id))
    .filter((dir) => {
      const first = safeReaddir(dir).find((w) =>
        existsSync(join(dir, w, ".git")),
      )
      return first && gitConfigOrigin(join(dir, first)) === origin
    })
  return [...siblings, ...worktreeRoots]
}

// The `.git` folder of the main checkout, also for a linked worktree.
function commonGitDir(dir) {
  const gitDir = join(dir, ".git")
  if (!existsSync(gitDir) || !statSync(gitDir).isFile()) return gitDir
  const linked =
    readFileSync(gitDir, "utf8")
      .match(/gitdir: (.+)/)?.[1]
      ?.trim() ?? ""
  return resolve(linked, "../..")
}

function gitConfigOrigin(dir) {
  const config = join(commonGitDir(dir), "config")
  if (!existsSync(config)) return ""
  return (
    readFileSync(config, "utf8").match(
      /\[remote "origin"\][^[]*?url = (\S+)/,
    )?.[1] ?? ""
  )
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function* transcriptFiles(projectsDir) {
  for (const project of safeReaddir(projectsDir)) {
    const dir = join(projectsDir, project)
    for (const entry of safeReaddir(dir)) {
      if (entry.endsWith(".jsonl"))
        yield { file: join(dir, entry), subagent: false }
      const sub = join(dir, entry, "subagents")
      for (const s of safeReaddir(sub))
        if (s.endsWith(".jsonl")) yield { file: join(sub, s), subagent: true }
    }
  }
}

function textOf(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((c) =>
      typeof c === "string"
        ? c
        : (c?.text ??
          (typeof c?.content === "string" ? c.content : textOf(c?.content))),
    )
    .join("\n")
}

// Weighted tokens price each token class relative to one uncached input token, so a cached re-read of a long context
// counts for what it costs.
const weighUsage = (u) =>
  (u?.input_tokens ?? 0) * PRICE.input +
  (u?.cache_creation_input_tokens ?? 0) * PRICE.cacheWrite +
  (u?.cache_read_input_tokens ?? 0) * PRICE.cacheRead +
  (u?.output_tokens ?? 0) * PRICE.output

// The cost of text that is in the context from call `first` (0-based) on: that call writes it to the cache, and each
// later call reads it again. A Stop follow-up call is left out, because the follow-up part of the headline already
// holds the whole context of those calls.
function cachedCost(tokens, followUpByCall, first) {
  if (first >= followUpByCall.length) return 0
  const write = followUpByCall[first] ? 0 : PRICE.cacheWrite
  const rereads = followUpByCall
    .slice(first + 1)
    .filter((followUp) => !followUp).length
  return tokens * (write + PRICE.cacheRead * rereads)
}

// One pass over one transcript. Returns null when the session is out of scope.
async function scanSession({ file, subagent }, args, cwdRe) {
  const s = {
    subagent,
    cwd: "",
    start: "",
    reads: [],
    followUps: 0,
    candidateFollowUps: 0,
    uncommittedFollowUps: 0,
    triageCommands: 0,
    memoryWrites: 0,
    followUpWrites: 0,
    captureSkillCalls: 0,
  }
  // One entry per API call (message id), in order. Claude Code writes one record per content block, so a later record
  // of the same message replaces the usage of an earlier one.
  const messages = new Map()
  const pending = new Map() // tool_use id -> the memory reads of that call
  let toolCalls = 0
  let inFollowUp = false
  const lines = createInterface({
    input: createReadStream(file),
    crlfDelay: Infinity,
  })
  for await (const line of lines) {
    if (!line) continue
    let r
    try {
      r = JSON.parse(line)
    } catch {
      continue
    }
    if (!s.cwd && r.cwd) {
      s.cwd = r.cwd
      if (!cwdRe.test(s.cwd)) return null
    }
    if (!s.start && r.timestamp) {
      s.start = r.timestamp
      if (!args.inWindow(s.start)) return null
    }
    if (
      r.type === "attachment" &&
      r.attachment?.type === "hook_blocking_error" &&
      r.attachment.hookEvent === "Stop"
    ) {
      const text = r.attachment.blockingError?.blockingError ?? ""
      if (isFollowUp(text)) {
        s.followUps++
        if (CANDIDATES_FOLLOW_UP.test(text)) s.candidateFollowUps++
        if (UNCOMMITTED_FOLLOW_UP.test(text)) s.uncommittedFollowUps++
        inFollowUp = true
      }
      continue
    }
    if (r.type === "system" && r.subtype === "stop_hook_summary") {
      // The next Stop after the follow-up ends the follow-up turn; a Stop that blocks again starts a new one above.
      if (!(r.hookErrors ?? []).some(isFollowUp)) inFollowUp = false
      continue
    }
    if (r.type === "assistant" && r.message) {
      const id = r.message.id ?? r.uuid
      const known = messages.get(id)
      if (known) known.usage = r.message.usage ?? known.usage
      else messages.set(id, { usage: r.message.usage, followUp: inFollowUp })
      for (const c of Array.isArray(r.message.content)
        ? r.message.content
        : []) {
        if (c?.type !== "tool_use") continue
        toolCalls++
        const reads = memoryReads(c, toolCalls)
        if (reads.length)
          pending.set(c.id, {
            reads,
            atCall: messages.size,
            triage: inFollowUp,
          })
        const cmd = c.name === "Bash" ? (c.input?.command ?? "") : ""
        if (CAPTURE_CMD.test(cmd)) s.triageCommands++
        const shellWrite =
          MEMORY_WRITE.test(cmd) && !/\.ai\/memory\/events/.test(cmd)
        const toolWrite =
          ["Edit", "Write", "MultiEdit"].includes(c.name) &&
          /\.ai\/memory\//.test(c.input?.file_path ?? "")
        if (shellWrite || toolWrite) {
          s.memoryWrites++
          if (inFollowUp) s.followUpWrites++
        }
        if (
          c.name === "Skill" &&
          MEMORY_SKILL.test(String(c.input?.skill ?? c.input?.command ?? ""))
        ) {
          s.captureSkillCalls++
        }
      }
      continue
    }
    if (r.type === "user" && Array.isArray(r.message?.content)) {
      for (const c of r.message.content) {
        if (c?.type !== "tool_result" || !pending.has(c.tool_use_id)) continue
        const { reads, atCall, triage } = pending.get(c.tool_use_id)
        pending.delete(c.tool_use_id)
        // One command can read several files; each gets an equal part of the result.
        const tokens = charsToTokens(textOf(c.content).length) / reads.length
        for (const read of reads)
          s.reads.push({ ...read, resultTokens: tokens, atCall, triage })
      }
    }
  }
  if (!s.cwd) return null
  const calls = [...messages.values()]
  const followUpCalls = calls.filter((m) => m.followUp)
  s.calls = calls.length
  s.followUpByCall = calls.map((m) => m.followUp)
  s.weightedTokens = sum(calls, (m) => weighUsage(m.usage))
  s.followUpCalls = followUpCalls.length
  s.followUpWeightedTokens = sum(followUpCalls, (m) => weighUsage(m.usage))
  s.followUpOutputTokens = sum(
    followUpCalls,
    (m) => m.usage?.output_tokens ?? 0,
  )
  // The result of a tool call of call k (1-based) enters the context at call k + 1, which is index k.
  for (const read of s.reads)
    read.weightedTokens = cachedCost(
      read.resultTokens,
      s.followUpByCall,
      read.atCall,
    )
  return s
}

// The `.ai/memory` reads of one tool call: Read of a file, Grep or Glob in it, or a shell read or search.
// Capture commands and writes are not reads.
function memoryReads(call, index) {
  const input = call.input ?? {}
  let target = ""
  let mode = ""
  if (call.name === "Read") {
    target = input.file_path ?? ""
    mode = input.offset || input.limit ? "part" : "whole"
  } else if (call.name === "Grep") {
    // The glob only filters the files below the path; the path is the target.
    target = input.path ?? ""
    mode = "search"
  } else if (call.name === "Glob") {
    target = [input.path, input.pattern].filter(Boolean).join("/")
    mode = "search"
  } else if (call.name === "Bash") {
    const cmd = input.command ?? ""
    // Only a command that starts with a read or search verb; `git add .ai/memory/…` and the like are not reads.
    const verb = cmd.match(/^\s*(?:cd \S+ (?:&&|;) )?(\w+)/)?.[1] ?? ""
    const searchVerbs = ["rg", "grep", "ag", "find", "ls", "wc"]
    const readVerbs = ["cat", "sed", "head", "tail", "less", ...searchVerbs]
    if (
      MEMORY_WRITE.test(cmd) ||
      CAPTURE_CMD.test(cmd) ||
      !readVerbs.includes(verb)
    )
      return []
    target = cmd
    mode = searchVerbs.includes(verb)
      ? "search"
      : verb === "cat"
        ? "whole"
        : "part"
  } else return []
  // `.ai/memory` or a path below it. The group holds only path characters, so no transcript text gets into a file name.
  const memoryPath =
    /(?:^|[\s"'=/])\.ai\/memory(?:\/([\w./-]*))?(?=$|[\s"'`|;)*])/g
  const files = new Set(
    [...` ${target}`.matchAll(memoryPath)].map(
      (m) => m[1]?.replace(/\/+$/, "") || "(tree)",
    ),
  )
  // A read of a file that the AGENTS.md read order names, in the first 15 tool calls, is an instruction-caused read.
  const readOrder = [
    "README.md",
    "index.md",
    "lessons-learned.md",
    "decisions/index.md",
    "product-context.md",
  ]
  return [...files].map((file) => ({
    file,
    mode,
    instructionCaused: index <= 15 && readOrder.includes(file),
  }))
}

function readJsonLines(file) {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l)]
      } catch {
        return []
      }
    })
}

const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0)
const share = (n, d) => (d ? +(n / d).toFixed(3) : 0)
const count = (items, key) => {
  const counts = {}
  for (const item of items) counts[key(item)] = (counts[key(item)] ?? 0) + 1
  return counts
}

// Every checkout keeps its own `.ai/memory/events/`.
function captureQuality(args) {
  const main = dirname(commonGitDir(args.repo))
  const dirs = [
    ...new Set(
      [
        args.repo,
        ...checkoutRoots(args.repo).flatMap((root) => [
          root,
          ...safeReaddir(root).map((w) => join(root, w)),
        ]),
        ...safeReaddir(join(main, ".claude/worktrees")).map((w) =>
          join(main, ".claude/worktrees", w),
        ),
      ].filter((dir) =>
        existsSync(join(dir, ".ai/memory/events/candidates.jsonl")),
      ),
    ),
  ]
  const candidates = []
  for (const dir of dirs) {
    const events = join(dir, ".ai/memory/events")
    const lifecycleFile = join(events, "lifecycle.json")
    const lifecycle = existsSync(lifecycleFile)
      ? JSON.parse(readFileSync(lifecycleFile, "utf8"))
      : {}
    const sets = Object.fromEntries(
      ["promoted", "dismissed", "surfaced"].map((k) => [
        k,
        new Set(lifecycle[k] ?? []),
      ]),
    )
    // A personal candidate is only in the private inbox (ADR-024).
    // The path follows `privateInbox` in packages/cli/src/memory/judge.ts.
    const inbox = join(
      homedir(),
      ".cache/ctxpipe/capture",
      createHash("sha256").update(events).digest("hex").slice(0, 16),
      "personal.jsonl",
    )
    for (const c of [
      ...readJsonLines(join(events, "candidates.jsonl")).filter(
        (c) => c.kind !== "personal",
      ),
      ...(existsSync(inbox) ? readJsonLines(inbox) : []),
    ]) {
      if (!args.inWindow(String(c.createdAt ?? ""))) continue
      c.state =
        ["promoted", "dismissed", "surfaced"].find((k) =>
          sets[k].has(c.candidateId),
        ) ?? "open"
      candidates.push(c)
    }
  }
  // Noise that needs no hand label: text that is not a person stating a rule.
  const noise = {
    orchestratorEnvelope: (c) =>
      /<paseo-system|kind="agent-message"|<system-reminder>|<task-notification>|<command-name>/.test(
        c.excerpt ?? "",
      ),
    assistantStopText: (c) => c.sourceEventType === "Stop",
  }
  const result = {
    checkouts: dirs.length,
    candidates: candidates.length,
    byKind: count(candidates, (c) => c.kind ?? "?"),
    bySource: count(candidates, (c) => c.sourceEventType ?? "(unrecorded)"),
    byState: count(candidates, (c) => c.state),
    promotedShare: share(
      candidates.filter((c) => c.state === "promoted").length,
      candidates.length,
    ),
    noise: Object.fromEntries(
      Object.entries(noise).map(([k, f]) => [k, candidates.filter(f).length]),
    ),
  }
  if (args.labels) {
    const labels = new Map(
      readJsonLines(args.labels).map((l) => [l.candidateId, l]),
    )
    const labeled = candidates
      .filter((c) => labels.has(c.candidateId))
      .map((c) => labels.get(c.candidateId))
    const useful = labeled.filter((l) => l.useful).length
    result.labeled = {
      n: labeled.length,
      useful,
      precision: share(useful, labeled.length),
      reasons: count(
        labeled,
        (l) => l.reason ?? (l.useful ? "useful" : "not useful"),
      ),
    }
  }
  return result
}

// Replay each prompt as a hook event, each in a new folder so that no
// candidate hides another, and count what capture keeps.
async function replayCapture(file) {
  if (!process.versions.bun) throw new Error("--replay needs bun")
  const { observeCapture } = await import(
    fileURLToPath(
      new URL("../../packages/cli/src/memory/capture.ts", import.meta.url),
    )
  )
  const root = mkdtempSync(join(tmpdir(), "memory-replay-"))
  // Capture writes the events and the personal candidates under the home
  // folder: the replay uses its own, so it leaves the person's inbox as it is.
  const home = process.env.HOME
  process.env.HOME = join(root, "home")
  let prompts
  try {
    prompts = readJsonLines(file).map((p, i) => ({
      ...p,
      kept: observeCapture({
        host: "claude",
        eventType: "UserPromptSubmit",
        cwd: join(root, String(i)),
        payload: { prompt: p.text },
      }).wrote,
    }))
  } finally {
    process.env.HOME = home
    rmSync(root, { recursive: true, force: true })
  }
  const person = prompts.filter((p) => p.from === "person")
  const agent = prompts.filter((p) => p.from === "agent")
  const rules = person.filter((p) => p.rule === true)
  const kept = prompts.filter((p) => p.kept)
  const keptRules = rules.filter((p) => p.kept).length
  return {
    prompts: prompts.length,
    kept: kept.length,
    precision: share(keptRules, kept.length),
    person: {
      prompts: person.length,
      rules: rules.length,
      kept: person.filter((p) => p.kept).length,
      keptRules,
      recall: share(keptRules, rules.length),
    },
    agent: { prompts: agent.length, kept: agent.filter((p) => p.kept).length },
  }
}

// Tokens of the text that each session loads before any work: the AGENTS.md memory section that memory init writes
// (or the hand-written "Local agent memory" section of an older setup) and the memory skill descriptions.
function alwaysLoaded(repo) {
  const agents = existsSync(join(repo, "AGENTS.md"))
    ? readFileSync(join(repo, "AGENTS.md"), "utf8")
    : ""
  const section =
    // CLI 0.5.x and older fenced the section with HTML comments.
    agents.match(
      /<!-- BEGIN ctxpipe-memory-capture -->[\s\S]*?<!-- END ctxpipe-memory-capture -->/,
    )?.[0] ??
    agents.match(/^## Local memory \(ctxpipe\)\n+(?:[^\n#][^\n]*\n?)*/m)?.[0] ??
    agents.match(/## Local agent memory[\s\S]*?(?=\n## |$)/)?.[0] ??
    ""
  const skillsDir = join(repo, ".agents/skills")
  const skillDescriptions = safeReaddir(skillsDir)
    .filter((n) => MEMORY_SKILL.test(n))
    .map(
      (n) =>
        readFileSync(join(skillsDir, n, "SKILL.md"), "utf8").match(
          /^description:\s*(.*)$/m,
        )?.[1] ?? "",
    )
    .join("\n")
  return {
    agentsMemorySectionTokens: charsToTokens(section.length),
    memorySkillDescriptionTokens: charsToTokens(skillDescriptions.length),
  }
}

function summarize(sessions, alwaysLoadedTokens) {
  const top = sessions.filter((s) => !s.subagent)
  const reads = sessions.flatMap((s) => s.reads)
  const byFile = {}
  sessions.forEach((s, i) => {
    for (const r of s.reads) {
      const f = (byFile[r.file] ??= {
        reads: 0,
        whole: 0,
        part: 0,
        search: 0,
        instructionCaused: 0,
        tokens: 0,
        weightedTokens: 0,
        sessions: new Set(),
      })
      f.reads++
      f[r.mode]++
      if (r.instructionCaused) f.instructionCaused++
      f.tokens += r.resultTokens
      f.weightedTokens += r.weightedTokens
      f.sessions.add(i)
    }
  })
  const files = Object.entries(byFile)
    .map(([file, f]) => ({
      file,
      ...f,
      tokens: Math.round(f.tokens),
      weightedTokens: Math.round(f.weightedTokens),
      sessions: f.sessions.size,
    }))
    .sort((a, b) => b.weightedTokens - a.weightedTokens)
  const weighted = sum(sessions, (s) => s.weightedTokens)
  const readWeighted = sum(reads, (r) => r.weightedTokens)
  const followUpWeighted = sum(sessions, (s) => s.followUpWeightedTokens)
  // The always-loaded memory text is in the context from the first call on.
  const alwaysWeighted = sum(sessions, (s) =>
    cachedCost(alwaysLoadedTokens, s.followUpByCall, 0),
  )
  const memoryWeighted = readWeighted + followUpWeighted + alwaysWeighted
  const followUps = sum(sessions, (s) => s.followUps)
  const perSession = (n) => Math.round(n / Math.max(1, sessions.length))
  return {
    sessions: {
      total: sessions.length,
      topLevel: top.length,
      subagents: sessions.length - top.length,
      apiCalls: sum(sessions, (s) => s.calls),
    },
    // Weighted tokens are in units of one uncached input token (see PRICE). The parts do not overlap: the follow-up
    // part holds the whole context of the follow-up calls, and the other parts count only the other calls.
    headline: {
      weightedTokensPerSession: perSession(weighted),
      memoryWeightedTokensPerSession: perSession(memoryWeighted),
      memoryShareOfWeightedTokens: share(memoryWeighted, weighted),
      split: {
        alwaysLoaded: perSession(alwaysWeighted),
        reads: perSession(readWeighted),
        readsInstructionCaused: perSession(
          sum(
            reads.filter((r) => r.instructionCaused),
            (r) => r.weightedTokens,
          ),
        ),
        readsTriageCaused: perSession(
          sum(
            reads.filter((r) => r.triage),
            (r) => r.weightedTokens,
          ),
        ),
        stopFollowUps: perSession(followUpWeighted),
      },
      topLevelSessionsWithFollowUp: share(
        top.filter((s) => s.followUps > 0).length,
        top.length,
      ),
      topLevelSessionsReadingLessons: share(
        top.filter((s) => s.reads.some((r) => r.file === "lessons-learned.md"))
          .length,
        top.length,
      ),
    },
    reads: {
      sessionsWithAnyRead: share(
        sessions.filter((s) => s.reads.length).length,
        sessions.length,
      ),
      topLevelWithAnyRead: share(
        top.filter((s) => s.reads.length).length,
        top.length,
      ),
      calls: reads.length,
      instructionCaused: reads.filter((r) => r.instructionCaused).length,
      // Reads inside a Stop follow-up turn: the agent checks the stores before it promotes or dismisses a candidate.
      triageCaused: reads.filter((r) => r.triage).length,
      byMode: count(reads, (r) => r.mode),
      resultTokens: Math.round(sum(reads, (r) => r.resultTokens)),
      topFiles: files.slice(0, 15),
    },
    followUps: {
      count: followUps,
      candidates: sum(sessions, (s) => s.candidateFollowUps),
      uncommitted: sum(sessions, (s) => s.uncommittedFollowUps),
      sessions: sessions.filter((s) => s.followUps > 0).length,
      apiCalls: sum(sessions, (s) => s.followUpCalls),
      outputTokens: sum(sessions, (s) => s.followUpOutputTokens),
      weightedTokensPerFollowUp: Math.round(
        followUpWeighted / Math.max(1, followUps),
      ),
      triageCommands: sum(sessions, (s) => s.triageCommands),
      memoryWrites: sum(sessions, (s) => s.memoryWrites),
      // Edits of `.ai/memory` inside a follow-up turn: the follow-ups that led to a promotion.
      followUpWrites: sum(sessions, (s) => s.followUpWrites),
      captureSkillCalls: sum(sessions, (s) => s.captureSkillCalls),
    },
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const cwdRe = new RegExp(args.cwd)
  const sessions = []
  for (const projects of args.projects) {
    for (const t of transcriptFiles(projects)) {
      const s = await scanSession(t, args, cwdRe)
      if (s) sessions.push(s)
    }
  }
  const loaded = alwaysLoaded(args.repo)
  const report = {
    window: { since: args.since || null, until: args.until || null },
    alwaysLoaded: loaded,
    ...summarize(
      sessions,
      loaded.agentsMemorySectionTokens + loaded.memorySkillDescriptionTokens,
    ),
    capture: {
      ...captureQuality(args),
      ...(args.replay && { replay: await replayCapture(args.replay) }),
    },
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
}

await main()
