import { describe, expect, it } from "vitest"

import { getClaudeSetupStep } from "./claude-setup-model"

const installed = { status: "installed" as const }
const noProgress = { workspacesDone: false, reconnect: false }

describe("getClaudeSetupStep", () => {
  it("starts at connect without a connection, after a revoke, and to replace the key", () => {
    expect(getClaudeSetupStep(undefined, noProgress)).toBe("connect")
    expect(getClaudeSetupStep({ status: "revoked" }, noProgress)).toBe(
      "connect",
    )
    expect(
      getClaudeSetupStep(installed, { ...noProgress, reconnect: true }),
    ).toBe("connect")
  })

  it("goes to the Workspaces step, and is done after it", () => {
    expect(getClaudeSetupStep(installed, noProgress)).toBe("workspaces")
    expect(
      getClaudeSetupStep(installed, { ...noProgress, workspacesDone: true }),
    ).toBe("done")
  })
})
