import { randomBytes } from "node:crypto"

import { bootstrapWorkspace } from "@tanstack/ai-sandbox"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { closeDb, initDb } from "../../db/client.js"
import { withAgentVault } from "../../test/agent-vault-fixture.js"
import {
  freePort,
  startNitroSessionAgent,
} from "../../test/nitro-session-agent.js"
import {
  INGEST_AGENT_USER,
  prepareIngestSandbox,
  resetIngestAgentFolders,
} from "../ingestion/ingest-prepare.js"
import { nitroRootExec } from "../ingestion/ingest-root.js"
import {
  INGEST_HOME,
  INGEST_OUT_ROOT,
  INGEST_SKILLS_ROOT,
  readIngestSkillBundle,
} from "../ingestion/skill-bundle.js"
import { openRunVault } from "./agent-vault.js"
import { workspaceChatDockerImage } from "./chat-runtime.js"
import { nitroChannel } from "./nitro-channel.js"
import { conversationSandboxWorkspace } from "./tanstack-workspace-chat.js"

/*
 * The channel of a Nitro session through a real Agent Vault, with the
 * session agent of this checkout as the entry point of the chat sandbox
 * image (as its `nitro` target): Linux, root for the agent, the image's
 * `sh` (dash), the image user `node` and the capabilities of the agent
 * task. The holder of the channel is this test process; the vault reaches
 * it through the test upstream, as a backend task on its callback host.
 */

const image = workspaceChatDockerImage()

describe("the Nitro session channel through a real Agent Vault, in the chat sandbox image", () => {
  beforeAll(() => {
    if (!process.env.DATABASE_URL)
      throw new Error("DATABASE_URL is required for this contract test")
    initDb(process.env.DATABASE_URL)
  })
  afterAll(() => closeDb())

  it(
    "runs commands as root and as node with the task's capabilities, kills a process group, runs the ingest prepare step, reaches a loopback port, gives OpenCode the model of the chat setup, refuses the internal hop through the proxy, and passes a poll held for 120 s",
    { timeout: 420_000 },
    async () => {
      const port = await freePort()
      await withAgentVault({ image, backendPort: port }, async (fixture) => {
        const channel = nitroChannel({
          callbackHost: fixture.upstream,
          authSecret: randomBytes(32).toString("hex"),
          port,
          bindAddress: "0.0.0.0",
        })
        const agent = await startNitroSessionAgent(fixture.sandboxNetwork)
        try {
          const vault = await openRunVault({
            access: fixture.access,
            runKey: `nitro-native-${randomBytes(8).toString("hex")}`,
            rules: [],
            unmatchedHosts: "deny",
          })
          const sessionId = randomBytes(16).toString("hex")
          const { channelUrl } = await channel.open({ vault, sessionId })
          const { HTTPS_PROXY: proxyUrl = "" } = vault.env
          agent.claim({
            version: 1,
            proxyUrl,
            proxyCaPem: vault.caPem,
            channelUrl,
            channelProxyUrl: proxyUrl,
          })
          const root = channel.handle(sessionId)
          const node = channel.handle(sessionId, { user: "node" })
          const timings: Record<string, number> = {}
          const timed = async <T>(name: string, step: () => Promise<T>) => {
            const start = performance.now()
            const result = await step()
            timings[name] = Math.round(performance.now() - start)
            return result
          }

          expect((await root.process.exec("id -u")).stdout).toBe("0\n")
          expect(
            await timed("command", () =>
              node.process.exec(
                'id -un; echo "$HOME"; pwd; readlink /proc/$$/exe; echo "$HTTPS_PROXY" | grep -c @; test -r /tmp/ctxpipe-proxy-ca.pem && echo ca',
              ),
            ),
          ).toEqual({
            stdout: "node\n/home/node\n/workspace\n/usr/bin/dash\n1\nca\n",
            stderr: "",
            exitCode: 0,
          })
          expect(agent.markers).toEqual(["*"])

          // A command of `node` has no capability, and it cannot signal or
          // read the root agent.
          const agentPid = (await root.process.exec("echo $PPID")).stdout.trim()
          expect(
            await node.process.exec(
              `grep -E '^Cap(Prm|Eff|Amb):' /proc/self/status; kill -0 ${agentPid} 2>/dev/null || echo no-signal; cat /proc/${agentPid}/environ >/dev/null 2>&1 || echo no-read`,
            ),
          ).toEqual({
            stdout:
              "CapPrm:\t0000000000000000\nCapEff:\t0000000000000000\nCapAmb:\t0000000000000000\nno-signal\nno-read\n",
            stderr: "",
            exitCode: 0,
          })

          // A signal reaches the whole process group.
          const job = await node.process.spawn(
            "echo started; sh -c 'sleep 300' & sleep 300",
          )
          expect((await job.stdout[Symbol.asyncIterator]().next()).value).toBe(
            "started\n",
          )
          await job.kill("SIGKILL")
          expect(await job.wait()).toBe(137)
          const left = await root.process.exec(
            `for s in /proc/[0-9]*/stat; do r=$(sed 's/.*) //' "$s" 2>/dev/null) || continue; set -- $r; [ "$3" = ${job.pid} ] && [ "$1" != Z ] && echo alive; done; echo checked`,
          )
          expect(left.stdout).toBe("checked\n")

          // The ingest prepare step: node writes the staging copy, root
          // makes the agent user and the layout, and the reset of a step
          // stops the agent's processes and empties its folders, also a
          // private and a sticky folder of the agent.
          const rootExec = nitroRootExec(root)
          await prepareIngestSandbox(node, rootExec, {
            bundle: await readIngestSkillBundle(),
            opencodeConfig: {},
          })
          const agentJob = await root.process.spawn(
            `runuser -u ${INGEST_AGENT_USER} -- sh -c 'mkdir -m 700 ${INGEST_OUT_ROOT}/private && touch ${INGEST_OUT_ROOT}/private/f && mkdir -m 1777 ${INGEST_HOME}/sticky && touch ${INGEST_HOME}/sticky/f && echo started && exec sleep 300'`,
          )
          expect(
            (await agentJob.stdout[Symbol.asyncIterator]().next()).value,
          ).toBe("started\n")
          await resetIngestAgentFolders(rootExec)
          expect(await agentJob.wait()).not.toBe(0)
          expect(
            (
              await root.process.exec(
                `stat -c '%U %a' ${INGEST_SKILLS_ROOT} ${INGEST_OUT_ROOT}; ls -A ${INGEST_OUT_ROOT}; ls -A ${INGEST_HOME}`,
              )
            ).stdout,
          ).toBe(`root 755\n${INGEST_AGENT_USER} 755\nfiles\n`)

          // An OpenCode request: a port on loopback in the task.
          const server = await node.process.spawn(
            `exec node -e "require('http').createServer((q, s) => s.end('pong ' + q.url)).listen(4096, '127.0.0.1', () => console.log('listening'))"`,
          )
          await server.stdout[Symbol.asyncIterator]().next()
          const { url } = await node.ports.connect(4096)
          const answer = await timed("OpenCode request", () =>
            fetch(`${url}/event?x=1`),
          )
          expect(await answer.text()).toBe("pong /event?x=1")
          await server.kill("SIGKILL")

          // The setup of a chat: OpenCode finds the model in the config that
          // the setup wrote.
          const chat = channel.handle(sessionId, { user: "node" })
          await chat.process.exec(
            "git init -q -b main /tmp/src && cd /tmp/src && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m init",
          )
          await bootstrapWorkspace(
            chat,
            conversationSandboxWorkspace({
              isolation: "nitro",
              input: {
                conversationId: "conv_native",
                orgId: "org_native",
                workspaceId: "ws_native",
                prompt: "prepare",
                desiredSha: "HEAD",
                defaultBranch: "main",
                writeStatus: "read_only",
              },
              cloneToken: "",
              desiredUrl: "/tmp/src",
              proxyUrl: "http://127.0.0.1:9/model",
              modelBase: "openai.gpt-oss-120b-1:0",
            }),
          )
          const models = await chat.process.exec("opencode models ctxpipe")
          expect(models.stdout.trim()).toBe("ctxpipe/openai.gpt-oss-120b-1:0")

          // The internal hop through the proxy: no rule names its path, so
          // Agent Vault refuses it, with or without a token in the request.
          const hop = channelUrl.replace(
            "/sandbox-channel/v1",
            `/internal/sandbox-channel/v1/${sessionId}`,
          )
          const refused = await node.process.exec(
            `for h in "x-none: 1" "authorization: Bearer ${"0".repeat(64)}"; do curl -s -o /dev/null -w '%{http_code}\\n' -X POST -H "$h" -d '{}' '${hop}'; done`,
          )
          expect(refused.stdout).toBe("403\n403\n")

          // A poll held for the whole hold time (120 s) passes Agent Vault:
          // a second session with no agent, polled by curl through the
          // proxy, gets its empty answer after the hold.
          const idle = randomBytes(16).toString("hex")
          const idleVault = await openRunVault({
            access: fixture.access,
            runKey: `nitro-native-idle-${randomBytes(8).toString("hex")}`,
            rules: [],
            unmatchedHosts: "deny",
          })
          const idleChannel = await channel.open({
            vault: idleVault,
            sessionId: idle,
          })
          const poller = await fixture.startSandbox(idleVault.env)
          try {
            const held = await poller.process.exec(
              `curl -s -m 180 -X POST -H 'content-type: application/json' -d '{"wait":true,"ack":0,"seq":0,"events":[]}' -w '\\n%{http_code} %{time_total}' '${idleChannel.channelUrl}'`,
            )
            const [body, status] = held.stdout.split("\n")
            const [code, seconds] = (status ?? "").split(" ")
            expect({ body, code }).toEqual({
              body: '{"commands":[]}',
              code: "200",
            })
            expect(Number(seconds)).toBeGreaterThanOrEqual(119)
            timings["held poll (s)"] = Number(seconds)
          } finally {
            await poller.remove()
            await channel.close(idle)
            await idleVault.close()
          }
          // The session still answers after the held polls of its agent.
          expect(
            (
              await timed("command after 120 s", () =>
                root.process.exec("echo again"),
              )
            ).stdout,
          ).toBe("again\n")
          process.stdout.write(
            `nitro channel through Agent Vault (ms): ${JSON.stringify(timings)}\n`,
          )
          await channel.close(sessionId)
          expect(await agent.exitCode()).toBe("0")
          await vault.close()
        } finally {
          await agent.stop()
          await channel.stop()
        }
      })
    },
  )
})
