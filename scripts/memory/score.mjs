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
//     [--sessions FILE]
//
//   --projects  Claude Code projects folder (default: ~/.claude/projects).
//   --cwd       Regex for the session working folder (default: this repo,
//               its sibling clones `<repo>-*`, and Paseo worktrees of it).
//   --repo      Checkout whose AGENTS.md and skills count as always loaded
//               (default: this repo). Candidates come from every checkout
//               that the default --cwd names.
//   --labels    JSONL of {"candidateId","useful":true|false} hand labels;
//               adds the classifier precision.
//   --sessions  Write one JSON line per session (counts and paths only).

import {
  createReadStream,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, relative, resolve } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const MEMORY_PATH = /(?:^|[\s"'=/])\.ai\/memory\/([^\s"'`|;)]*)/
const CAPTURE_CMD =
  /memory[ -]capture(?:\.sh)?\b.*\b(promote|dismiss|summary|list)\b/
// A shell command that changes a memory file: a redirect, `tee`, `sed -i`, or a script that opens one for writing.
const MEMORY_WRITE =
  /(>>?|\btee)\s*\S*\.ai\/memory\/|sed -i[^|;&]*\.ai\/memory\/|open\([^)]*\.ai\/memory\/[^)]*\)[\s\S]*\.write\(/
const FOLLOW_UP = /Memory candidates \(|Uncommitted memory \(/
const charsToTokens = (chars) => Math.round(chars / 4)

function parseArgs(argv) {
  const args = {
    projects: [],
    since: "",
    until: "9999",
    cwd: "",
    repo: REPO,
    labels: "",
    sessions: "",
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
  if (!args.cwd) {
    const escape = (p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const roots = [
      ...siblingClones(args.repo),
      ...paseoWorktreeRoots(args.repo),
    ]
    args.cwd = roots.map((r) => `^${escape(r)}(/|$)`).join("|")
  }
  return args
}

// Clones next to the repository (`ctxpipe`, `ctxpipe-foo`) that share its origin.
function siblingClones(repo) {
  const origin = gitConfigOrigin(repo)
  if (!origin) return [repo]
  const main = dirname(commonGitDir(repo))
  const parent = dirname(main)
  const name = basename(main)
  return safeReaddir(parent)
    .filter((n) => n === name || n.startsWith(`${name}-`))
    .map((n) => join(parent, n))
    .filter((dir) => gitConfigOrigin(dir) === origin)
}

// Paseo puts the worktrees of one repository under ~/.paseo/worktrees/<id>/; find the ids whose worktrees share our origin.
function paseoWorktreeRoots(repo) {
  const root = join(homedir(), ".paseo/worktrees")
  const origin = gitConfigOrigin(repo)
  if (!existsSync(root) || !origin) return []
  return readdirSync(root)
    .map((id) => join(root, id))
    .filter((dir) => {
      const first = safeReaddir(dir).find((w) =>
        existsSync(join(dir, w, ".git")),
      )
      return first && gitConfigOrigin(join(dir, first)) === origin
    })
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

// `weighted` prices each token class relative to one uncached input token (Anthropic list prices:
// cache write 1.25x, cache read 0.1x, output 5x), so a cached re-read of a long context counts for what it costs.
const usageTokens = (u) => ({
  output: u?.output_tokens ?? 0,
  weighted:
    (u?.input_tokens ?? 0) +
    1.25 * (u?.cache_creation_input_tokens ?? 0) +
    0.1 * (u?.cache_read_input_tokens ?? 0) +
    5 * (u?.output_tokens ?? 0),
})

// One pass over one transcript. Returns null when the session is out of scope.
async function scanSession({ file, subagent }, args, cwdRe) {
  const s = {
    file,
    subagent,
    cwd: "",
    start: "",
    calls: 0,
    weightedTokens: 0,
    toolCalls: 0,
    reads: [],
    followUps: 0,
    followUpKinds: { candidates: 0, uncommitted: 0 },
    followUpCalls: 0,
    followUpOutputTokens: 0,
    followUpWeightedTokens: 0,
    triageCommands: 0,
    memoryWrites: 0,
    followUpWrites: 0,
    skills: {},
  }
  const seenMessages = new Set()
  const pending = new Map() // tool_use id -> read record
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
      if (!cwdRe.test(s.cwd)) {
        lines.close()
        return null
      }
    }
    if (!s.start && r.timestamp) {
      s.start = r.timestamp
      if (s.start < args.since || s.start >= args.until) {
        lines.close()
        return null
      }
    }
    if (
      r.type === "attachment" &&
      r.attachment?.type === "hook_blocking_error" &&
      r.attachment.hookEvent === "Stop"
    ) {
      const text = r.attachment.blockingError?.blockingError ?? ""
      if (FOLLOW_UP.test(text)) {
        s.followUps++
        if (/Memory candidates \(/.test(text)) s.followUpKinds.candidates++
        if (/Uncommitted memory \(/.test(text)) s.followUpKinds.uncommitted++
        inFollowUp = true
      }
      continue
    }
    if (r.type === "system" && r.subtype === "stop_hook_summary") {
      // The next Stop after the follow-up ends the follow-up turn; a Stop that blocks again starts a new one above.
      if (!(r.hookErrors ?? []).some((e) => FOLLOW_UP.test(e)))
        inFollowUp = false
      continue
    }
    if (r.type === "assistant" && r.message) {
      const id = r.message.id ?? r.uuid
      if (!seenMessages.has(id)) {
        seenMessages.add(id)
        const t = usageTokens(r.message.usage)
        s.calls++
        s.weightedTokens += t.weighted
        if (inFollowUp) {
          s.followUpWeightedTokens += t.weighted
          s.followUpCalls++
          s.followUpOutputTokens += t.output
        }
      }
      for (const c of Array.isArray(r.message.content)
        ? r.message.content
        : []) {
        if (c?.type !== "tool_use") continue
        s.toolCalls++
        const read = memoryRead(c, s.toolCalls)
        if (read)
          pending.set(c.id, { ...read, atCall: s.calls, triage: inFollowUp })
        if (c.name === "Bash" && CAPTURE_CMD.test(c.input?.command ?? ""))
          s.triageCommands++
        const cmd = c.name === "Bash" ? (c.input?.command ?? "") : ""
        const shellWrite =
          MEMORY_WRITE.test(cmd) && !/\.ai\/memory\/events/.test(cmd)
        if (
          shellWrite ||
          (["Edit", "Write", "MultiEdit"].includes(c.name) &&
            MEMORY_PATH.test(c.input?.file_path ?? ""))
        ) {
          s.memoryWrites++
          if (inFollowUp) s.followUpWrites++
        }
        if (c.name === "Skill") {
          const skill = String(c.input?.skill ?? c.input?.command ?? "")
          if (/capture-|memory-search/.test(skill))
            s.skills[skill] = (s.skills[skill] ?? 0) + 1
        }
      }
      continue
    }
    if (r.type === "user" && Array.isArray(r.message?.content)) {
      for (const c of r.message.content) {
        if (c?.type !== "tool_result" || !pending.has(c.tool_use_id)) continue
        const read = pending.get(c.tool_use_id)
        pending.delete(c.tool_use_id)
        read.resultTokens = charsToTokens(textOf(c.content).length)
        s.reads.push(read)
      }
    }
  }
  if (!s.cwd || !cwdRe.test(s.cwd)) return null
  // A read result is written to the cache once and then read again by every later call of the session.
  for (const r of s.reads)
    r.weightedTokens = Math.round(
      (r.resultTokens ?? 0) * (1.25 + 0.1 * (s.calls - r.atCall)),
    )
  return s
}

// A tool call that reads `.ai/memory`: Read of a file, Grep in it, or a shell read/search. Capture commands are not reads.
function memoryRead(call, index) {
  const input = call.input ?? {}
  let target = ""
  let mode = ""
  if (call.name === "Read") {
    target = input.file_path ?? ""
    mode = input.offset || input.limit ? "part" : "whole"
  } else if (call.name === "Grep" || call.name === "Glob") {
    target = `${input.path ?? ""}/${input.glob ?? input.pattern ?? ""}`
    mode = "search"
  } else if (call.name === "Bash") {
    const cmd = input.command ?? ""
    // Only a command that starts with a read or search verb; `git add .ai/memory/…` and the like are not reads.
    const verb = cmd.match(/^\s*(?:cd \S+ (?:&&|;) )?(\w+)/)?.[1] ?? ""
    if (
      MEMORY_WRITE.test(cmd) ||
      CAPTURE_CMD.test(cmd) ||
      !MEMORY_PATH.test(cmd) ||
      !/^(cat|sed|head|tail|less|rg|grep|ag|find|ls|wc)$/.test(verb)
    )
      return null
    target = cmd
    mode = /^(rg|grep|ag|find|ls|wc)$/.test(verb)
      ? "search"
      : verb === "cat"
        ? "whole"
        : "part"
  } else return null
  const m = target.match(MEMORY_PATH)
  if (!m) return null
  const file = m[1].replace(/\/+$/, "") || "(tree)"
  // A read of a file that the AGENTS.md read order names, in the first 15 tool calls, is an instruction-caused read.
  const readOrder = [
    "README.md",
    "index.md",
    "lessons-learned.md",
    "decisions/index.md",
    "product-context.md",
  ]
  return {
    file,
    mode,
    tool: call.name,
    index,
    boot: index <= 15 && readOrder.includes(file),
  }
}

// Every checkout of the repository that the default --cwd finds keeps its own `.ai/memory/events/`.
function checkouts(repo) {
  const roots = [
    ...siblingClones(repo),
    ...paseoWorktreeRoots(repo).flatMap((r) =>
      safeReaddir(r).map((w) => join(r, w)),
    ),
  ]
  const main = dirname(commonGitDir(repo))
  roots.push(
    ...safeReaddir(join(main, ".claude/worktrees")).map((w) =>
      join(main, ".claude/worktrees", w),
    ),
  )
  return [...new Set(roots)].filter((dir) =>
    existsSync(join(dir, ".ai/memory/events/candidates.jsonl")),
  )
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

function captureQuality(repo, args) {
  const candidates = []
  const dirs = checkouts(repo)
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
    for (const c of readJsonLines(join(events, "candidates.jsonl"))) {
      const created = String(c.createdAt ?? "")
      if (created < args.since || created >= args.until) continue
      const id = c.candidateId
      c.state = sets.promoted.has(id)
        ? "promoted"
        : sets.dismissed.has(id)
          ? "dismissed"
          : sets.surfaced.has(id)
            ? "surfaced"
            : "open"
      candidates.push(c)
    }
  }
  const count = (key) => {
    const counts = {}
    for (const c of candidates) counts[key(c)] = (counts[key(c)] ?? 0) + 1
    return counts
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
    byKind: count((c) => c.kind ?? "?"),
    bySource: count((c) => c.sourceEventType ?? "(unrecorded)"),
    byState: count((c) => c.state),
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
    const labeled = candidates.filter((c) => labels.has(c.candidateId))
    const useful = labeled.filter((c) => labels.get(c.candidateId).useful)
    result.labeled = {
      n: labeled.length,
      useful: useful.length,
      precision: share(useful.length, labeled.length),
      reasons: labeled.reduce((acc, c) => {
        const reason =
          labels.get(c.candidateId).reason ??
          (labels.get(c.candidateId).useful ? "useful" : "?")
        acc[reason] = (acc[reason] ?? 0) + 1
        return acc
      }, {}),
    }
  }
  return result
}

// Text that each session loads before any work: the AGENTS.md memory section and the memory skill descriptions.
function alwaysLoaded(repo) {
  const agents = existsSync(join(repo, "AGENTS.md"))
    ? readFileSync(join(repo, "AGENTS.md"), "utf8")
    : ""
  const section =
    agents.match(/## Local agent memory[\s\S]*?(?=\n## )/)?.[0] ?? ""
  const skillsDir = join(repo, ".agents/skills")
  const skillDescriptions = safeReaddir(skillsDir)
    .filter((n) => /^(capture-|memory-search)/.test(n))
    .map(
      (n) =>
        readFileSync(join(skillsDir, n, "SKILL.md"), "utf8").match(
          /^description:\s*(.*)$/m,
        )?.[1] ?? "",
    )
    .join("\n")
  const memoryFiles = Object.fromEntries(
    [
      "README.md",
      "index.md",
      "lessons-learned.md",
      "glossary.md",
      "product-context.md",
      "decisions/index.md",
    ]
      .filter((f) => existsSync(join(repo, ".ai/memory", f)))
      .map((f) => [
        f,
        charsToTokens(readFileSync(join(repo, ".ai/memory", f), "utf8").length),
      ]),
  )
  return {
    agentsMemorySectionTokens: charsToTokens(section.length),
    memorySkillDescriptionTokens: charsToTokens(skillDescriptions.length),
    memoryFileTokens: memoryFiles,
  }
}

const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0)
const share = (n, d) => (d ? +(n / d).toFixed(3) : 0)

function summarize(sessions, loaded) {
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
        boot: 0,
        tokens: 0,
        weightedTokens: 0,
        sessions: new Set(),
      })
      f.reads++
      f[r.mode]++
      if (r.boot) f.boot++
      f.tokens += r.resultTokens ?? 0
      f.weightedTokens += r.weightedTokens
      f.sessions.add(i)
    }
  })
  const files = Object.entries(byFile)
    .map(([file, f]) => ({ file, ...f, sessions: f.sessions.size }))
    .sort((a, b) => b.weightedTokens - a.weightedTokens)
  const weighted = sum(sessions, (s) => s.weightedTokens)
  const readWeighted = sum(reads, (r) => r.weightedTokens)
  const followUpWeighted = sum(sessions, (s) => s.followUpWeightedTokens)
  // The always-loaded memory text rides along in every call of every session.
  const alwaysWeighted = sum(
    sessions,
    (s) => loaded * (1.25 + 0.1 * Math.max(0, s.calls - 1)),
  )
  const followUps = sum(sessions, (s) => s.followUps)
  const perSession = (n) => Math.round(n / Math.max(1, sessions.length))
  return {
    sessions: {
      total: sessions.length,
      topLevel: top.length,
      subagents: sessions.length - top.length,
      apiCalls: sum(sessions, (s) => s.calls),
    },
    // Weighted tokens are in units of one uncached input token; see usageTokens.
    headline: {
      weightedTokensPerSession: perSession(weighted),
      memoryWeightedTokensPerSession: perSession(
        readWeighted + followUpWeighted + alwaysWeighted,
      ),
      memoryShareOfWeightedTokens: share(
        readWeighted + followUpWeighted + alwaysWeighted,
        weighted,
      ),
      split: {
        alwaysLoaded: perSession(alwaysWeighted),
        reads: perSession(readWeighted),
        readsInstructionCaused: perSession(
          sum(
            reads.filter((r) => r.boot),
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
      instructionCaused: reads.filter((r) => r.boot).length,
      // Reads inside a Stop follow-up turn: the agent checks the stores before it promotes or dismisses a candidate.
      triageCaused: reads.filter((r) => r.triage).length,
      byMode: Object.fromEntries(
        ["whole", "part", "search"].map((m) => [
          m,
          reads.filter((r) => r.mode === m).length,
        ]),
      ),
      resultTokens: sum(reads, (r) => r.resultTokens ?? 0),
      topFiles: files.slice(0, 15),
    },
    followUps: {
      count: followUps,
      candidates: sum(sessions, (s) => s.followUpKinds.candidates),
      uncommitted: sum(sessions, (s) => s.followUpKinds.uncommitted),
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
      captureSkillCalls: sum(sessions, (s) =>
        sum(Object.values(s.skills), (n) => n),
      ),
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
  if (args.sessions) {
    const rows = sessions.map((s) => ({
      file: relative(homedir(), s.file),
      subagent: s.subagent,
      start: s.start,
      calls: s.calls,
      weightedTokens: Math.round(s.weightedTokens),
      reads: s.reads.map(
        ({
          file,
          mode,
          boot,
          triage,
          resultTokens,
          weightedTokens,
          index,
        }) => ({
          file,
          mode,
          boot,
          triage,
          resultTokens,
          weightedTokens,
          index,
        }),
      ),
      followUps: s.followUps,
      followUpWeightedTokens: Math.round(s.followUpWeightedTokens),
      triageCommands: s.triageCommands,
      memoryWrites: s.memoryWrites,
    }))
    writeFileSync(
      args.sessions,
      `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`,
    )
  }
  const loaded = alwaysLoaded(args.repo)
  const report = {
    window: {
      since: args.since || null,
      until: args.until === "9999" ? null : args.until,
    },
    alwaysLoaded: loaded,
    ...summarize(
      sessions,
      loaded.agentsMemorySectionTokens + loaded.memorySkillDescriptionTokens,
    ),
    capture: captureQuality(args.repo, args),
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
}

await main()
