import { execFileSync } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { defineSandbox, type SandboxProvider } from "@tanstack/ai-sandbox"
import { DockerHandle, dockerSandbox } from "@tanstack/ai-sandbox-docker"
import Docker from "dockerode"
import { describe, expect, it } from "vitest"

import { testLabels } from "../../../../../scripts/ci/test-containers.mjs"
import { workspaceChatDockerImage } from "./chat-runtime.js"
import { withSessionOnlyEnv } from "./sandbox-provider.js"
import { conversationSandboxWorkspace } from "./tanstack-workspace-chat.js"

/*
 * The chat setup of a nitro session in the chat sandbox image, on a
 * /workspace disk of a set size. The cap of the hosted sandboxes (6 GB, and
 * 512 MB free) runs as the last setup step, so a disk with less than 512 MB
 * free after the checkout fails the setup with the message of the cap.
 */
const docker = new Docker({ timeout: 120_000 })
const image = workspaceChatDockerImage()

/**
 * The source repository: one commit with a fixed author, fixed dates and no
 * user git config, so its id is the same on the host and in each sandbox.
 */
const MAKE_SOURCE = `export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t && git init -q -b main "$1" && cd "$1" && echo hi > README.md && git add . && GIT_AUTHOR_DATE=2026-01-01T00:00:00Z GIT_COMMITTER_DATE=2026-01-01T00:00:00Z git commit -qm init && git rev-parse HEAD`
const sha = execFileSync(
  "sh",
  [
    "-c",
    MAKE_SOURCE,
    "sh",
    join(mkdtempSync(join(tmpdir(), "cap-src-")), "src"),
  ],
  { encoding: "utf8" },
).trim()

/** Docker sandboxes whose /workspace is a tmpfs of `size`, with the source repository at /tmp/src. */
function sizedDisk(size: string): SandboxProvider {
  const stock = dockerSandbox({ image })
  return {
    name: stock.name,
    capabilities: () => stock.capabilities(),
    resume: (options) => stock.resume(options),
    destroy: (options) => stock.destroy(options),
    create: async () => {
      const container = await docker.createContainer({
        Image: image,
        Cmd: ["sh", "-c", "tail -f /dev/null"],
        WorkingDir: "/workspace",
        // As a nitro session: commands run as node with its home.
        Env: ["HOME=/home/node"],
        Labels: testLabels(),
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
        `sh -c '${MAKE_SOURCE}' sh /tmp/src`,
      )
      if (source.stdout.trim() !== sha)
        throw new Error(
          `The source repository failed: ${source.stdout} ${source.stderr}`,
        )
      return handle
    },
  }
}

async function setUp(size: string) {
  const provider = sizedDisk(size)
  const sandbox = defineSandbox({
    id: "chat",
    provider: withSessionOnlyEnv(provider),
    workspace: conversationSandboxWorkspace({
      isolation: "nitro",
      input: {
        conversationId: "conv_cap",
        orgId: "org_cap",
        workspaceId: "ws_cap",
        prompt: "prepare",
        desiredSha: sha,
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
      /This repository is too large for a hosted sandbox: its checkout uses \d+ MB, and the limit is 6 GB\./,
    )
  }, 120_000)

  it("sets up the same repository on a disk with more than 512 MB free", async () => {
    const handle = await setUp("1g")
    const head = await handle.process.exec("git branch --show-current")
    expect(head.stdout.trim()).toBe("main")
    await handle.destroy?.()
  }, 120_000)
})
