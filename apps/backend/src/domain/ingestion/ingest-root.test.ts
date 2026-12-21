import { describe, expect, it, vi } from "vitest"

import { ingestAgentCommand } from "./ingest-opencode.js"
import { assertIngestProvider } from "./ingest-prepare.js"
import { ingestIsolation } from "./ingest-shard-sandbox.js"

/*
 * The Docker contract test runs the root scripts for real
 * (`ingest-shard-ops.contract.test.ts`), with the bounded output of a root
 * command. The abort of a signalled script runs on real processes in the
 * Docker contract (`ingest-root.contract.test.ts`).
 */

describe("assertIngestProvider", () => {
  it("accepts Docker, AgentCore and nitro", () => {
    expect(() => assertIngestProvider("docker")).not.toThrow()
    expect(() => assertIngestProvider("agentcore")).not.toThrow()
    expect(() => assertIngestProvider("nitro")).not.toThrow()
  })

  it("refuses ingest in unsandboxed mode", () => {
    expect(() => assertIngestProvider("local-process")).toThrow(
      /needs a Docker, AgentCore or nitro sandbox/,
    )
  })
})

describe("ingestIsolation", () => {
  it("runs ingest in a nitro sandbox when SANDBOX_PROVIDER is nitro", () => {
    vi.stubEnv("SANDBOX_PROVIDER", "nitro")
    try {
      expect(ingestIsolation()).toBe("nitro")
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe("ingestAgentCommand", () => {
  it("runs the command as the agent user with only the given env", () => {
    expect(
      ingestAgentCommand({
        env: { HOME: "/ctxpipe/home" },
        command: "opencode --version",
      }),
    ).toBe(
      "runuser -u ctxpipe-agent -- env -i 'HOME=/ctxpipe/home' sh -c 'cd /ctxpipe/out && opencode --version'",
    )
  })
})
