import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { classifyText, observeCapture } from "../../src/memory/capture.js"
import { stubCueEnv } from "./cue-env.js"

describe("memory/capture noise", () => {
  beforeEach(stubCueEnv)
  afterEach(() => {
    vi.unstubAllEnvs()
  })
  const cwd = mkdtempSync(join(tmpdir(), "ctxpipe-capture-noise-"))
  afterAll(() => rmSync(cwd, { recursive: true, force: true }))
  const keeps = (prompt: string) =>
    observeCapture({
      host: "claude",
      eventType: "UserPromptSubmit",
      cwd,
      payload: { prompt },
    }).wrote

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
    // A quoted string with a sentence end or a line break in it stays one quote.
    expect(
      classifyText(
        'Do not run that today. The log says "Hello. Always use red".',
      ),
    ).toBeUndefined()
    expect(
      classifyText('The log says "Hello.\nAlways use red".'),
    ).toBeUndefined()
  })

  it("keeps a quoted string in the excerpt of a rule, and its words do not reject the rule", () => {
    expect(
      classifyText('From now on always use "pnpm" for installs.')?.excerpt,
    ).toBe('From now on always use "pnpm" for installs.')
    expect(
      classifyText('Never use "today" or "#12" in a changelog title.')?.excerpt,
    ).toBe('Never use "today" or "#12" in a changelog title.')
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
      "Never use this option now on this task.",
      "Never use production today:\n- use staging\n- use the test keys",
    ]) {
      expect(classifyText(text), text).toBeUndefined()
    }
    // A list item that a time word or a pull request limits drops out.
    expect(
      classifyText(
        "Always use these:\n- the staging keys today\n- the fix of PR 45",
      )?.excerpt,
    ).toBe("Always use these:")
    expect(classifyText("From now on always use pnpm.")?.kind).toBe("lesson")
  })

  it("keeps a correction in a question or with a time word, but not a quoted one", () => {
    expect(
      classifyText('Never use the command "as I said" today.'),
    ).toBeUndefined()
    expect(
      classifyText("I told you to use pnpm, why is it npm now?")?.kind,
    ).toBe("lesson")
    expect(classifyText("as I said, don't add the tests today")?.kind).toBe(
      "lesson",
    )
  })

  it("does not record machine text: a JSON object or a relayed tracker comment", () => {
    expect(keeps('{"event":"comment","body":"never use the old mirror"}')).toBe(
      false,
    )
    expect(
      keeps(
        "New comment on ABC-12 from someone@example.com:\n\nFrom now on always use pnpm.",
      ),
    ).toBe(false)
    expect(keeps("From now on always use pnpm.")).toBe(true)
  })
})
