import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"

const script = fileURLToPath(new URL("../memory/score.mjs", import.meta.url))
const root = mkdtempSync(join(tmpdir(), "memory-score-"))
after(() => rmSync(root, { recursive: true, force: true }))

const repo = join(root, "repo")
const projects = join(root, "projects")
const lines = (records) =>
  `${records.map((r) => JSON.stringify(r)).join("\n")}\n`
const at = (n) => `2026-11-20T10:00:${String(n).padStart(2, "0")}Z`
const assistant = (id, n, usage, content = []) => ({
  type: "assistant",
  cwd: repo,
  timestamp: at(n),
  message: { id, usage, content },
})
const result = (id, chars) => ({
  type: "user",
  cwd: repo,
  message: {
    content: [
      { type: "tool_result", tool_use_id: id, content: "x".repeat(chars) },
    ],
  },
})
const bash = (id, command) => ({
  type: "tool_use",
  id,
  name: "Bash",
  input: { command },
})

// One session of four API calls. Call 1 reads the lessons, call 2 searches the memory tree and reads two files in one
// command, and call 4 is a Stop follow-up turn that dismisses a candidate.
const followUp =
  "Memory candidates (1 pending). Promote via skills/rules — do not auto-write ADRs from hooks."
const session = [
  {
    type: "user",
    cwd: repo,
    timestamp: at(0),
    message: { role: "user", content: "Fix the bug" },
  },
  assistant(
    "m1",
    1,
    { input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 10 },
    [
      {
        type: "tool_use",
        id: "t1",
        name: "Read",
        input: { file_path: `${repo}/.ai/memory/lessons-learned.md` },
      },
    ],
  ),
  // A later record of the same message carries its final usage.
  assistant("m1", 1, {
    input_tokens: 100,
    cache_read_input_tokens: 1000,
    output_tokens: 30,
  }),
  result("t1", 400),
  assistant(
    "m2",
    2,
    { input_tokens: 10, cache_read_input_tokens: 2000, output_tokens: 20 },
    [
      bash("t2", "rg -i keyword .ai/memory --glob '*.md'"),
      bash("t3", "cat .ai/memory/README.md .ai/memory/index.md"),
      {
        type: "tool_use",
        id: "t5",
        name: "Grep",
        input: { path: ".ai/memory", glob: "*.md", pattern: "keyword" },
      },
    ],
  ),
  result("t2", 40),
  result("t3", 80),
  result("t5", 40),
  assistant("m3", 3, { cache_read_input_tokens: 2500, output_tokens: 10 }),
  {
    type: "attachment",
    cwd: repo,
    attachment: {
      type: "hook_blocking_error",
      hookEvent: "Stop",
      blockingError: { blockingError: followUp },
    },
  },
  {
    type: "system",
    subtype: "stop_hook_summary",
    cwd: repo,
    hookErrors: [followUp],
  },
  assistant("m4", 5, { cache_read_input_tokens: 3000, output_tokens: 40 }, [
    bash(
      "t4",
      "bash .agents/hooks/memory-capture.sh memory capture dismiss c1",
    ),
  ]),
  { type: "system", subtype: "stop_hook_summary", cwd: repo, hookErrors: [] },
]
mkdirSync(join(projects, "p1"), { recursive: true })
writeFileSync(join(projects, "p1", "s1.jsonl"), lines(session))
// A session in another folder is out of scope.
writeFileSync(
  join(projects, "p1", "s2.jsonl"),
  lines([{ ...session[0], cwd: join(root, "other") }]),
)

mkdirSync(join(repo, ".ai/memory/events"), { recursive: true })
writeFileSync(
  join(repo, "AGENTS.md"),
  // The section that memory init writes (417 characters); the text after it is not memory.
  `# Repo\n\n## Local memory (ctxpipe)\n\n${"m".repeat(389)}\n\nOur own text.\n\n## Next\n`,
)
writeFileSync(
  join(repo, ".ai/memory/events/candidates.jsonl"),
  lines([
    {
      candidateId: "c1",
      kind: "lesson",
      sourceEventType: "Stop",
      excerpt: "I pushed the fix.",
      createdAt: at(4),
    },
    {
      candidateId: "c2",
      kind: "decision",
      sourceEventType: "UserPromptSubmit",
      excerpt: '<paseo-system kind="agent-message">go</paseo-system>',
      createdAt: at(4),
    },
    {
      candidateId: "c3",
      kind: "lesson",
      sourceEventType: "UserPromptSubmit",
      excerpt: "From now on, never use git stash.",
      createdAt: at(4),
    },
  ]),
)
writeFileSync(
  join(repo, ".ai/memory/events/lifecycle.json"),
  JSON.stringify({ dismissed: ["c1", "c2"], promoted: ["c3"] }),
)
const labels = join(root, "labels.jsonl")
writeFileSync(
  labels,
  lines([
    { candidateId: "c1", useful: false, reason: "assistant status text" },
    { candidateId: "c3", useful: true },
  ]),
)

const score = () =>
  JSON.parse(
    execFileSync(
      process.execPath,
      [
        script,
        "--projects",
        projects,
        "--cwd",
        `^${repo}`,
        "--repo",
        repo,
        "--labels",
        labels,
      ],
      { encoding: "utf8" },
    ),
  )

test("scores reads, the Stop follow-up turn and the capture inbox of the sessions in scope", () => {
  const report = score()
  assert.equal(report.sessions.total, 1)
  assert.equal(report.sessions.apiCalls, 4)
  // m1 350 (its final record: output 30), m2 310, m3 300, m4 500.
  assert.equal(report.headline.weightedTokensPerSession, 1460)
  assert.equal(report.alwaysLoaded.agentsMemorySectionTokens, 104)

  assert.equal(report.reads.calls, 5)
  assert.equal(report.reads.instructionCaused, 3)
  assert.deepEqual(report.reads.byMode, { whole: 3, search: 2 })
  const files = Object.fromEntries(
    report.reads.topFiles.map((f) => [f.file, f]),
  )
  // 100 result tokens enter the context at call 2: a cache write there, one re-read at call 3, none at follow-up call 4.
  assert.equal(files["lessons-learned.md"].weightedTokens, 135)
  // `rg … .ai/memory` and a Grep of `.ai/memory` with a glob both search the tree; the glob is no file.
  assert.equal(files["(tree)"].search, 2)
  assert.equal(files["*.md"], undefined)
  // One `cat` of two files: each gets half of the 20 result tokens.
  assert.equal(files["README.md"].tokens, 10)
  assert.equal(files["index.md"].tokens, 10)

  assert.equal(report.followUps.count, 1)
  assert.equal(report.followUps.apiCalls, 1)
  assert.equal(report.followUps.triageCommands, 1)
  assert.equal(report.followUps.weightedTokensPerFollowUp, 500)
  // Always-loaded 104 tokens × (1.25 + 0.1 × 2 non-follow-up re-reads) = 151, reads 135 + 4 × 12.5, follow-up 500.
  assert.deepEqual(report.headline.split, {
    alwaysLoaded: 151,
    reads: 185,
    readsInstructionCaused: 160,
    readsTriageCaused: 0,
    stopFollowUps: 500,
  })
  assert.equal(report.headline.memoryWeightedTokensPerSession, 836)

  assert.deepEqual(report.capture.byState, { dismissed: 2, promoted: 1 })
  assert.deepEqual(report.capture.noise, {
    orchestratorEnvelope: 1,
    assistantStopText: 1,
  })
  assert.deepEqual(report.capture.labeled, {
    n: 2,
    useful: 1,
    precision: 0.5,
    reasons: { "assistant status text": 1, useful: 1 },
  })
})

test("takes the personal candidates only from the private inbox of the person", () => {
  const own = join(root, "own-repo")
  const home = join(root, "own-home")
  const events = join(own, ".ai/memory/events")
  mkdirSync(events, { recursive: true })
  // A personal line in the repository inbox: an agent of the checkout can write it.
  writeFileSync(
    join(events, "candidates.jsonl"),
    lines([
      { candidateId: "r1", kind: "repo", excerpt: "A", createdAt: at(4) },
      { candidateId: "f1", kind: "personal", excerpt: "B", createdAt: at(4) },
    ]),
  )
  // The path follows `privateInbox` in packages/cli/src/memory/judge.ts.
  const inbox = join(
    home,
    ".cache/ctxpipe/capture",
    createHash("sha256").update(events).digest("hex").slice(0, 16),
  )
  mkdirSync(inbox, { recursive: true })
  writeFileSync(
    join(inbox, "personal.jsonl"),
    lines([
      { candidateId: "p1", kind: "personal", excerpt: "C", createdAt: at(4) },
    ]),
  )
  const report = JSON.parse(
    execFileSync(
      process.execPath,
      [script, "--projects", projects, "--cwd", `^${own}`, "--repo", own],
      { encoding: "utf8", env: { ...process.env, HOME: home } },
    ),
  )
  assert.deepEqual(report.capture.byKind, { repo: 1, personal: 1 })
})

test("replays labeled prompts through the capture code of this checkout", () => {
  const replay = join(root, "replay.jsonl")
  writeFileSync(
    replay,
    lines([
      { from: "person", rule: true, text: "From now on, never use git stash." },
      { from: "person", rule: false, text: "Can you check the CI run?" },
      {
        from: "person",
        rule: false,
        text: "Never merge that branch, it is broken.",
      },
      {
        from: "agent",
        text: 'Never run two leads for one epic.\n\n<paseo-message kind="agent-message" length="33"/>',
      },
    ]),
  )
  const report = JSON.parse(
    execFileSync(
      "bun",
      [script, "--projects", projects, "--repo", repo, "--replay", replay],
      { encoding: "utf8" },
    ),
  )
  assert.deepEqual(report.capture.replay, {
    prompts: 4,
    kept: 2,
    precision: 0.5,
    person: { prompts: 3, rules: 1, kept: 2, keptRules: 1, recall: 1 },
    agent: { prompts: 1, kept: 0 },
  })
})
