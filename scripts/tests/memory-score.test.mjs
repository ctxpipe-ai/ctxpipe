import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"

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

// One session: it reads the lessons, then a Stop follow-up turn costs one call that dismisses a candidate.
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
  {
    type: "user",
    cwd: repo,
    timestamp: at(2),
    message: {
      content: [
        { type: "tool_result", tool_use_id: "t1", content: "x".repeat(400) },
      ],
    },
  },
  assistant("m2", 3, {
    input_tokens: 10,
    cache_read_input_tokens: 2000,
    output_tokens: 20,
  }),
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
  assistant(
    "m3",
    5,
    { input_tokens: 0, cache_read_input_tokens: 3000, output_tokens: 40 },
    [
      {
        type: "tool_use",
        id: "t2",
        name: "Bash",
        input: {
          command:
            "bash .agents/hooks/memory-capture.sh memory capture dismiss c1",
        },
      },
    ],
  ),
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
  `# Repo\n\n## Local agent memory\n\n${"m".repeat(394)}\n## Next\n`,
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
    { candidateId: "c1", useful: false },
    { candidateId: "c3", useful: true },
  ]),
)

const score = () =>
  JSON.parse(
    execFileSync(
      process.execPath,
      [
        "scripts/memory/score.mjs",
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
  assert.equal(report.sessions.apiCalls, 3)
  assert.equal(report.alwaysLoaded.agentsMemorySectionTokens, 104)

  assert.equal(report.reads.calls, 1)
  assert.equal(report.reads.instructionCaused, 1)
  // 100 result tokens: written to the cache once (1.25) and read by the two later calls (0.1 each).
  assert.equal(report.reads.topFiles[0].weightedTokens, 145)

  assert.equal(report.followUps.count, 1)
  assert.equal(report.followUps.apiCalls, 1)
  assert.equal(report.followUps.triageCommands, 1)
  assert.equal(report.followUps.weightedTokensPerFollowUp, 500)
  assert.equal(report.headline.topLevelSessionsWithFollowUp, 1)

  assert.deepEqual(report.capture.byState, { dismissed: 2, promoted: 1 })
  assert.deepEqual(report.capture.noise, {
    orchestratorEnvelope: 1,
    assistantStopText: 1,
  })
  assert.deepEqual(report.capture.labeled, {
    n: 2,
    useful: 1,
    precision: 0.5,
    reasons: { "?": 1, useful: 1 },
  })
})
