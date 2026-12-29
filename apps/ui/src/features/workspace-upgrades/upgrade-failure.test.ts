import { describe, expect, it } from "vitest"

import type { UpgradeFailure } from "./upgrade-failure"
import { upgradeFailedItemPrompt, upgradeFailureCopy } from "./upgrade-failure"

const failure = (code: UpgradeFailure["code"]): UpgradeFailure => ({
  code,
  step: null,
  repository: null,
  summary: "A summary.",
})

describe("upgradeFailureCopy", () => {
  it("asks for the access only while it is lost", () => {
    const lost = upgradeFailureCopy(failure("source_access"))
    expect(lost.link).toBe("connectors")
    expect(lost.action).toContain("give the App access")
    const back = upgradeFailureCopy(failure("source_access"), true)
    expect(back.reason).toBe(lost.reason)
    expect(back.link).toBeUndefined()
    expect(back.action).toBe(
      "ctxpipe finds no access problem now, so start it again.",
    )
  })
})

describe("upgradeFailedItemPrompt", () => {
  it("ends the recorded cause with a period before the request", () => {
    const item = { title: "Upgrade to format 3", failureReason: null }
    expect(
      upgradeFailedItemPrompt({
        ...item,
        failure: {
          ...failure("repository_too_large"),
          summary: "stdout maxBuffer length exceeded",
        },
      }),
    ).toBe(
      'The upgrade "Upgrade to format 3" of this Workspace failed. ctxpipe recorded: stdout maxBuffer length exceeded. Find the cause, and tell me how to fix it.',
    )
    expect(
      upgradeFailedItemPrompt({
        ...item,
        failure: null,
        failureReason: "spawn git EAGAIN",
      }),
    ).toBe(
      'The upgrade "Upgrade to format 3" of this Workspace failed. ctxpipe recorded: spawn git EAGAIN. Find the cause, and tell me how to fix it.',
    )
  })

  it("keeps the period of a cause that has one", () => {
    expect(
      upgradeFailedItemPrompt({
        title: "Upgrade to format 3",
        failure: { ...failure("unknown"), summary: "The run stopped." },
        failureReason: null,
      }),
    ).toContain("ctxpipe recorded: The run stopped. Find the cause")
  })
})
