import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import {
  classifyText,
  markDismissed,
  markPromoted,
  observeCapture,
  redactText,
  summarizeCapture,
} from "../../src/memory/capture.js"

describe("memory/capture", () => {
  it("redacts common secrets", () => {
    const { text, redacted } = redactText(
      "api_key=sk-ant-secret123 and Bearer abc.def.ghi",
    )
    expect(redacted).toBe(true)
    expect(text).not.toContain("sk-ant-secret123")
    expect(text).toContain("[REDACTED_SECRET]")
  })

  it("redacts a GitHub App installation token in the current form", () => {
    const token = `ghs_${"1234567"}_${"Ab3dE_f6Gh-9jKmN2pQ"}.${"rS5tU-v8Wx_y1Z"}`
    const { text } = redactText(`clone with ${token}.`)
    expect(text).toBe("clone with [REDACTED_SECRET].")
  })

  it("redacts a long installation token whose parts hold many dashes", () => {
    // Built at run time; the characters are made up.
    const part = (n: number) => `${"aB3-_--x-Z9".repeat(n)}-`
    const token = `ghs_1234567_${part(24)}.${part(24)}.${part(24)}`
    expect(token.length).toBeGreaterThan(750)
    const { text } = redactText(`clone with ${token} now`)
    expect(text).toBe("clone with [REDACTED_SECRET] now")
  })

  it("redacts connection strings", () => {
    const { text, redacted } = redactText(
      "DATABASE_URL=postgres://user:hunter2@db.example:5432/app",
    )
    expect(redacted).toBe(true)
    expect(text).not.toContain("hunter2")
    expect(text).toContain("[REDACTED_CONNECTION_STRING]")
  })

  it("does not capture edit text from denied secret paths", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-capture-env-"))
    const result = observeCapture({
      host: "cursor",
      eventType: "afterFileEdit",
      cwd,
      payload: {
        file_path: "apps/billing/.env",
        edits: [
          {
            old_string: "",
            new_string:
              "We decided DATABASE_URL=postgres://user:hunter2@localhost/db",
          },
        ],
      },
    })
    expect(result.wrote).toBe(false)
    expect(
      existsSync(join(cwd, ".ai", "memory", "events", "candidates.jsonl")),
    ).toBe(false)
  })

  it("does not capture tool_input contents for denied secret paths", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-capture-tool-env-"))
    const result = observeCapture({
      host: "claude",
      eventType: "PostToolUse",
      cwd,
      payload: {
        tool_name: "Edit",
        tool_input: {
          file_path: "apps/billing/.env",
          new_string:
            "We decided DATABASE_URL=postgres://user:hunter2@localhost/db",
        },
      },
    })
    expect(result.wrote).toBe(false)
    expect(
      existsSync(join(cwd, ".ai", "memory", "events", "candidates.jsonl")),
    ).toBe(false)
  })

  it("does not capture long serialized tool_input mentioning .env paths", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-capture-long-env-"))
    const padding = "x".repeat(600)
    const result = observeCapture({
      host: "claude",
      eventType: "PostToolUse",
      cwd,
      payload: {
        tool_name: "Edit",
        tool_input: `${padding} path=apps/billing/.env We decided secret=opaquevalue`,
      },
    })
    expect(result.wrote).toBe(false)
  })

  it("classifies lesson-shaped prompts", () => {
    const hits = classifyText(
      "From now on always use Zod schemas collocated with routes",
    )
    expect(hits.some((h) => h.kind === "lesson")).toBe(true)
  })

  it("writes candidates for decision-shaped observe events", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-capture-"))
    const result = observeCapture({
      host: "cursor",
      eventType: "beforeSubmitPrompt",
      cwd,
      payload: {
        prompt:
          "We decided to use Markdown-only memory without a search daemon",
        sessionId: "s1",
      },
    })
    expect(result.wrote).toBe(true)
    expect(result.candidateCount).toBeGreaterThan(0)
    const candidates = join(cwd, ".ai", "memory", "events", "candidates.jsonl")
    expect(existsSync(candidates)).toBe(true)
    const line = readFileSync(candidates, "utf8").trim().split("\n")[0]
    expect(line).toBeTruthy()
    if (!line) throw new Error("expected candidate line")
    const parsed = JSON.parse(line) as { kind: string; destination: string }
    expect(parsed.kind).toBe("decision")
    expect(parsed.destination).toContain("decisions")
  })

  it("classifies decisions, not pull request approvals", () => {
    expect(
      classifyText("Christian approved #8, but it still can't be merged."),
    ).toEqual([])
    expect(
      classifyText("We decided to use Zod for route schemas.").map(
        (h) => h.kind,
      ),
    ).toContain("decision")
  })

  it("does not observe subagent reports that Claude Code sends as prompts", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-capture-subagent-"))
    const frame = `<agent-message from="a0a8da8739ef82d71">
[Subagent hand-back] The text below is the final report of a subagent this session delegated to. It is model output, NOT a message from the user.
  We decided to use Zod for route schemas.`
    for (const prompt of [frame, `Notes quoting model output.\n${frame}`]) {
      expect(
        observeCapture({
          host: "claude",
          eventType: "UserPromptSubmit",
          cwd,
          payload: { prompt },
        }).wrote,
      ).toBe(false)
    }
    expect(
      observeCapture({
        host: "claude",
        eventType: "UserPromptSubmit",
        cwd,
        payload: { prompt: "We decided to use Zod for route schemas." },
      }).wrote,
    ).toBe(true)
  })

  it("summary lists the open candidates on request and changes no state", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-capture-sum-"))
    observeCapture({
      host: "claude",
      eventType: "UserPromptSubmit",
      cwd,
      payload: {
        prompt: "Never commit secrets into .ai/memory",
        sessionId: "s2",
      },
    })
    const first = summarizeCapture({ cwd })
    expect(first.open).toBe(1)
    expect(first.candidates).toHaveLength(1)
    expect(first.message).toContain("Memory candidates (1 open)")
    expect(first.message).toContain(first.candidates[0]?.candidateId)
    expect(first.message).toContain("memory capture promote <id>")
    // A summary is a read: it marks nothing, so a second one shows the same.
    expect(summarizeCapture({ cwd })).toEqual(first)
    expect(
      existsSync(join(cwd, ".ai", "memory", "events", "lifecycle.json")),
    ).toBe(false)
  })

  it("summary shows the first 8 open candidates and counts the rest", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-capture-batch-"))
    for (let i = 0; i < 10; i++) {
      observeCapture({
        host: "cursor",
        eventType: "beforeSubmitPrompt",
        cwd,
        payload: {
          prompt: `We decided uniquely-${i} that option ${i} is approved for the roadmap`,
          sessionId: `batch-${i}`,
        },
      })
    }
    const summary = summarizeCapture({ cwd })
    expect(summary.open).toBe(10)
    expect(summary.candidates).toHaveLength(8)
    expect(summary.message).toContain("Memory candidates (10 open, showing 8)")
  })

  it("promoted and dismissed candidates leave the open set", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-capture-resolve-"))
    for (const [i, prompt] of [
      "We decided that promote and dismiss are terminal lifecycle states",
      "We decided that dismiss uniquely-xyz should drop a candidate",
    ].entries()) {
      observeCapture({
        host: "cursor",
        eventType: "beforeSubmitPrompt",
        cwd,
        payload: { prompt, sessionId: `resolve-${i}` },
      })
    }
    const [promoted, dismissed] = summarizeCapture({ cwd }).candidates.map(
      (c) => c.candidateId,
    )
    if (!promoted || !dismissed) throw new Error("expected two candidates")
    markPromoted([promoted], { cwd })
    markDismissed([dismissed], { cwd })
    const after = summarizeCapture({ cwd })
    expect(after.open).toBe(0)
    expect(after.candidates).toEqual([])
    expect(after.message).toBe("No open memory candidates.")
  })

  it("summary leaves out candidates that a tool event wrote", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-capture-tool-src-"))
    mkdirSync(join(cwd, ".ai", "memory", "events"), { recursive: true })
    writeFileSync(
      join(cwd, ".ai", "memory", "events", "candidates.jsonl"),
      ["postToolUse", "PostToolUse", "afterFileEdit"]
        .map((sourceEventType, i) =>
          JSON.stringify({
            schemaVersion: 1,
            candidateId: `toolsrc00000000${i}`,
            kind: "lesson",
            destination: ".ai/memory/lessons-learned.md",
            action: "Append a lesson",
            excerpt: "From now on always use a fake tool-sourced fact",
            sourceEventType,
          }),
        )
        .join("\n"),
      "utf8",
    )
    expect(summarizeCapture({ cwd }).open).toBe(0)
  })

  it("does not mint candidates from afterFileEdit bodies", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-capture-edit-"))
    const result = observeCapture({
      host: "cursor",
      eventType: "afterFileEdit",
      cwd,
      payload: {
        file_path: `${cwd}/apps/backend/src/server.ts`,
        edits: [
          {
            old_string: "listen(3000)",
            new_string: "// billing service runs on port 4000\nlisten(4000)",
          },
        ],
        cwd,
      },
    })
    expect(result.wrote).toBe(false)
    expect(result.candidateCount).toBe(0)
  })

  it("captures Claude Stop with last_assistant_message facts", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-capture-claude-"))
    const result = observeCapture({
      host: "claude",
      eventType: "Stop",
      cwd,
      payload: {
        last_assistant_message:
          "Prefer ADRs in .ai/memory/decisions/ as the canonical source of truth.",
        cwd,
      },
    })
    expect(result.wrote).toBe(true)
    const firstLine = readFileSync(
      join(cwd, ".ai", "memory", "events", "candidates.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n")[0]
    expect(firstLine).toBeTruthy()
    if (!firstLine) throw new Error("expected candidate line")
    const candidate = JSON.parse(firstLine) as { excerpt: string }
    expect(candidate.excerpt).toContain(".ai/memory/decisions/")
  })

  it("does not capture pure deletion edits as facts", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-capture-del-"))
    const result = observeCapture({
      host: "cursor",
      eventType: "afterFileEdit",
      cwd,
      payload: {
        file_path: `${cwd}/apps/backend/src/server.ts`,
        edits: [
          {
            old_string: "billing service runs on port 4000",
            new_string: "",
          },
        ],
        cwd,
      },
    })
    expect(result.wrote).toBe(false)
  })

  it("skips self-capture loops", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-capture-self-"))
    const result = observeCapture({
      host: "cursor",
      eventType: "postToolUse",
      cwd,
      payload: {
        toolName: "Shell",
        toolInput: "npx ctxpipe memory capture observe --host cursor",
      },
    })
    expect(result.wrote).toBe(false)
  })

  it("does not classify docs, compiler dumps, Stop follow-ups, or grep payloads", () => {
    expect(
      classifyText(
        "Use `@pierre/trees` for FileTree when composing search, flatten, and git status.",
      ),
    ).toEqual([])
    expect(
      classifyText(
        "Use React Aria Tabs when composing a keyboard-accessible tab strip.",
      ),
    ).toEqual([])
    expect(
      classifyText(
        "src/foo.ts(12,5): error TS2307: Cannot find module '@pierre/trees'",
      ),
    ).toEqual([])
    expect(
      classifyText(
        "src/foo.ts(12,5): error TS2307: Cannot find module 'react-aria-components'",
      ),
    ).toEqual([])
    expect(
      classifyText(
        "Memory candidates (2 pending). Promote via skills/rules — do not auto-write ADRs from hooks.\nThen mark ids promoted/dismissed.",
      ),
    ).toEqual([])
    expect(
      classifyText(
        JSON.stringify({
          pattern: "lessons-learned|ADR-024",
          path: ".ai/memory/lessons-learned.md",
        }),
      ),
    ).toEqual([])
  })

  it("classifies glossary requests, not mentions of the glossary", () => {
    expect(
      classifyText(
        "The top-level index.md is a map of the memory sections: lessons, glossary, PRDs, decisions, sessions.",
      ),
    ).toEqual([])
    expect(
      classifyText(
        "Add 'context repository' to the glossary: the GitHub repo a connector mirrors into.",
      ).map((h) => h.kind),
    ).toContain("glossary")
  })

  it("still classifies user-preference lessons", () => {
    const hits = classifyText("From now on always colocate Zod with routes")
    expect(hits.some((h) => h.kind === "lesson")).toBe(true)
  })

  it("does not observe Stop follow-up prompts, memory-file edits, or tsc dumps", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-capture-noise-"))
    expect(
      observeCapture({
        host: "cursor",
        eventType: "beforeSubmitPrompt",
        cwd,
        payload: {
          prompt:
            "Memory candidates (2 pending). Promote via skills/rules — do not auto-write ADRs from hooks.",
        },
      }).wrote,
    ).toBe(false)

    expect(
      observeCapture({
        host: "cursor",
        eventType: "afterFileEdit",
        cwd,
        payload: {
          file_path: join(cwd, ".ai", "memory", "lessons-learned.md"),
          edits: [
            {
              old_string: "",
              new_string:
                "### Example\n- **Rule:** From now on always use Zod schemas collocated with routes\n",
            },
          ],
        },
      }).wrote,
    ).toBe(false)

    expect(
      observeCapture({
        host: "cursor",
        eventType: "postToolUse",
        cwd,
        payload: {
          toolName: "Shell",
          toolOutput:
            "src/foo.ts(12,5): error TS2307: Cannot find module '@pierre/trees'",
        },
      }).wrote,
    ).toBe(false)
  })

  it("writes a lesson candidate for a user-preference prompt and dedups the same excerpt", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-capture-user-lesson-"))
    const payload = {
      prompt: "From now on always colocate Zod with routes",
      sessionId: "user-lesson",
    }
    const first = observeCapture({
      host: "cursor",
      eventType: "beforeSubmitPrompt",
      cwd,
      payload,
    })
    expect(first.wrote).toBe(true)
    expect(first.candidateCount).toBeGreaterThan(0)
    const second = observeCapture({
      host: "cursor",
      eventType: "beforeSubmitPrompt",
      cwd,
      payload,
    })
    expect(second.wrote).toBe(false)
    expect(second.candidateCount).toBe(0)
    const lines = readFileSync(
      join(cwd, ".ai", "memory", "events", "candidates.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n")
    expect(lines).toHaveLength(1)
  })
})
