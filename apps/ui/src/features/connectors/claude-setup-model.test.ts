import { describe, expect, it } from "vitest"

import { getClaudeSetupStep } from "./claude-setup-model"

const connected = { connected: true, workspacesDone: false, reconnect: false }

describe("getClaudeSetupStep", () => {
  it("starts at connect without a working key, and to replace the key", () => {
    expect(getClaudeSetupStep({ ...connected, connected: false })).toBe(
      "connect",
    )
    expect(getClaudeSetupStep({ ...connected, reconnect: true })).toBe(
      "connect",
    )
  })

  it("goes to the Workspaces step, and is done after it", () => {
    expect(getClaudeSetupStep(connected)).toBe("workspaces")
    expect(getClaudeSetupStep({ ...connected, workspacesDone: true })).toBe(
      "done",
    )
  })
})
