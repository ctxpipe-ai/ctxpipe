import { describe, expect, it } from "vitest"

import { getSnykSetupStep } from "./snyk-setup-model"

const installed = { status: "installed" as const }
const noProgress = { workspacesDone: false, reconnect: false }

describe("getSnykSetupStep", () => {
  it("starts at connect without a connection, after a revoke, and to replace the token", () => {
    expect(getSnykSetupStep(undefined, noProgress)).toBe("connect")
    expect(getSnykSetupStep({ status: "revoked" }, noProgress)).toBe("connect")
    expect(
      getSnykSetupStep(installed, { ...noProgress, reconnect: true }),
    ).toBe("connect")
  })

  it("goes to the Workspaces step, and is done after it", () => {
    expect(getSnykSetupStep(installed, noProgress)).toBe("workspaces")
    expect(
      getSnykSetupStep(installed, { ...noProgress, workspacesDone: true }),
    ).toBe("done")
  })
})
