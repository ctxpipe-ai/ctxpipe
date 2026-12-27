import { describe, expect, it } from "vitest"

import { parseEnv } from "./env.js"

const required = {
  AUTH_SECRET: "x".repeat(32),
  DATABASE_URL: "postgresql://localhost/test",
}

describe("parseEnv JIRA_FORGE_INSTALL_URL", () => {
  it("treats an empty value as not set, because Compose always passes the variable", () => {
    expect(
      parseEnv({ ...required, JIRA_FORGE_INSTALL_URL: "" })
        .JIRA_FORGE_INSTALL_URL,
    ).toBeUndefined()
  })

  it("refuses a value that is not a URL", () => {
    expect(() =>
      parseEnv({ ...required, JIRA_FORGE_INSTALL_URL: "my-app" }),
    ).toThrow(/JIRA_FORGE_INSTALL_URL/)
  })
})
