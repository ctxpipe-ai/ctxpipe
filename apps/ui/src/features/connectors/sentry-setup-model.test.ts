import { describe, expect, it } from "vitest"

import { getSentrySetupStep } from "./sentry-setup-model"

describe("getSentrySetupStep", () => {
  it("is at connect without a connection, and after a revoke", () => {
    const progress = { wanted: "workspaces" as const, workspacesDone: false }
    expect(getSentrySetupStep(undefined, progress)).toBe("connect")
    expect(getSentrySetupStep("revoked", progress)).toBe("connect")
  })

  it.each(["connect", "webhook", "workspaces"] as const)(
    "opens a working connection at the step that the user wants: %s",
    (wanted) => {
      expect(
        getSentrySetupStep("installed", { wanted, workspacesDone: false }),
      ).toBe(wanted)
    },
  )

  it("is done after the Workspaces step", () => {
    expect(
      getSentrySetupStep("installed", {
        wanted: "workspaces",
        workspacesDone: true,
      }),
    ).toBe("done")
  })
})
