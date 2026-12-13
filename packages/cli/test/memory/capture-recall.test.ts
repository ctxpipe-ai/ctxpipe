import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  classifyText,
  observeCapture,
  digestCapture,
} from "../../src/memory/capture.js"
import { stubCueEnv } from "./cue-env.js"

describe("memory/capture recall", () => {
  it("keeps the rule forms that a person states without an imperative cue", () => {
    for (const text of [
      "The demo stack shouldn't use the shared queue.",
      "The release job should not require a manual approval.",
      "The style check runs in CI, and it should be part of the build.",
      "They should have the same margin as the cards.",
      "We want to keep the old folder names for the archive.",
      "I don't want to ship a hybrid parser.",
      "We have already deleted the nightly mirror.",
      "The legacy cache has been removed from the stack.",
      "The old config is no longer used.",
      "I allow edits to the pull request text.",
      "Make sure all panels have even padding.",
    ]) {
      expect(classifyText(text)?.kind, text).toBe("lesson")
    }
  })

  it("does not keep a form that has no rule verb or a status subject", () => {
    for (const text of [
      "We want to know why the build is slow.",
      "It should work after the restart.",
      "That should be fine.",
      "It should be fine after the restart.",
      "This should be fixed by the patch.",
      "The build doesn't work anymore.",
      "The page no longer loads.",
      "Make sure of the numbers before you send them.",
    ]) {
      expect(classifyText(text), text).toBeUndefined()
    }
  })

  it("keeps a decision as a decision when it also holds a new rule cue", () => {
    for (const text of [
      "We decided to no longer ship the bundle; it should live in the archive.",
      "We decided the build should not require a container.",
      "We chose the queue, and the jobs shouldn't use the cache.",
      "We decided to make sure all jobs have a timeout.",
    ]) {
      expect(classifyText(text)?.kind, text).toBe("decision")
    }
  })

  it("keeps each cued sentence of the kind, also when the cues are in two groups", () => {
    expect(
      classifyText(
        "Never use the shared queue. The old config is no longer used.",
      )?.excerpt,
    ).toBe("Never use the shared queue. The old config is no longer used.")
    expect(
      classifyText("Don't push yet. The old config is no longer used.")
        ?.excerpt,
    ).toBe("The old config is no longer used.")
  })

  it("keeps how the agent works for the person as a personal rule", () => {
    for (const text of [
      "Don't ask me before you post the status.",
      "Ask me before you delete a branch.",
      "This should not be escalated to me.",
      "Only escalate to me when the build is red.",
      "Don't bother me with lint warnings.",
      "Tell me when a deploy fails.",
      "Report the results back to me after each release.",
      "You don't need to ask for permission to post the status.",
      "Those risks are not things you need from me.",
    ]) {
      expect(classifyText(text)?.kind, text).toBe("personal")
    }
    for (const text of [
      "Can you ask me again tomorrow?",
      "Tell me what the build does.",
      "The bot asks the reviewer for approval.",
      "The deployment bot should never ask for approval.",
    ]) {
      expect(classifyText(text)?.kind, text).not.toBe("personal")
    }
  })

  it("keeps a rule of a later kind when each sentence of the first kind is not a rule", () => {
    expect(
      classifyText(
        "Can you ask me again tomorrow? Never use the shared queue.",
      ),
    ).toEqual(
      expect.objectContaining({
        kind: "lesson",
        excerpt: "Never use the shared queue.",
      }),
    )
  })
})

describe("memory/capture personal destination", () => {
  beforeEach(stubCueEnv)
  afterEach(() => vi.unstubAllEnvs())

  const capture = (host: "claude" | "codex" | "cursor") => {
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-capture-personal-"))
    observeCapture({
      host,
      eventType: "UserPromptSubmit",
      cwd,
      payload: { prompt: "Don't ask me before you post the status." },
    })
    return digestCapture({ cwd })
  }

  it("names the user instructions file of the capturing host, never .ai/memory", () => {
    vi.stubEnv("CLAUDE_CONFIG_DIR", "")
    vi.stubEnv("CODEX_HOME", "")
    expect(capture("claude").lines[0]?.destination).toBe(
      "~/.claude/CLAUDE.md, as one short line",
    )
    expect(capture("codex").lines[0]?.destination).toBe(
      "~/.codex/AGENTS.md, as one short line",
    )
    expect(capture("cursor").lines[0]?.destination).toBe(
      "the user instructions of your agent host, as one short line",
    )
    vi.stubEnv("CLAUDE_CONFIG_DIR", "/home/dev/.claude-work")
    expect(capture("claude").lines[0]?.destination).toBe(
      "/home/dev/.claude-work/CLAUDE.md, as one short line",
    )
  })

  it("tells the agent to add one line to that file, or to dismiss a line that is there", () => {
    const { message } = capture("claude")
    expect(message).toContain("class: personal")
    expect(message).not.toContain("capture-lesson skill")
    expect(message).toContain(
      "A personal line goes as one short line to the file that it names, never to .ai/memory.",
    )
    expect(message).toContain("If the file already has that line, dismiss it.")
    expect(message).toContain(
      "In your report, list each line that you added to that file.",
    )
    const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-capture-lesson-"))
    observeCapture({
      host: "claude",
      eventType: "UserPromptSubmit",
      cwd,
      payload: { prompt: "Never use the shared queue." },
    })
    const lesson = digestCapture({ cwd }).message
    expect(lesson).not.toContain("class: personal")
    expect(lesson).toContain("to: .ai/memory with the capture-lesson skill")
  })
})
