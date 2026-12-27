import { describe, expect, it } from "vitest"

import { getDatadogSetupStep } from "./datadog-setup-model"

const installed = { status: "installed" as const }
const noProgress = { workspacesDone: false, replaceToken: false }

describe("getDatadogSetupStep", () => {
  it("starts at connect without a connection, after a revoke, and to replace the token", () => {
    expect(getDatadogSetupStep(undefined, noProgress)).toBe("connect")
    expect(getDatadogSetupStep({ status: "revoked" }, noProgress)).toBe(
      "connect",
    )
    expect(
      getDatadogSetupStep(installed, { ...noProgress, replaceToken: true }),
    ).toBe("connect")
  })

  it("goes to the Workspaces step, and is done after it", () => {
    expect(getDatadogSetupStep(installed, noProgress)).toBe("workspaces")
    expect(
      getDatadogSetupStep(installed, { ...noProgress, workspacesDone: true }),
    ).toBe("done")
  })
})
