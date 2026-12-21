import { mkdtempSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, relative } from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  classifyText,
  observeCapture,
  digestCapture,
  openCandidates,
} from "../../src/memory/capture.js"
import { personalFile } from "../../src/memory/judge.js"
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
    return cwd
  }
  const destination = (cwd: string) =>
    openCandidates(cwd).candidates[0]?.destination

  it("names the user instructions file of the capturing host, never .ai/memory", () => {
    vi.stubEnv("CLAUDE_CONFIG_DIR", "")
    vi.stubEnv("CODEX_HOME", "")
    expect(destination(capture("claude"))).toBe("~/.claude/CLAUDE.md")
    expect(destination(capture("codex"))).toBe("~/.codex/AGENTS.md")
    expect(destination(capture("cursor"))).toBe(
      "the user instructions of your agent host",
    )
    vi.stubEnv("CLAUDE_CONFIG_DIR", "/home/dev/.claude-work")
    expect(destination(capture("claude"))).toBe(
      "/home/dev/.claude-work/CLAUDE.md",
    )
  })

  it("gives the digest only the count of the personal lines and their file, never a quote", () => {
    const cwd = capture("claude")
    const { message, lines } = digestCapture({ cwd })
    expect(lines).toEqual([])
    expect(message).not.toContain("post the status")
    expect(message).not.toContain("CLAUDE.md")
    // The path is under `~`: the home folder can name the person's account.
    expect(message).toContain(
      `1 personal line(s) wait for the person in ${join("~", relative(homedir(), personalFile(cwd)))}. Only the person opens that file and closes these lines. Do not open it, do not write a personal line to any file, and do not promote or dismiss a personal line.`,
    )
    expect(message).not.toContain(homedir())
    expect(message).not.toContain(
      String(openCandidates(cwd).candidates[0]?.candidateId),
    )
    // A home folder with a double slash still gives the path under `~`.
    vi.stubEnv("HOME", `${homedir().replace(/\/([^/]*)$/, "//$1")}`)
    const twice = digestCapture({ cwd }).message
    expect(twice).toContain("wait for the person in ~/.cache/ctxpipe/capture/")
    const lessonCwd = mkdtempSync(join(tmpdir(), "ctxpipe-capture-lesson-"))
    observeCapture({
      host: "claude",
      eventType: "UserPromptSubmit",
      cwd: lessonCwd,
      payload: { prompt: "Never use the shared queue." },
    })
    const lesson = digestCapture({ cwd: lessonCwd }).message
    expect(lesson).not.toContain("personal line")
    expect(lesson).toContain("to: the capture-lesson skill |")
    // The digest routes a rule of one component as the capture-lesson skill
    // and the README of init do (CTX-2224).
    expect(lesson).toContain(
      "a rule for one component goes to a doc of that component. Update an index.md when the skill says so.",
    )
  })
})
