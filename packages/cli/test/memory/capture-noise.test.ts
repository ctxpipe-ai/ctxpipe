import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { classifyText, observeCapture } from "../../src/memory/capture.js"

function keeps(prompt: string): boolean {
  return observeCapture({
    host: "claude",
    eventType: "UserPromptSubmit",
    cwd: mkdtempSync(join(tmpdir(), "ctxpipe-capture-noise-")),
    payload: { prompt },
  }).wrote
}

describe("memory/capture noise", () => {
  it("does not match a cue in a code fence, a quote line, or a quoted string", () => {
    expect(
      classifyText(
        "Here is the log:\n```\nnever use the old mirror again\n```\nplease look at it",
      ),
    ).toBeUndefined()
    expect(
      classifyText(
        "> From now on always use the blue theme.\nwhat is this from",
      ),
    ).toBeUndefined()
    expect(
      classifyText('the button text says "never use the default palette"'),
    ).toBeUndefined()
  })

  it("keeps a quoted string in the excerpt of a rule", () => {
    expect(
      classifyText('From now on always use "pnpm" for installs.')?.excerpt,
    ).toBe('From now on always use "pnpm" for installs.')
  })

  it("rejects a cued question and a cued sentence that is limited in time", () => {
    for (const text of [
      "should we never use the cache here?",
      "why don't we add that? it looks useful",
      "don't run that now",
      "don't deploy the docs yet",
      "don't merge anything today",
      "for now don't use the second region",
      "don't push ABC-123 before the review",
      "don't merge #45, it waits on a fix",
      "don't merge PR 45 before the release",
    ]) {
      expect(classifyText(text), text).toBeUndefined()
    }
    expect(classifyText("From now on always use pnpm.")?.kind).toBe("lesson")
  })

  it("keeps a correction in a question or with a time word", () => {
    expect(
      classifyText("I told you to use pnpm, why is it npm now?")?.kind,
    ).toBe("lesson")
    expect(classifyText("as I said, don't add the tests today")?.kind).toBe(
      "lesson",
    )
  })

  it("does not record machine text: a JSON object, a relayed tracker comment, or a scheduler brief", () => {
    expect(keeps('{"event":"comment","body":"never use the old mirror"}')).toBe(
      false,
    )
    expect(
      keeps(
        "New comment on ABC-12 from someone@example.com:\n\nFrom now on always use pnpm.",
      ),
    ).toBe(false)
    expect(
      keeps(
        "Run the weekly cleanup. You run unattended: never ask a question, because nobody reads it.",
      ),
    ).toBe(false)
    expect(keeps("From now on always use pnpm.")).toBe(true)
  })
})
