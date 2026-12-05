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

  it("records only a person's prompt, not assistant text, tool output, or edits", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-capture-sources-"))
    const rule = "From now on always use pnpm, never npm."
    for (const [eventType, payload] of [
      ["Stop", { last_assistant_message: rule }],
      [
        "PostToolUse",
        { tool_name: "Bash", tool_input: rule, tool_output: rule },
      ],
      [
        "afterFileEdit",
        { file_path: "README.md", edits: [{ new_string: rule }] },
      ],
    ] as const) {
      expect(
        observeCapture({ host: "claude", eventType, cwd, payload }).wrote,
      ).toBe(false)
    }
    expect(
      observeCapture({
        host: "claude",
        eventType: "UserPromptSubmit",
        cwd,
        payload: { prompt: rule },
      }).wrote,
    ).toBe(true)
  })

  it("records a person's rule about memory capture itself", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-capture-about-capture-"))
    expect(
      observeCapture({
        host: "claude",
        eventType: "UserPromptSubmit",
        cwd,
        payload: {
          prompt: "From now on, memory capture must skip orchestrator text.",
        },
      }).wrote,
    ).toBe(true)
  })

  it("does not record a program's envelope or memory upkeep as a prompt", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-capture-envelope-"))
    const rule = "We don't want count limits in ingest; never add one again."
    for (const prompt of [
      `<paseo-system version="1" kind="agent-message">\n${rule}\n</paseo-system>`,
      `<task-notification>\n<result>${rule}</result>\n</task-notification>`,
      `<system-reminder>${rule}</system-reminder>`,
      `<command-name>/review</command-name>\n${rule}`,
      `Memory candidates (2 open). ${rule}`,
      `Run npx ctxpipe memory capture dismiss abc. ${rule}`,
      `/capture-lesson ${rule}`,
    ]) {
      expect(
        observeCapture({
          host: "claude",
          eventType: "UserPromptSubmit",
          cwd,
          payload: { prompt },
        }).wrote,
      ).toBe(false)
    }
  })

  it("does not record a message that an orchestrator sends from another agent", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-capture-agent-message-"))
    const rule = "Never run two leads for one epic."
    for (const prompt of [
      // Paseo puts its envelope after the text of the message.
      `${rule}\n\n<paseo-message kind="agent-message" message-id="00000000-0000-4000-8000-000000000001" source-agent-id="00000000-0000-4000-8000-000000000002" length="33"/>`,
      `${rule}\n<acme-notification kind="schedule"/>\n`,
      `${rule}\n\n<paseo-message kind="agent-message" source-agent-title="Lead -> Builder" length="33"/>`,
      `<cross-session-message from="lead">\n${rule}\n</cross-session-message>`,
    ]) {
      expect(
        observeCapture({
          host: "claude",
          eventType: "UserPromptSubmit",
          cwd,
          payload: { prompt },
        }).wrote,
      ).toBe(false)
    }
    // A person's rule can end with a tag of their own code.
    expect(
      observeCapture({
        host: "claude",
        eventType: "UserPromptSubmit",
        cwd,
        payload: {
          prompt: `From now on always use <Button variant="primary"/>`,
        },
      }).wrote,
    ).toBe(true)
  })

  it("records no candidate from the replay set of real messages between agents", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-capture-agent-replay-"))
    const prompts = readFileSync(
      join(import.meta.dirname, "fixtures/agent-prompts.jsonl"),
      "utf8",
    )
      .split("\n")
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as { text: string }).text)
    expect(prompts.length).toBeGreaterThan(100)
    // Each message holds a rule cue. A question or a time word rejects some
    // of them; for the rest, only the envelope stops the message.
    expect(prompts.filter((prompt) => classifyText(prompt)).length).toBe(73)
    for (const prompt of prompts) {
      expect(
        observeCapture({
          host: "claude",
          eventType: "UserPromptSubmit",
          cwd,
          payload: { prompt },
        }).wrote,
      ).toBe(false)
    }
  })

  it("classifies a person's rule or correction, not a task, a retry, or a question", () => {
    for (const rule of [
      "From now on always colocate Zod with routes",
      "We don't use that hosting provider anymore, remove those steps",
      "I've told you before: you should be able to merge it yourself",
      "Why did you ask me to run that? Don't ask me for ids again",
      "That's wrong, preview stacks should never be in the core account",
      "I didn't ask for an auto-connect timer",
    ]) {
      expect(classifyText(rule)?.kind).toBe("lesson")
    }
    for (const task of [
      "Try again, the key is set now",
      "Can you check the CI run of the last commit?",
      "Add a retry to the webhook handler and open a PR",
      "Use the second account for the reviewer this time",
    ]) {
      expect(classifyText(task)).toBeUndefined()
    }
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
    const candidates = join(cwd, ".ai", "memory", "events", "candidates.jsonl")
    expect(existsSync(candidates)).toBe(true)
    const line = readFileSync(candidates, "utf8").trim().split("\n")[0]
    expect(line).toBeTruthy()
    if (!line) throw new Error("expected candidate line")
    const parsed = JSON.parse(line) as { kind: string; destination: string }
    expect(parsed.kind).toBe("decision")
    expect(parsed.destination).toContain("decisions")
  })

  it("records one candidate with only the rule sentence, and the summary shows it for promotion", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-capture-one-rule-"))
    const result = observeCapture({
      host: "claude",
      eventType: "UserPromptSubmit",
      cwd,
      payload: {
        prompt:
          "Look at the failing build first.\nFrom now on, we decided that every package release goes through a changeset. Reply OK only.",
      },
    })
    expect(result.wrote).toBe(true)
    const summary = summarizeCapture({ cwd })
    expect(summary.candidates).toEqual([
      expect.objectContaining({
        kind: "lesson",
        excerpt:
          "From now on, we decided that every package release goes through a changeset.",
      }),
    ])
  })

  it("keeps a rule that runs over more than one line, and splits list items", () => {
    expect(
      classifyText("From now on, use\npnpm instead of npm. Reply OK only.")
        ?.excerpt,
    ).toBe("From now on, use pnpm instead of npm.")
    expect(
      classifyText("From now on:\nUse pnpm for every package install.")
        ?.excerpt,
    ).toBe("From now on: Use pnpm for every package install.")
    expect(
      classifyText(
        "From now on:\n- Use pnpm for all installs.\n- Pin each version.\n\nThen fix the build.",
      )?.excerpt,
    ).toBe("From now on: - Use pnpm for all installs. - Pin each version.")
    expect(
      classifyText(
        "1. yes, raise the cap\n2. we don't want a manual approval step\n3. ok",
      )?.excerpt,
    ).toBe("2. we don't want a manual approval step")
    expect(
      classifyText(
        "From now on, pin dependencies (e.g. React) to exact versions. Reply OK only.",
      )?.excerpt,
    ).toBe("From now on, pin dependencies (e.g. React) to exact versions.")
    // A "don't" cue stops at a sentence end, so this task is not a rule.
    expect(
      classifyText("Don't worry. Use the staging key. Then open the PR."),
    ).toBeUndefined()
    // A cue that spans a sentence end keeps the two sentences that hold it.
    expect(
      classifyText(
        "Prefer small PRs. Open three of them instead of one big PR. Then merge.",
      )?.excerpt,
    ).toBe("Prefer small PRs. Open three of them instead of one big PR.")
  })

  it("classifies decisions, not pull request approvals", () => {
    expect(
      classifyText("Christian approved #8, but it still can't be merged."),
    ).toBeUndefined()
    expect(classifyText("We decided to use Zod for route schemas.")?.kind).toBe(
      "decision",
    )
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

  it("summary leaves out candidates that a Stop or tool event of an older init wrote", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-capture-tool-src-"))
    mkdirSync(join(cwd, ".ai", "memory", "events"), { recursive: true })
    writeFileSync(
      join(cwd, ".ai", "memory", "events", "candidates.jsonl"),
      ["postToolUse", "PostToolUse", "afterFileEdit", "Stop", "stop"]
        .map((sourceEventType, i) =>
          JSON.stringify({
            schemaVersion: 1,
            candidateId: `toolsrc00000000${i}`,
            kind: "lesson",
            destination: ".ai/memory/lessons-learned.md",
            excerpt: "From now on always use a fake tool-sourced fact",
            sourceEventType,
          }),
        )
        .map((line) => `${line}\n`)
        .join(""),
      "utf8",
    )
    expect(summarizeCapture({ cwd }).open).toBe(0)
    // The hidden candidate does not stop the same rule from a person's prompt.
    const fromPerson = observeCapture({
      host: "claude",
      eventType: "UserPromptSubmit",
      cwd,
      payload: { prompt: "From now on always use a fake tool-sourced fact" },
    })
    expect(fromPerson.wrote).toBe(true)
    expect(summarizeCapture({ cwd }).open).toBe(1)
  })

  it("does not classify docs, compiler dumps, Stop follow-ups, or grep payloads", () => {
    expect(
      classifyText(
        "Use `@pierre/trees` for FileTree when composing search, flatten, and git status.",
      ),
    ).toBeUndefined()
    expect(
      classifyText(
        "Use React Aria Tabs when composing a keyboard-accessible tab strip.",
      ),
    ).toBeUndefined()
    expect(
      classifyText(
        "src/foo.ts(12,5): error TS2307: Cannot find module '@pierre/trees'",
      ),
    ).toBeUndefined()
    expect(
      classifyText(
        "src/foo.ts(12,5): error TS2307: Cannot find module 'react-aria-components'",
      ),
    ).toBeUndefined()
    expect(
      classifyText(
        "Memory candidates (2 pending). Promote via skills/rules — do not auto-write ADRs from hooks.\nThen mark ids promoted/dismissed.",
      ),
    ).toBeUndefined()
    expect(
      classifyText(
        JSON.stringify({
          pattern: "lessons-learned|ADR-024",
          path: ".ai/memory/lessons-learned.md",
        }),
      ),
    ).toBeUndefined()
  })

  it("classifies glossary requests, not mentions of the glossary", () => {
    expect(
      classifyText(
        "The top-level index.md is a map of the memory sections: lessons, glossary, PRDs, decisions, sessions.",
      ),
    ).toBeUndefined()
    expect(
      classifyText(
        "Add 'context repository' to the glossary: the GitHub repo a connector mirrors into.",
      )?.kind,
    ).toBe("glossary")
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
    const second = observeCapture({
      host: "cursor",
      eventType: "beforeSubmitPrompt",
      cwd,
      payload,
    })
    expect(second.wrote).toBe(false)
    const lines = readFileSync(
      join(cwd, ".ai", "memory", "events", "candidates.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n")
    expect(lines).toHaveLength(1)
  })
})
