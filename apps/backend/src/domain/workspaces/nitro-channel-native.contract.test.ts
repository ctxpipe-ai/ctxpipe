import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { testLabelArgs } from "../../../../../scripts/ci/test-containers.mjs"
import { closeDb, initDb } from "../../db/client.js"
import { withAgentVault } from "../../test/agent-vault-fixture.js"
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

/*
 * The channel of a Nitro session through a real Agent Vault, with the
 * session agent of this checkout as the entry point of the chat sandbox
 * image (as its `nitro` target): Linux, root for the agent, the image's
 * `sh` (dash), the image user `node` and the capabilities of the agent
 * task. The holder of the channel is this test process; the vault reaches
 * it through the test upstream, as a backend task on its callback host.
 */

const exec = promisify(execFile)
const docker = async (...args: string[]) =>
  (await exec("docker", args, { timeout: 180_000 })).stdout.trim()
const AGENT = fileURLToPath(
  new URL(
    "../../../../../scripts/chat-sandbox/session-agent.mjs",
    import.meta.url,
  ),
)
const image = workspaceChatDockerImage()

const listen = (server: Server, host: string, port = 0) =>
  new Promise<number>((resolve) =>
    server.listen(port, host, () =>
      resolve((server.address() as AddressInfo).port),
    ),
  )

async function freePort(): Promise<number> {
  const server = createServer()
  const port = await listen(server, "0.0.0.0")
  await new Promise((resolve) => server.close(resolve))
  return port
}

describe("the Nitro session channel through a real Agent Vault, in the chat sandbox image", () => {
  beforeAll(() => {
    if (!process.env.DATABASE_URL)
      throw new Error("DATABASE_URL is required for this contract test")
    initDb(process.env.DATABASE_URL)
  })
  afterAll(() => closeDb())

  it(
    "runs commands as root and as node with the task's capabilities, kills a process group, runs the ingest prepare step, reaches a loopback port, refuses the internal hop through the proxy, and passes a poll held for 120 s",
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
        // The config bucket of the pool task, on the Docker host. As a
        // presigned URL, only the unpredictable key reaches the config, and
        // the config goes when the start marker is there.
        const key = randomBytes(16).toString("hex")
        let config: string | undefined
        const markers: (string | undefined)[] = []
        const s3 = createServer((request, response) => {
          const path = new URL(request.url ?? "/", "http://s3").pathname
          if (request.method === "PUT" && path === `/${key}/start`) {
            markers.push(request.headers["if-none-match"] as string | undefined)
            config = undefined
            request.resume()
            request.on("end", () => response.writeHead(200).end())
            return
          }
          if (
            request.method !== "GET" ||
            path !== `/${key}/config.json` ||
            config === undefined
          )
            response.writeHead(404).end()
          else response.writeHead(200).end(config)
        })
        const s3Port = await listen(s3, "0.0.0.0")
        const container = `ctxpipe-nitro-agent-${randomBytes(4).toString("hex")}`
        try {
          const vault = await openRunVault({
            access: fixture.access,
            runKey: `nitro-native-${randomBytes(8).toString("hex")}`,
            ttlSeconds: 900,
            rules: [],
            unmatchedHosts: "deny",
          })
          const sessionId = randomBytes(16).toString("hex")
          const { channelUrl } = await channel.open({ vault, sessionId })
          const date = new Date()
            .toISOString()
            .replace(/[-:]/g, "")
            .replace(/\.\d{3}/, "")
          const query = `X-Amz-Date=${date}&X-Amz-Expires=900`
          await docker(
            "run",
            "-d",
            "--name",
            container,
            ...testLabelArgs(),
            "--network",
            fixture.sandboxNetwork,
            "--add-host",
            "host.docker.internal:host-gateway",
            // `--init` stands for tini, the PID 1 of the `nitro` target.
            "--init",
            "--user",
            "0:0",
            // The capabilities of the agent task (factory `sandbox-tasks.ts`,
            // `AGENT_SESSION_CAPABILITIES`).
            "--cap-drop",
            "ALL",
            ...["CHOWN", "DAC_OVERRIDE", "KILL", "SETGID", "SETUID"].flatMap(
              (name) => ["--cap-add", name],
            ),
            "-v",
            `${AGENT}:/usr/local/lib/ctxpipe/session-agent.mjs:ro`,
            "-e",
            `AGENT_CONFIG_URL=http://host.docker.internal:${s3Port}/${key}/config.json?${query}`,
            "-e",
            `AGENT_START_MARKER_URL=http://host.docker.internal:${s3Port}/${key}/start?${query}`,
            "--entrypoint",
            "node",
            image,
            "/usr/local/lib/ctxpipe/session-agent.mjs",
          )
          config = JSON.stringify({
            version: 1,
            proxyUrl: vault.env.HTTPS_PROXY,
            proxyCaPem: vault.caPem,
            channelUrl,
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
          expect(markers).toEqual(["*"])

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
            ttlSeconds: 900,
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
          expect(await docker("wait", container)).toBe("0")
          await vault.close()
        } finally {
          await docker("rm", "-f", container).catch(() => "")
          s3.close()
          await channel.stop()
        }
      })
    },
  )
})
