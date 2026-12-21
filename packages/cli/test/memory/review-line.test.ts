import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterEach, describe, expect, it, vi } from "vitest"

import {
  appendCandidate,
  type CaptureHost,
  openCandidates,
} from "../../src/memory/capture.js"
import { stubCueEnv } from "./cue-env.js"

const BIN = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../bin/ctxpipe.js",
)

function setup() {
  stubCueEnv()
  const repo = mkdtempSync(join(tmpdir(), "ctxpipe-review-line-"))
  execFileSync("git", ["init", "-q", repo])
  return repo
}

/** A hook of a host, with its payload, started in `cwd`: its stdout. */
function start(
  repo: string,
  host: string,
  event: string,
  payload: Record<string, unknown>,
  env: Record<string, string> = {},
  cwd = repo,
): string {
  return spawnSync(
    process.execPath,
    [
      BIN,
      ...["memory", "capture", "observe", "--host", host, "--event", event],
    ],
    {
      cwd,
      encoding: "utf8",
      input: JSON.stringify(payload),
      env: { ...process.env, ...env },
    },
  ).stdout
}

/** The hosts of the open candidates: a host with no runner gets cue candidates. */
function candidateHosts(repo: string): unknown[] {
  return openCandidates(repo).candidates.map((c) => c.sourceHost)
}

/** One open repo candidate that came through `host`. */
function candidate(repo: string, host: CaptureHost, excerpt: string) {
  appendCandidate(repo, {
    sessionId: `${host}-1`,
    kind: "repo",
    destination: ".ai/memory/lessons-learned.md",
    excerpt,
    host,
  })
}

/** The `judge-route` detail of `memory doctor`. */
function judgeRoute(repo: string): string | undefined {
  const doctor = JSON.parse(
    spawnSync(process.execPath, [BIN, "memory", "doctor", "--json"], {
      cwd: repo,
      encoding: "utf8",
    }).stdout,
  ) as { checks: Array<{ name: string; detail: string }> }
  return doctor.checks.find((c) => c.name === "judge-route")?.detail
}

/** The `judge-route` detail of `memory doctor` after `memory init` for one agent. */
function judgeRouteAfterInit(repo: string, agent: string): string {
  const init = spawnSync(
    process.execPath,
    [BIN, "memory", "init", "--scope", "repo", "--agents", agent, "--yes"],
    {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, HOME: mkdtempSync(join(tmpdir(), "home-")) },
    },
  )
  expect(init.status, init.stderr).toBe(0)
  return judgeRoute(repo) ?? ""
}

describe("memory/review line", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("adds the review line to a Cursor session that starts, as Cursor context", () => {
    const repo = setup()
    const payload = {
      session_id: "c-6",
      cursor_version: "3.27.12",
      workspace_roots: [repo],
    }
    expect(start(repo, "cursor", "sessionStart", payload)).toBe("")
    candidate(repo, "opencode", "Keep each pull request under 400 lines.")
    candidate(repo, "cursor", "Tag each release.")
    // A personal candidate does not count: no agent reviews it.
    appendCandidate(repo, {
      sessionId: "cursor-2",
      kind: "personal",
      destination: "the user instructions of your agent host",
      excerpt: "Never ask me before a deploy.",
      host: "cursor",
    })
    // A session with no route gets the count of each open repo candidate,
    // and no command: the agent reviews them only when the person asks.
    expect(JSON.parse(start(repo, "cursor", "sessionStart", payload))).toEqual({
      additional_context:
        "2 memory candidates wait. Review them only when the person asks for it.",
    })
    // memory doctor names why Cursor uses the cues.
    expect(judgeRouteAfterInit(repo, "cursor")).toContain(
      "Cursor uses the cues: its headless CLI sends its request in Cursor's own protocol",
    )
  })

  it("adds the review line to a GitHub Copilot session that starts, as Copilot context", () => {
    const repo = setup()
    // The snake_case payload of the PascalCase event name.
    const payload = {
      hook_event_name: "SessionStart",
      session_id: "v-1",
      timestamp: "2026-12-12T01:00:00.000Z",
      cwd: repo,
      source: "new",
    }
    expect(start(repo, "vscode", "SessionStart", payload)).toBe("")
    candidate(repo, "vscode", "Pin each GitHub Action to a commit.")
    // The Copilot CLI reads the top-level key, and VS Code the nested one.
    const count =
      "1 memory candidate waits. Review them only when the person asks for it."
    expect(JSON.parse(start(repo, "vscode", "SessionStart", payload))).toEqual({
      additionalContext: count,
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: count,
      },
    })
    // memory doctor names why GitHub Copilot uses the cues.
    expect(judgeRouteAfterInit(repo, "vscode")).toContain(
      "GitHub Copilot uses the cues: its hooks give no reply text",
    )
  })

  it("adds the review line to a Devin session that runs the Claude Code hook, as Devin context", () => {
    const repo = setup()
    const payload = {
      hook_event_name: "SessionStart",
      session_id: "d-1",
      source: "startup",
    }
    // Devin sets DEVIN_PROJECT_DIR for each hook; Claude Code does not.
    const env = { DEVIN_PROJECT_DIR: repo }
    expect(start(repo, "claude", "SessionStart", payload, env)).toBe("")
    candidate(repo, "devin", "Run the smoke test before each deploy.")
    expect(
      JSON.parse(start(repo, "claude", "SessionStart", payload, env)),
    ).toEqual({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext:
          "1 memory candidate waits. Review them only when the person asks for it.",
      },
    })
    // A prompt of the Claude Code hook in Devin uses the cues, and memory
    // doctor names why.
    start(
      repo,
      "claude",
      "UserPromptSubmit",
      {
        ...payload,
        hook_event_name: "UserPromptSubmit",
        prompt: "Fix the build.",
      },
      env,
    )
    expect(judgeRoute(repo)).toContain(
      "the Claude Code hook runs in Devin, which has no runner",
    )
  })

  it("names the reason for a Cursor prompt of the Claude Code hook that gives only a conversation id", () => {
    const repo = setup()
    start(repo, "claude", "UserPromptSubmit", {
      hook_event_name: "beforeSubmitPrompt",
      cursor_version: "1.0.0",
      conversation_id: "c-1",
      prompt: "Fix the build.",
    })
    expect(judgeRoute(repo)).toContain(
      "the Claude Code hook runs in Cursor, which has no runner",
    )
  })

  it("answers each Gemini CLI hook with JSON, makes a cue candidate of a prompt, and adds the review line as Gemini context", () => {
    const repo = setup()
    const base = {
      session_id: "g-5",
      cwd: repo,
      timestamp: "2026-12-12T01:00:00.000Z",
    }
    const session = {
      ...base,
      hook_event_name: "SessionStart",
      source: "startup",
    }
    // Gemini CLI parses the stdout of each hook as JSON, so each hook answers
    // with a JSON object.
    expect(JSON.parse(start(repo, "gemini", "SessionStart", session))).toEqual(
      {},
    )
    expect(
      JSON.parse(
        start(repo, "gemini", "BeforeAgent", {
          ...base,
          hook_event_name: "BeforeAgent",
          prompt: "From now on, keep each commit to one topic.",
        }),
      ),
    ).toEqual({})
    expect(candidateHosts(repo)).toEqual(["gemini"])
    expect(judgeRouteAfterInit(repo, "gemini")).toContain(
      "Gemini CLI uses the cues: it has no proven runner",
    )
    expect(JSON.parse(start(repo, "gemini", "SessionStart", session))).toEqual({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext:
          "1 memory candidate waits. Review them only when the person asks for it.",
      },
    })
  })

  it("makes a cue candidate of a Cline prompt from its task payload and adds the review line as Cline context", () => {
    const repo = setup()
    const payload = (event: string, extra: Record<string, unknown> = {}) => ({
      clineVersion: "4.1.28",
      hookName: event,
      taskId: "t-1",
      workspaceRoots: [repo],
      ...extra,
    })
    // Cline takes an empty answer as no change.
    expect(
      start(
        repo,
        "cline",
        "UserPromptSubmit",
        payload("UserPromptSubmit", {
          userPromptSubmit: {
            prompt: "From now on, keep each test file under 300 lines.",
            attachments: [],
          },
        }),
      ),
    ).toBe("")
    expect(candidateHosts(repo)).toEqual(["cline"])
    expect(judgeRouteAfterInit(repo, "cline")).toContain(
      "Cline uses the cues: it has no proven runner",
    )
    // The TaskStart and TaskResume hooks both run the review line.
    for (const hook of ["TaskStart", "TaskResume"]) {
      expect(
        JSON.parse(start(repo, "cline", "SessionStart", payload(hook))),
      ).toEqual({
        contextModification:
          "1 memory candidate waits. Review them only when the person asks for it.",
      })
    }
  })

  it("makes one cue candidate of an Antigravity prompt for all model calls of its turn, and adds the review line", () => {
    const repo = setup()
    const payload = (event: string, extra: Record<string, unknown> = {}) => ({
      conversationId: "a-1",
      workspacePaths: [repo],
      // Empty when the conversation has no workspace: capture finds the
      // repository from `workspacePaths`.
      cwd: "",
      hookEventName: event,
      ...extra,
    })
    const turn = {
      lastUserInput: "From now on, keep each module under 400 lines.",
    }
    // PreInvocation runs before each model call of the turn.
    for (let call = 0; call < 3; call += 1)
      expect(
        JSON.parse(
          start(
            repo,
            "antigravity",
            "PreInvocation",
            payload("PreInvocation", { ...turn, invocationNum: call }),
            {},
            tmpdir(),
          ),
        ),
      ).toEqual({})
    expect(candidateHosts(repo)).toEqual(["antigravity"])
    expect(judgeRouteAfterInit(repo, "antigravity")).toContain(
      "Antigravity uses the cues: it has no proven runner",
    )
    expect(
      JSON.parse(
        start(repo, "antigravity", "SessionStart", payload("SessionStart")),
      ),
    ).toEqual({
      injectSteps: [
        {
          systemMessage: {
            systemMessage:
              "1 memory candidate waits. Review them only when the person asks for it.",
          },
        },
      ],
    })
  })
})
