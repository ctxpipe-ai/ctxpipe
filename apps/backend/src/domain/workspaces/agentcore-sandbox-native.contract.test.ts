import { defineSandbox } from "@tanstack/ai-sandbox"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { startContainerAgentCore } from "../../test/agentcore-fake.js"
import { expectIngestStepReset } from "../../test/ingest-step-reset.js"
import { agentCoreRootExec } from "../ingestion/ingest-root.js"
import { agentCoreSandboxProvider } from "./agentcore-sandbox-provider.js"
import { workspaceChatDockerImage } from "./chat-runtime.js"
import { OPENCODE_WARMUP_COMMAND } from "./opencode-warmup.js"
import { parseSandboxLifecycleMarks } from "./sandbox-lifecycle-timing.js"
import { withSessionOnlyEnv } from "./sandbox-provider.js"
import { conversationSandboxWorkspace } from "./tanstack-workspace-chat.js"
import { WORKSPACE_CHAT_OPENCODE_CONFIG_FOLDER_FILES } from "./workspace-chat-opencode-contract.js"

/*
 * The AgentCore provider against the chat sandbox image in Docker, with the
 * shim as its entry point: Linux, the image user and the image's `sh` (dash),
 * as on a real AgentCore runtime. A test against a real runtime found two
 * faults that a macOS shell hides: dash's `kill` refuses `--`, and dash turns
 * job control off.
 */
let fake: Awaited<ReturnType<typeof startContainerAgentCore>>
let provider: ReturnType<typeof agentCoreSandboxProvider>

beforeAll(async () => {
  fake = await startContainerAgentCore(workspaceChatDockerImage())
  provider = agentCoreSandboxProvider({ runtime: fake.runtime, user: "node" })
}, 120_000)
afterAll(() => fake?.close())

describe("the AgentCore provider in the chat sandbox image", () => {
  it("runs commands as node in /workspace, with the create environment that only root can read", async () => {
    const handle = await provider.create({ env: { PROXY_SESSION: "it's set" } })
    const result = await handle.process.exec(
      'id -un; echo "$HOME $USER"; pwd; echo "$PROXY_SESSION"; readlink /proc/$$/exe; cat /tmp/ctxpipe/env.sh 2>/dev/null || echo unreadable',
    )
    expect(result).toEqual({
      stdout:
        "node\n/home/node node\n/workspace\nit's set\n/usr/bin/dash\nunreadable\n",
      stderr: "",
      exitCode: 0,
    })
    await provider.destroy({ id: handle.id })
  })

  it("warms OpenCode with no proxy and no password of the session, and leaves no file in /workspace and no process", async () => {
    // A proxy that answers nothing and a server password: with either, the
    // warm-up's requests would fail.
    const handle = await provider.create({
      env: {
        HTTPS_PROXY: "http://127.0.0.1:9",
        HTTP_PROXY: "http://127.0.0.1:9",
        OPENCODE_SERVER_PASSWORD: "session-password",
      },
    })
    const result = await handle.process.exec(OPENCODE_WARMUP_COMMAND)
    expect(result.exitCode).toBe(0)
    const left = await handle.process.exec(
      `ls -A /workspace; ls -d /tmp/ctxpipe-opencode-warmup* 2>/dev/null; for c in /proc/[0-9]*/cmdline; do tr '\\0' ' ' < "$c" 2>/dev/null | grep -q "^opencode" && echo running; done; echo checked`,
    )
    expect(left.stdout).toBe("checked\n")
    await provider.destroy({ id: handle.id })
  }, 90_000)

  it("kills the process group of a background process", async () => {
    const handle = await provider.create({})
    const server = await handle.process.spawn(
      "echo started; sh -c 'sleep 300' & sleep 300",
    )
    expect((await server.stdout[Symbol.asyncIterator]().next()).value).toBe(
      "started\n",
    )
    const started = Date.now()
    await server.kill("SIGKILL")
    expect(await server.wait()).toBe(137)
    expect(Date.now() - started).toBeLessThan(30_000)
    // A process of the group that is not a zombie. In /proc/<pid>/stat,
    // after the last ") ", the first field is the state and the third the
    // group id.
    const left = await handle.process.exec(
      `for s in /proc/[0-9]*/stat; do r=$(sed 's/.*) //' "$s" 2>/dev/null) || continue; set -- $r; [ "$3" = ${server.pid} ] && [ "$1" != Z ] && echo alive; done; echo checked`,
    )
    expect(left.stdout).toBe("checked\n")
    await provider.destroy({ id: handle.id })
  })

  it("reads back a large file and reaches a port in the sandbox through the shim", async () => {
    const handle = await provider.create({})
    const large = `${"x".repeat(300_000)}\n`
    await handle.fs.write("/workspace/large.txt", large)
    expect(await handle.fs.read("/workspace/large.txt")).toBe(large)
    const server = await handle.process.spawn(
      `node -e "require('http').createServer((q, s) => s.end('pong ' + q.url)).listen(4096, '127.0.0.1', () => console.log('listening'))"`,
    )
    await server.stdout[Symbol.asyncIterator]().next()
    const channel = await handle.ports.connect(4096)
    const answer = await fetch(`${channel.url}/ping?x=1`)
    expect(await answer.text()).toBe("pong /ping?x=1")
    await server.kill("SIGKILL")
    await provider.destroy({ id: handle.id })
  })

  it("runs an ingest root command as root with the session env, and an abort ends its process group", async () => {
    const handle = await provider.create({
      env: { HTTPS_PROXY: "http://s@vault:1" },
    })
    const root = agentCoreRootExec(fake.runtime, handle.id)
    expect((await root("id -u; echo $HTTPS_PROXY")).stdout).toBe(
      "0\nhttp://s@vault:1\n",
    )
    const controller = new AbortController()
    const running = root("echo $$ > /tmp/root-group; sleep 300", {
      signal: controller.signal,
    })
    // The group id is written before the abort.
    for (let i = 0; i < 50; i++) {
      const written = await root("cat /tmp/root-group 2>/dev/null")
      if (written.stdout.trim()) break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    const started = Date.now()
    controller.abort(new Error("step limit"))
    await expect(running).rejects.toThrow("step limit")
    expect(Date.now() - started).toBeLessThan(30_000)
    const left = await root(
      `g=$(cat /tmp/root-group); for s in /proc/[0-9]*/stat; do r=$(sed 's/.*) //' "$s" 2>/dev/null) || continue; set -- $r; [ "$3" = "$g" ] && [ "$1" != Z ] && echo alive; done; echo checked`,
    )
    expect(left.stdout).toBe("checked\n")
    await provider.destroy({ id: handle.id })
  })

  it("resets an ingest step: no process of the agent user is left", async () => {
    const handle = await provider.create({})
    await expectIngestStepReset(
      handle,
      agentCoreRootExec(fake.runtime, handle.id),
    )
    await provider.destroy({ id: handle.id })
  }, 120_000)

  it("sets up a new chat sandbox with one command for its setup steps, and no lock-file probes", async () => {
    // Each AgentCore command is a round trip of 150-800 ms (production).
    const source = await provider.create({})
    const made = await source.process.exec(
      `rm -rf /tmp/src && git init -q -b main /tmp/src && cd /tmp/src && echo hi > README.md && git add . && git -c user.name=t -c user.email=t@t commit -qm init && git rev-parse HEAD`,
    )
    expect(made.exitCode).toBe(0)
    const sha = made.stdout.trim()
    const sandbox = defineSandbox({
      id: "chat",
      // As production: the setup env goes on the session, not the create.
      provider: withSessionOnlyEnv(provider),
      workspace: conversationSandboxWorkspace({
        isolation: "agentcore",
        input: {
          conversationId: "conv_setup",
          orgId: "org_setup",
          workspaceId: "ws_setup",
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
    const before = fake.commandTexts.length
    const handle = await sandbox.ensure({ threadId: "conv_setup", runId: "r1" })
    const commands = fake.commandTexts.slice(before)
    const checkout = await handle.process.exec(
      "git rev-parse HEAD; git branch --show-current; cat /tmp/ctxpipe-sandbox-lifecycle.jsonl",
    )
    const [head, branch, ...marks] = checkout.stdout.trim().split("\n")
    expect([head, branch]).toEqual([sha, "main"])
    // Every setup step ran, in order.
    expect(
      parseSandboxLifecycleMarks(marks.join("\n")).map((mark) => mark.phase),
    ).toEqual([
      "setup-opencode",
      "setup-git-exclude",
      "setup-checkout",
      "setup-opencode-json",
      "setup-size-cap",
    ])
    // The config folder files of the chat, so OpenCode does not npm-install
    // its plugin package (CTX-1903).
    const configFolder = await handle.process.exec(
      `cd "$XDG_CONFIG_HOME/opencode" && ls -A . node_modules && cat package.json package-lock.json`,
    )
    expect(configFolder.stdout.trim().split("\n")).toEqual([
      ".:",
      "node_modules",
      "package-lock.json",
      "package.json",
      "",
      "node_modules:",
      WORKSPACE_CHAT_OPENCODE_CONFIG_FOLDER_FILES["package.json"],
      WORKSPACE_CHAT_OPENCODE_CONFIG_FOLDER_FILES["package-lock.json"],
    ])
    expect(
      commands.filter((text) =>
        /pnpm-lock|yarn\.lock|bun\.lockb|package-lock/.test(text),
      ),
    ).toEqual([])
    // The session start, the clone and its checks, one setup command.
    expect(commands.length).toBeLessThanOrEqual(6)
    await provider.destroy({ id: handle.id })
    await provider.destroy({ id: source.id })
  }, 120_000)

  it("sets up a new conversation in a pool session from its fill's clone, with no clone and no create", async () => {
    const source = await provider.create({})
    const made = await source.process.exec(
      `rm -rf /tmp/src && git init -q -b main /tmp/src && cd /tmp/src && echo hi > README.md && git add . && git -c user.name=t -c user.email=t@t commit -qm init && git rev-parse HEAD`,
    )
    expect(made.exitCode).toBe(0)
    const sha = made.stdout.trim()
    // The fill (`fillChatSandboxPool`): a new session clones as node, as the
    // stock bootstrap does, and waits.
    const pooled = await provider.create({})
    await pooled.git.clone({
      url: "/tmp/src",
      ref: "main",
      auth: { token: "" },
    })
    // The claim (`withPoolClaim`): the conversation resumes that session.
    const sandbox = defineSandbox({
      id: "chat",
      provider: withSessionOnlyEnv({
        ...provider,
        create: async () => {
          const claimed = await provider.resume({ id: pooled.id })
          if (!claimed) throw new Error("The pool session is gone")
          return claimed
        },
      }),
      workspace: conversationSandboxWorkspace({
        isolation: "agentcore",
        input: {
          conversationId: "conv_pool",
          orgId: "org_pool",
          workspaceId: "ws_pool",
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
    const before = fake.commandTexts.length
    const handle = await sandbox.ensure({ threadId: "conv_pool", runId: "r1" })
    const commands = fake.commandTexts.slice(before)
    expect(handle.id).toBe(pooled.id)
    const checkout = await handle.process.exec(
      "git rev-parse HEAD; git branch --show-current; stat -c %U .git",
    )
    expect(checkout.stdout.trim().split("\n")).toEqual([sha, "main", "node"])
    // The marker check, the clone check, one setup command: no session
    // start and no clone (three commands fewer than a new sandbox).
    expect(commands.length).toBeLessThanOrEqual(3)
    expect(commands.filter((text) => text.includes("clone"))).toEqual([])
    await provider.destroy({ id: handle.id })
    await provider.destroy({ id: source.id })
  }, 120_000)
})
