import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  destroyDetachedProviderSandbox,
  discoverSandboxProvider,
  lockedSandboxProvider,
  remoteDockerHost,
} from "./sandbox-provider.js"

const dockerSandbox = vi.hoisted(() => vi.fn())
const dockerPing = vi.hoisted(() => vi.fn(async () => undefined))

vi.mock("@tanstack/ai-sandbox-docker", () => ({
  dockerSandbox,
}))

vi.mock("dockerode", () => ({
  default: class Docker {
    ping = dockerPing
  },
}))

describe("lockedSandboxProvider", () => {
  it("locks a known provider and fail-closes on an unknown lock", () => {
    expect(lockedSandboxProvider({ SANDBOX_PROVIDER: "agentcore" })).toBe(
      "agentcore",
    )
    expect(lockedSandboxProvider({ SANDBOX_PROVIDER: " docker " })).toBe(
      "docker",
    )
    expect(lockedSandboxProvider({ SANDBOX_PROVIDER: "nitro" })).toBe("nitro")
    expect(lockedSandboxProvider({})).toBeUndefined()
    for (const retired of ["sbx", "railway", "heroku", "vercel"])
      expect(() =>
        lockedSandboxProvider({ SANDBOX_PROVIDER: retired }),
      ).toThrow(/Unknown SANDBOX_PROVIDER/)
  })
})

describe("discoverSandboxProvider", () => {
  it("fails a nitro turn that misses a nitro setting, and names it", async () => {
    vi.stubEnv("SANDBOX_PROVIDER", "nitro")
    vi.stubEnv("AGENT_SANDBOX_CLUSTER", "")
    try {
      await expect(discoverSandboxProvider(process.env)).rejects.toThrow(
        "AGENT_SANDBOX_CLUSTER is not set",
      )
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe("destroyDetachedProviderSandbox", () => {
  beforeEach(() => {
    dockerSandbox.mockReset()
    dockerPing.mockReset()
    dockerPing.mockResolvedValue(undefined)
  })

  it("refuses unknown, unsandboxed, and missing providers instead of routing to local-process", async () => {
    await expect(
      destroyDetachedProviderSandbox({
        provider: "railway",
        providerSandboxId: "sbx_1",
      }),
    ).rejects.toThrow(/provider railway/)
    await expect(
      destroyDetachedProviderSandbox({
        provider: "unsandboxed",
        providerSandboxId: "sbx_1",
      }),
    ).rejects.toThrow(/provider unsandboxed/)
    await expect(
      destroyDetachedProviderSandbox({
        provider: null,
        providerSandboxId: "sbx_1",
      }),
    ).rejects.toThrow(/provider unknown/)
  })

  it("destroys a detached Docker sandbox by id without naming an image to pull", async () => {
    const destroy = vi.fn(async () => undefined)
    dockerSandbox.mockReturnValue({ destroy, resume: async () => null })
    await destroyDetachedProviderSandbox({
      provider: "docker",
      providerSandboxId: "ctr_1",
    })
    expect(dockerSandbox).toHaveBeenCalledWith({ image: "" })
    expect(destroy).toHaveBeenCalledWith({ id: "ctr_1" })
  })

  it("does not treat a Docker outage as a successful destroy", async () => {
    dockerPing.mockRejectedValueOnce(new Error("ECONNREFUSED"))
    const destroy = vi.fn(async () => undefined)
    dockerSandbox.mockReturnValue({ destroy, resume: async () => null })
    await expect(
      destroyDetachedProviderSandbox({
        provider: "docker",
        providerSandboxId: "ctr_1",
      }),
    ).rejects.toThrow("ECONNREFUSED")
    expect(destroy).not.toHaveBeenCalled()
  })
})

describe("remoteDockerHost", () => {
  it("names a TCP daemon's host and nothing for the local socket", () => {
    expect(
      remoteDockerHost({
        DOCKER_HOST: "tcp://sandbox-host.ctxpipe.local:2376",
      }),
    ).toBe("sandbox-host.ctxpipe.local")
    expect(remoteDockerHost({ DOCKER_HOST: "dind:2376" })).toBe("dind")
    expect(remoteDockerHost({ DOCKER_HOST: "tcp://[fd00::5]:2376" })).toBe(
      "[fd00::5]",
    )
    expect(
      remoteDockerHost({ DOCKER_HOST: "unix:///var/run/docker.sock" }),
    ).toBeUndefined()
    expect(remoteDockerHost({})).toBeUndefined()
  })
})
