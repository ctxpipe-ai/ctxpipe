import { execFileSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { observeCapture } from "../../src/memory/capture.js"
import {
  judgeFailures,
  judgeRoute,
  launchFlagsSetProvider,
  personMessages,
  quoteIsOwn,
  runJudge,
} from "../../src/memory/judge.js"

const line = (value: unknown) => JSON.stringify(value)

function claudeTranscript(entries: unknown[]): string {
  return entries.map(line).join("\n")
}

const user = (content: unknown, extra: Record<string, unknown> = {}) => ({
  type: "user",
  message: { role: "user", content },
  ...extra,
})
const assistant = (text: string) => ({
  type: "assistant",
  message: { role: "assistant", content: [{ type: "text", text }] },
})

describe("memory/judge transcript", () => {
  it("takes the person's messages of a Claude Code transcript, each with the agent's text before it", () => {
    const raw = claudeTranscript([
      user("Fix the flaky upload test."),
      assistant("Should I add a retry with a sleep?"),
      user([{ type: "tool_result", content: "ok" }]),
      user("Caveat: the messages below were generated", { isMeta: true }),
      user("Subagent prompt", { isSidechain: true }),
      user([{ type: "text", text: "No. We never use sleep retries here." }]),
      user("<task-notification>done</task-notification>"),
      { type: "system", content: "compacted" },
    ])
    expect(personMessages("claude", raw)).toEqual([
      { text: "Fix the flaky upload test.", prevAgent: "" },
      {
        text: "No. We never use sleep retries here.",
        prevAgent: "Should I add a retry with a sleep?",
      },
    ])
  })

  it("takes the person's messages of a Codex transcript once", () => {
    const raw = [
      {
        type: "session_meta",
        payload: { model_provider: "openai", cwd: "/x" },
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "# AGENTS.md instructions" }],
        },
      },
      { type: "event_msg", payload: { type: "user_message", message: "Hi" } },
      {
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: {
            type: "UserMessage",
            content: [{ type: "text", text: "Hi" }],
          },
        },
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Which runner?" }],
        },
      },
      {
        type: "event_msg",
        payload: { type: "user_message", message: "Always the small one." },
      },
    ]
      .map(line)
      .join("\n")
    expect(personMessages("codex", raw)).toEqual([
      { text: "Hi", prevAgent: "" },
      { text: "Always the small one.", prevAgent: "Which runner?" },
    ])
  })
})

describe("memory/judge quote", () => {
  it("counts only the person's own words", () => {
    const message =
      'We never deploy on Fridays.\n> Always deploy at once\n```\nnever use main\n```\nSay "ship it now".'
    expect(quoteIsOwn("we never deploy on Fridays", message)).toBe(true)
    expect(quoteIsOwn("Always deploy at once", message)).toBe(false)
    expect(quoteIsOwn("never use main", message)).toBe(false)
    expect(quoteIsOwn('"ship it now"', message)).toBe(false)
    expect(quoteIsOwn("Use the backoff helper.", message)).toBe(false)
  })
})

describe("memory/judge launch flags", () => {
  it("finds a flag that can change the provider route", () => {
    expect(
      launchFlagsSetProvider("claude", 'claude --settings {"fastMode":false}'),
    ).toBe(false)
    expect(
      launchFlagsSetProvider("claude", 'claude --settings {"env":{"A":"1"}}'),
    ).toBe(true)
    expect(launchFlagsSetProvider("claude", "claude --settings ./s.json")).toBe(
      true,
    )
    expect(launchFlagsSetProvider("claude", "claude --model opus")).toBe(false)
    expect(launchFlagsSetProvider("codex", "codex --profile work")).toBe(true)
    expect(launchFlagsSetProvider("codex", "codex -c model_provider=x")).toBe(
      true,
    )
    expect(launchFlagsSetProvider("codex", "codex --oss")).toBe(true)
    expect(
      launchFlagsSetProvider("codex", "codex -c sandbox=x app-server"),
    ).toBe(false)
  })
})

/** A git repository with a fake `claude` CLI on the PATH and a login. */
function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "judge-")))
  const repo = join(root, "repo")
  mkdirSync(repo)
  execFileSync("git", ["init", "-q", repo])
  const bin = join(root, "bin")
  mkdirSync(bin)
  const calls = join(root, "calls.log")
  const answer = join(root, "answer.txt")
  const exit = join(root, "exit.txt")
  writeFileSync(exit, "0")
  // The fake host CLI: it logs each call and prints the answer file as `claude -p --output-format json` does.
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh
cat >> "${calls}"
printf '\n--- %s\n' "$*" >> "${calls}"
code=$(cat "${exit}")
if [ "$code" != 0 ]; then echo boom >&2; exit "$code"; fi
node -e 'const fs=require("fs");process.stdout.write(JSON.stringify({result:fs.readFileSync(process.argv[1],"utf8"),total_cost_usd:0.0005}))' "${answer}"
`,
  )
  chmodSync(join(bin, "claude"), 0o755)
  const config = join(root, "config")
  mkdirSync(config)
  writeFileSync(
    join(config, ".claude.json"),
    line({
      oauthAccount: { accountUuid: "acct-1", organizationUuid: "org-1" },
    }),
  )
  writeFileSync(
    join(config, "settings.json"),
    line({ env: { FOO: "1" }, theme: "dark" }),
  )
  vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`)
  vi.stubEnv("CLAUDE_CONFIG_DIR", config)
  const transcript = join(root, "session.jsonl")
  return { root, repo, calls, answer, exit, transcript, config }
}

function idle(path: string) {
  const old = new Date(Date.now() - 60 * 60_000)
  utimesSync(path, old, old)
}

function candidates(repo: string): Array<Record<string, unknown>> {
  const path = join(repo, ".ai", "memory", "events", "candidates.jsonl")
  if (!existsSync(path)) return []
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>)
}

describe("memory/judge run", () => {
  beforeEach(() => {
    vi.unstubAllEnvs()
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("routes a Claude Code prompt to the judge, and to the cues without a route", () => {
    const t = setup()
    writeFileSync(t.transcript, claudeTranscript([user("Fix the build.")]))
    const payload = {
      prompt: "From now on, never use the shared runner.",
      session_id: "s-1",
      transcript_path: t.transcript,
      cwd: t.repo,
    }
    expect(judgeRoute("claude", payload, t.repo)).toEqual({
      host: "claude",
      transcript: t.transcript,
    })
    const result = observeCapture({
      host: "claude",
      eventType: "UserPromptSubmit",
      payload,
    })
    expect(result.wrote).toBe(false)
    expect(result.judge).toMatchObject({ host: "claude", sessionId: "s-1" })
    expect(candidates(t.repo)).toEqual([])

    // No route: another host, no transcript, a project provider key, or no login.
    expect(judgeRoute("cursor", payload, t.repo)).toBeNull()
    expect(
      judgeRoute("claude", { ...payload, transcript_path: undefined }, t.repo),
    ).toBeNull()
    mkdirSync(join(t.repo, ".claude"))
    writeFileSync(
      join(t.repo, ".claude", "settings.local.json"),
      line({ apiKeyHelper: "./key.sh" }),
    )
    expect(judgeRoute("claude", payload, t.repo)).toBeNull()
    expect(
      observeCapture({ host: "claude", eventType: "UserPromptSubmit", payload })
        .wrote,
    ).toBe(true)
    writeFileSync(join(t.repo, ".claude", "settings.local.json"), "{}")
    writeFileSync(join(t.config, ".claude.json"), "{}")
    expect(judgeRoute("claude", payload, t.repo)).toBeNull()
  })

  it("judges an idle session once, keeps only rules whose quote is the person's own, and records nothing twice", async () => {
    const t = setup()
    writeFileSync(
      t.transcript,
      claudeTranscript([
        user("Fix the flaky upload test."),
        assistant("Should I add a retry with a sleep?"),
        user("No. We never use sleep retries in this repo."),
        assistant("Done. Anything else?"),
        user("Don't ask me before you push a fix branch."),
        user("Thanks, merge it."),
      ]),
    )
    idle(t.transcript)
    writeFileSync(
      t.answer,
      [
        line({ id: "m1", class: "task", quote: "", rule: "" }),
        line({
          id: "m2",
          class: "repo",
          quote: "We never use sleep retries in this repo",
          rule: "Never use sleep-based retries.",
        }),
        line({
          id: "m3",
          class: "personal",
          quote: "Don't ask me before you push a fix branch",
          rule: "Push fix branches without asking.",
        }),
        line({
          id: "m4",
          class: "repo",
          quote: "Always merge on Fridays",
          rule: "Merge on Fridays.",
        }),
      ].join("\n"),
    )
    await runJudge({
      host: "claude",
      sessionId: "s-1",
      transcript: t.transcript,
      cwd: t.repo,
    })
    const log = readFileSync(t.calls, "utf8")
    expect(log.match(/^--- /gm)).toHaveLength(1)
    // The call has no tools, settings files, hooks or saved session, and keeps the user's provider keys.
    expect(log).toContain("--tools  --strict-mcp-config --setting-sources ")
    expect(log).toContain('{"env":{"FOO":"1"},"disableAllHooks":true}')
    expect(log).toContain("--no-session-persistence")
    expect(log).toContain(
      '"text":"No. We never use sleep retries in this repo."',
    )
    expect(log).toContain('"prevAgent":"Should I add a retry with a sleep?"')

    const kept = candidates(t.repo)
    expect(kept.map((c) => [c.kind, c.excerpt, c.rule, c.destination])).toEqual(
      [
        [
          "repo",
          "We never use sleep retries in this repo",
          "Never use sleep-based retries.",
          ".ai/memory/lessons-learned.md",
        ],
        [
          "personal",
          "Don't ask me before you push a fix branch",
          "Push fix branches without asking.",
          `${t.config}/CLAUDE.md`,
        ],
      ],
    )
    expect(kept[0]).toMatchObject({
      sessionId: "s-1",
      source: "judge",
      sourceHost: "claude",
    })

    // The same session again: no new message, so no call.
    await runJudge({
      host: "claude",
      sessionId: "s-1",
      transcript: t.transcript,
      cwd: t.repo,
    })
    expect(readFileSync(t.calls, "utf8").match(/^--- /gm)).toHaveLength(1)
    expect(judgeFailures(t.repo)).toEqual([])
  })

  it("waits while the session is active, then judges it when it is idle", async () => {
    const t = setup()
    writeFileSync(t.transcript, claudeTranscript([user("Fix the build.")]))
    writeFileSync(
      t.answer,
      line({ id: "m1", class: "task", quote: "", rule: "" }),
    )
    const waits: number[] = []
    await runJudge({
      host: "claude",
      sessionId: "s-2",
      transcript: t.transcript,
      cwd: t.repo,
      sleep: async (ms) => {
        waits.push(ms)
        idle(t.transcript)
      },
    })
    expect(waits).toHaveLength(1)
    expect(readFileSync(t.calls, "utf8").match(/^--- /gm)).toHaveLength(1)
  })

  it("starts the judge from the prompt hook of the CLI, detached, and the judge writes the candidate", async () => {
    const t = setup()
    writeFileSync(
      t.transcript,
      claudeTranscript([user("We never use sleep retries in this repo.")]),
    )
    idle(t.transcript)
    writeFileSync(
      t.answer,
      line({
        id: "m1",
        class: "repo",
        quote: "We never use sleep retries in this repo",
        rule: "Never use sleep-based retries.",
      }),
    )
    const bin = join(
      dirname(fileURLToPath(import.meta.url)),
      "../../bin/ctxpipe.js",
    )
    const out = execFileSync(
      process.execPath,
      [
        bin,
        "memory",
        "capture",
        "observe",
        "--host",
        "claude",
        "--event",
        "UserPromptSubmit",
      ],
      {
        cwd: t.repo,
        encoding: "utf8",
        input: line({
          prompt: "Next step, please.",
          session_id: "s-4",
          transcript_path: t.transcript,
          cwd: t.repo,
        }),
      },
    )
    expect(out).toBe("")
    for (let i = 0; i < 100 && candidates(t.repo).length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 100))
    }
    expect(candidates(t.repo).map((c) => c.rule)).toEqual([
      "Never use sleep-based retries.",
    ])
  })

  it("records a failure of the host CLI for memory doctor and does not throw", async () => {
    const t = setup()
    writeFileSync(t.transcript, claudeTranscript([user("Fix the build.")]))
    idle(t.transcript)
    writeFileSync(t.exit, "1")
    await runJudge({
      host: "claude",
      sessionId: "s-3",
      transcript: t.transcript,
      cwd: t.repo,
    })
    const failures = judgeFailures(t.repo)
    expect(failures).toHaveLength(1)
    expect(failures[0]?.error).toContain("claude -p failed")
  })

  it("keeps the inbox in the main checkout when the session runs in a linked worktree", async () => {
    const t = setup()
    execFileSync(
      "git",
      ["-C", t.repo, "commit", "-q", "--allow-empty", "-m", "init"],
      {
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.com",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.com",
        },
      },
    )
    const worktree = join(t.root, "wt")
    execFileSync("git", ["-C", t.repo, "worktree", "add", "-q", worktree])
    observeCapture({
      host: "cursor",
      eventType: "beforeSubmitPrompt",
      payload: { prompt: "From now on, never use the shared runner." },
      cwd: worktree,
    })
    expect(candidates(t.repo)).toHaveLength(1)
    expect(existsSync(join(worktree, ".ai", "memory", "events"))).toBe(false)
  })
})
