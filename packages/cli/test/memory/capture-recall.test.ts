import { describe, expect, it } from "vitest"

import { classifyText } from "../../src/memory/capture.js"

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
})
