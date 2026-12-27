import { defineSandbox } from "@tanstack/ai-sandbox"
import { DockerHandle, dockerSandbox } from "@tanstack/ai-sandbox-docker"
import Docker from "dockerode"
import { describe, expect, it } from "vitest"

import { workspaceChatDockerImage } from "./chat-runtime.js"
import { conversationSandboxWorkspace } from "./tanstack-workspace-chat.js"

/*
 * The chat setup of a nitro session in the chat sandbox image, on a
 * /workspace disk of a set size. The cap of the hosted sandboxes (6 GB, and
 * 512 MB free) runs as the last setup step, so a disk with less than 512 MB
 * free after the checkout fails the setup with the message of the cap.
 */
const docker = new Docker({ timeout: 120_000 })
const image = workspaceChatDockerImage()

/** Set up a nitro chat sandbox whose /workspace is a tmpfs of `size`. */
async function setUp(size: string) {
  const stock = dockerSandbox({ image })
  const sandbox = defineSandbox({
    id: "chat",
    provider: {
      name: stock.name,
      capabilities: () => stock.capabilities(),
      resume: (input) => stock.resume(input),
      destroy: (input) => stock.destroy(input),
      // The stock provider has no option for the size of the disk.
      create: async () => {
        const container = await docker.createContainer({
          Image: image,
          Cmd: ["sh", "-c", "tail -f /dev/null"],
          WorkingDir: "/workspace",
          HostConfig: {
            Tmpfs: { "/workspace": `size=${size},uid=1000,gid=1000` },
          },
        })
        await container.start()
        const handle = new DockerHandle({
          docker,
          container,
          workdir: "/workspace",
          forkFactory: () => Promise.reject(new Error("Not forkable")),
          removeOnDestroy: true,
        })
        const source = await handle.process.exec(
          "git init -q -b main /tmp/src && cd /tmp/src && echo hi > README.md && git add . && git -c user.name=t -c user.email=t@t commit -qm init",
        )
        expect(source.exitCode).toBe(0)
        return handle
      },
    },
    workspace: conversationSandboxWorkspace({
      isolation: "nitro",
      input: {
        conversationId: "conv_cap",
        orgId: "org_cap",
        workspaceId: "ws_cap",
        prompt: "prepare",
        desiredSha: "HEAD",
        defaultBranch: "main",
        writeStatus: "read_only",
      },
      cloneToken: "",
      desiredUrl: "/tmp/src",
      proxyUrl: "http://127.0.0.1:9/model",
      modelBase: "http://127.0.0.1:9/v1",
    }),
  })
  return sandbox.ensure({ threadId: "conv_cap", runId: "r1" })
}

describe("the repository-size cap of a nitro session", () => {
  it("fails the setup with the cap message when the checkout leaves less than 512 MB free", async () => {
    await expect(setUp("64m")).rejects.toThrow(
      /\nThis repository is too large for a hosted sandbox: its checkout uses \d+ MB, and the limit is 6 GB\.$/,
    )
  }, 120_000)

  it("sets up the same repository on a disk with more than 512 MB free", async () => {
    const handle = await setUp("1g")
    const head = await handle.process.exec("git branch --show-current")
    expect(head.stdout.trim()).toBe("main")
    await handle.destroy()
  }, 120_000)
})
