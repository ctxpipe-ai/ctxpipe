import { describe, expect, it } from "vitest"

import { classifyText } from "../../src/memory/capture.js"

describe("memory/capture recall", () => {
  it("keeps the rule forms that a person states without an imperative cue", () => {
    for (const text of [
      "The demo stack shouldn't use the shared queue, it should use its own queue.",
      "The release job should not require a manual approval.",
      "The style check runs in CI, and it should be part of the build.",
      "They should have the same margin as the cards.",
      "We want to keep the old folder names for the archive.",
      "I don't want to ship a hybrid parser.",
      "We don't use the old mail service anymore.",
      "The legacy cache is no longer part of the stack.",
      "We have already deleted the nightly mirror.",
      "I allow edits to the pull request text.",
      "Make sure all panels have even padding.",
    ]) {
      expect(classifyText(text)?.kind, text).toBe("lesson")
    }
  })

  it("does not keep a form that has no rule verb", () => {
    for (const text of [
      "We want to know why the build is slow.",
      "It should work after the restart.",
      "Make sure of the numbers before you send them.",
    ]) {
      expect(classifyText(text), text).toBeUndefined()
    }
  })
})
