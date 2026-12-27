import { createServer } from "node:net"

import { type AnyTool, chat, type TextOptions } from "@tanstack/ai"
import {
  getToolBridgeProvisioner,
  type ProvisionedBridge,
} from "@tanstack/ai-sandbox"
import { BaseTextAdapter } from "@tanstack/ai/adapters"
import { describe, expect, it } from "vitest"

import {
  sandboxCallbackHost,
  workspaceChatCallbackMiddleware,
  workspaceChatToolBridgeProvisioner,
} from "./workspace-chat-callback.js"

/** Calls a tool of a bridge over HTTP, as OpenCode does in the sandbox. */
async function callBridgeTool(
  bridge: { url: string; token: string },
  name: string,
  args: Record<string, unknown>,
) {
  const response = await fetch(bridge.url, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${bridge.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  })
  expect(response.status).toBe(200)
  const event = (await response.text())
    .split("\n")
    .find((line) => line.startsWith("data: "))
  return JSON.parse(event?.slice(6) ?? "null") as {
    result: { isError?: boolean; content: { type: string; text: string }[] }
  }
}

/**
 * As the OpenCode adapter: it opens the bridge with the context of its
 * options, and the harness (`callTool`) calls the tool over HTTP.
 */
class BridgeModel extends BaseTextAdapter<string, never, [], never> {
  readonly name = "bridge"
  result: unknown
  constructor(
    private readonly callTool: (bridge: ProvisionedBridge) => Promise<unknown>,
  ) {
    super({}, "bridge/model")
  }
  async *chatStream(options: TextOptions) {
    const run = { threadId: options.threadId ?? "", runId: "run" }
    if (!options.capabilities) throw new Error("no capabilities")
    const bridge = await getToolBridgeProvisioner(
      options.capabilities,
    ).provision([...(options.tools ?? [])], {
      provider: "docker",
      threadId: run.threadId,
      context: options.context,
    })
    try {
      this.result = await this.callTool(bridge)
    } finally {
      await bridge.close()
    }
    yield {
      type: "RUN_FINISHED",
      ...run,
      finishReason: "stop",
      timestamp: Date.now(),
    } as never
  }
  async structuredOutput(): Promise<never> {
    throw new Error("not used")
  }
}

describe("workspace chat callback routing", () => {
  it("accepts bare hosts and rejects URLs or ports", async () => {
    await expect(
      sandboxCallbackHost({ SANDBOX_CALLBACK_HOST: "10.0.0.8" }),
    ).resolves.toBe("10.0.0.8")
    await expect(
      sandboxCallbackHost({ SANDBOX_CALLBACK_HOST: "backend.internal" }),
    ).resolves.toBe("backend.internal")
    await expect(
      sandboxCallbackHost({ SANDBOX_CALLBACK_HOST: "::1" }),
    ).resolves.toBe("[::1]")
    await expect(
      sandboxCallbackHost({ SANDBOX_CALLBACK_HOST: "backend.internal:80" }),
    ).rejects.toThrow("hostname or IP address")
    await expect(
      sandboxCallbackHost({
        SANDBOX_CALLBACK_HOST: "https://backend.internal",
      }),
    ).rejects.toThrow("hostname or IP address")
  })

  it("serves a bearer-authenticated native bridge and releases its listener", async () => {
    const tool: AnyTool = {
      name: "echo_callback",
      description: "Return the supplied callback value",
      inputSchema: {
        type: "object",
        properties: { value: { type: "string" } },
        required: ["value"],
      },
      execute(args) {
        return { echoed: args.value }
      },
    }
    const bridge = await workspaceChatToolBridgeProvisioner(
      "127.0.0.1",
    ).provision([tool], { provider: "docker", threadId: "callback-contract" })
    let bridgeClosed = false

    try {
      const unauthorized = await fetch(bridge.url, { method: "POST" })
      expect(unauthorized.status).toBe(401)
      await unauthorized.text()

      expect(
        await callBridgeTool(bridge, "echo_callback", { value: "reachable" }),
      ).toMatchObject({
        result: {
          content: [{ type: "text", text: '{"echoed":"reachable"}' }],
        },
      })

      const endpoint = new URL(bridge.url)
      await bridge.close()
      bridgeClosed = true

      const replacement = createServer()
      await new Promise<void>((resolve, reject) => {
        replacement.once("error", reject)
        replacement.listen(Number(endpoint.port), endpoint.hostname, resolve)
      })
      await new Promise<void>((resolve) => replacement.close(() => resolve()))
    } finally {
      if (!bridgeClosed) await bridge.close()
    }
  })

  it("gives each tool call the context of its own run, also with two runs at the same time, and none to a run without a context", async () => {
    const tool: AnyTool = {
      name: "read_scope",
      description: "Return the scope of the run",
      inputSchema: { type: "object", properties: {} },
      execute: (_args, execution) => {
        const scope = execution?.context as { orgId: string } | undefined
        if (!scope) throw new Error("no scope")
        return scope.orgId
      },
    }
    // Each run has its bridge open before the first tool call.
    let open = 0
    let allOpen: () => void = () => undefined
    const bridgesOpen = new Promise<void>((resolve) => (allOpen = resolve))
    // One middleware for all the runs: it must keep nothing of a run.
    const middleware = workspaceChatCallbackMiddleware("127.0.0.1")
    const run = async (threadId: string, context?: { orgId: string }) => {
      const adapter = new BridgeModel(async (bridge) => {
        open += 1
        if (open === 3) allOpen()
        await bridgesOpen
        return (await callBridgeTool(bridge, "read_scope", {})).result
      })
      for await (const _chunk of chat({
        adapter,
        threadId,
        messages: [{ role: "user", content: "scope" }],
        tools: [tool],
        middleware: [middleware],
        context: context as { orgId: string },
      })) {
        /* drain */
      }
      return adapter.result
    }

    const [one, two, none] = await Promise.all([
      run("thread-one", { orgId: "org_one" }),
      run("thread-two", { orgId: "org_two" }),
      run("thread-none"),
    ])
    expect(one).toEqual({ content: [{ type: "text", text: "org_one" }] })
    expect(two).toEqual({ content: [{ type: "text", text: "org_two" }] })
    expect(none).toEqual({
      isError: true,
      content: [{ type: "text", text: "Tool execution failed: no scope" }],
    })
  })
})
