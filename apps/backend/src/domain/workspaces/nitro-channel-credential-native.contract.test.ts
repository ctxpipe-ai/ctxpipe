import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

import type { SandboxHandle, SandboxProvider } from "@tanstack/ai-sandbox"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { testLabelArgs } from "../../../../../scripts/ci/test-containers.mjs"
import { closeDb, initDb } from "../../db/client.js"
import { AGENT_TASK_CAPABILITY_ARGS } from "../../test/agent-task-capabilities.js"
import { withAgentVault } from "../../test/agent-vault-fixture.js"
import { ingestAgentCommand } from "../ingestion/ingest-opencode.js"
import { stopIngestAgentProcesses } from "../ingestion/ingest-prepare.js"
import {
  INGEST_AGENT_USER,
  nitroRootExec,
  runAsRoot,
} from "../ingestion/ingest-root.js"
import { ingestAgentEnv } from "../ingestion/ingest-shard-ops.js"
import { INGEST_OUT_ROOT } from "../ingestion/skill-bundle.js"
import { deleteRunVault, runVaultName } from "./agent-vault.js"
import { workspaceChatDockerImage } from "./chat-runtime.js"
import { nitroTurnVault } from "./docker-run-vault.js"
import { refreshIngestSandboxEgress } from "./ingest-sandbox-egress.js"
import { nitroChannel } from "./nitro-channel.js"
import { channelRunKey, openSession } from "./nitro-sandboxes.js"
import { bearerUrlRule } from "./sandbox-credential-rules.js"
import { nitroConversationProvider } from "./tanstack-workspace-chat.js"

/*
 * The credential of the command channel in the chat sandbox image, with the
 * session agent of this checkout and a real Agent Vault: only the root
 * agent has it. A process that a command left running keeps the whole env
 * of that command.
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

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve))
  const { port } = server.address() as AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

/** A session with its real agent in the image, and its two vaults. */
async function withSession(
  fn: (session: {
    sessionId: string
    channelUrl: string
    channelCredential: string
    commandCredential: string
    container: string
    access: Parameters<typeof openSession>[0]["vaultAccess"]
    /** A route of a turn that echoes each request that a rule allows. */
    echo: (path: string) => string
    root: SandboxHandle
    node: SandboxHandle
  }) => Promise<void>,
) {
  const port = await freePort()
  await withAgentVault({ image, backendPort: port }, async (fixture) => {
    const { access } = fixture
    const channel = nitroChannel({
      callbackHost: fixture.upstream,
      authSecret: randomBytes(32).toString("hex"),
      port,
      bindAddress: "0.0.0.0",
    })
    const sessionId = randomBytes(16).toString("hex")
    const container = `ctxpipe-nitro-agent-${sessionId.slice(0, 8)}`
    let config = ""
    // The presigned URLs of the task: the config, and the start marker.
    const s3 = createServer((request, response) => {
      request.resume()
      response.writeHead(200).end(request.method === "GET" ? config : "")
    })
    await new Promise<void>((resolve) => s3.listen(0, "0.0.0.0", resolve))
    try {
      const opened = await openSession(
        { channel, vaultAccess: access },
        sessionId,
      )
      config = JSON.stringify(opened)
      const date = new Date().toISOString().replace(/[-:]|\.\d{3}/g, "")
      const s3Url = `http://host.docker.internal:${(s3.address() as AddressInfo).port}/config?X-Amz-Date=${date}&X-Amz-Expires=900`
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
        ...AGENT_TASK_CAPABILITY_ARGS,
        "-v",
        `${AGENT}:/usr/local/lib/ctxpipe/session-agent.mjs:ro`,
        "-e",
        `AGENT_CONFIG_URL=${s3Url}`,
        "-e",
        `AGENT_START_MARKER_URL=${s3Url}`,
        "--entrypoint",
        "node",
        image,
        "/usr/local/lib/ctxpipe/session-agent.mjs",
      )
      await fn({
        sessionId,
        channelUrl: opened.channelUrl,
        channelCredential: new URL(opened.channelProxyUrl).username,
        commandCredential: new URL(opened.proxyUrl).username,
        container,
        access,
        echo: (path) => `http://${fixture.upstream}:8080/echo/${path}`,
        root: channel.handle(sessionId),
        node: channel.handle(sessionId, { user: "node" }),
      })
    } finally {
      await docker("rm", "-f", container).catch(() => "")
      await channel.close(sessionId).catch(() => undefined)
      for (const key of [sessionId, channelRunKey(sessionId)])
        await deleteRunVault(access, runVaultName(key)).catch(() => undefined)
      s3.close()
      await channel.stop()
    }
  })
}

/**
 * Starts a process in a session of its own. In a loop, it polls the channel
 * and asks for the route of the next turn, and it writes each status.
 */
const leaveProcess = (folder: string, channelUrl: string, nextTurn: string) => {
  const status = `curl -s -m 5 -o /dev/null -w '%{http_code}\\n'`
  const loop = `echo $$ > ${folder}/left.pid; while :; do ${status} -X POST -H 'content-type: application/json' -d '{"wait":false,"ack":0,"seq":0,"events":[]}' ${channelUrl} >> ${folder}/polls; ${status} ${nextTurn} >> ${folder}/next; sleep 0.1; done`
  return `setsid sh -c '${loop.replaceAll("'", `'\\''`)}' </dev/null >/dev/null 2>&1 & while [ "$(wc -l < ${folder}/next 2>/dev/null || echo 0)" -lt 3 ]; do sleep 0.1; done`
}

/** What the left process got, and if it still runs. */
async function leftProcess(root: SandboxHandle, folder: string) {
  const { stdout } = await root.process.exec(
    `sort -u ${folder}/polls; echo --; sort -u ${folder}/next; echo --; kill -0 "$(cat ${folder}/left.pid)" 2>/dev/null && echo runs || echo ended`,
  )
  const [polls, next, state] = stdout.split("--\n").map((part) => part.trim())
  return { polls, next, state }
}

describe("the channel credential of a Nitro session, in the chat sandbox image", () => {
  beforeAll(() => {
    if (!process.env.DATABASE_URL)
      throw new Error("DATABASE_URL is required for this contract test")
    initDb(process.env.DATABASE_URL)
  })
  afterAll(() => closeDb())

  it(
    "keeps the channel from a process of an earlier chat turn, and stops that process before the next turn has its rules",
    { timeout: 300_000 },
    () =>
      withSession(async ({ sessionId, channelUrl, access, echo, ...boxes }) => {
        const { root, node } = boxes
        const turn = (name: string) => {
          const vault = nitroTurnVault({
            access,
            orgId: "org_test",
            conversationId: sessionId,
            label: `clone:${crypto.randomUUID()}`,
            // No GitHub connection: no turn here mints a token.
            revision: {
              workspaceId: "wks_test",
              generation: 1,
              remote: {
                url: "https://example.com/repo.git",
                connectionId: null,
              },
              defaultBranch: "main",
              sha: "0".repeat(40),
              access: "read",
            },
          })
          return {
            vault,
            rule: bearerUrlRule("tool-bridge", echo(name), name),
            provider: nitroConversationProvider({
              sessions: {
                name: "nitro",
                capabilities: () => {
                  throw new Error("not used")
                },
                create: async () => node,
                resume: async () => node,
                destroy: async () => undefined,
              } satisfies SandboxProvider,
              agentPassword: "agent-password",
              vault,
            }),
          }
        }
        const first = turn("first")
        await first.vault.addRules([first.rule])
        await first.provider.create({})
        const left = await node.process.exec(
          leaveProcess("/tmp", channelUrl, echo("second")),
        )
        expect(left.exitCode).toBe(0)
        await first.vault.close()
        expect(await leftProcess(root, "/tmp")).toEqual({
          polls: "403",
          next: "403",
          state: "runs",
        })

        const second = turn("second")
        await second.vault.addRules([second.rule])
        await second.provider.resume({ id: sessionId })
        // The rules of the second turn work, and the left process never
        // had them.
        const allowed = await node.process.exec(
          `curl -s -o /dev/null -w '%{http_code}' ${echo("second")}`,
        )
        expect(allowed.stdout).toBe("200")
        expect(await leftProcess(root, "/tmp")).toEqual({
          polls: "403",
          next: "403",
          state: "ended",
        })
        await second.vault.close()
      }),
  )

  it(
    "keeps the channel from a process of an earlier ingest step, and stops that process before the next step has its rules",
    { timeout: 300_000 },
    () =>
      withSession(async ({ sessionId, channelUrl, access, echo, ...boxes }) => {
        const root = nitroRootExec(boxes.root)
        const step = (name: string) =>
          refreshIngestSandboxEgress({
            orgId: "org_test",
            runId: sessionId,
            shard: 0,
            access,
            runKey: sessionId,
            egress: {
              repositories: [],
              modelProxyUrl: echo("v1"),
              capability: name,
              bridge: { url: echo(name), token: name },
            },
          })
        await runAsRoot(
          root,
          `useradd --system --user-group --no-create-home --shell /bin/sh ${INGEST_AGENT_USER} && mkdir -p ${INGEST_OUT_ROOT} && chown ${INGEST_AGENT_USER} ${INGEST_OUT_ROOT}`,
        )
        await step("first")
        await runAsRoot(
          root,
          ingestAgentCommand({
            env: await ingestAgentEnv(root, { modelProxyUrl: echo("v1") }),
            command: leaveProcess(INGEST_OUT_ROOT, channelUrl, echo("second")),
          }),
        )
        expect(await leftProcess(boxes.root, INGEST_OUT_ROOT)).toEqual({
          polls: "403",
          next: "403",
          state: "runs",
        })

        // The order of `withShard`.
        await stopIngestAgentProcesses(root)
        await step("second")
        const allowed = await boxes.node.process.exec(
          `curl -s -o /dev/null -w '%{http_code}' ${echo("second")}`,
        )
        expect(allowed.stdout).toBe("200")
        expect(await leftProcess(boxes.root, INGEST_OUT_ROOT)).toEqual({
          polls: "403",
          next: "403",
          state: "ended",
        })
      }),
  )

  it(
    "gives `node` no way to read the credential: not from the agent process, an env, a file or a core file",
    { timeout: 300_000 },
    () =>
      withSession(async (session) => {
        const { channelCredential, commandCredential } = session
        const { container, root, node } = session
        const agent = (
          await root.process.exec("pgrep -P 1 -f 'session-agent.mjs$'")
        ).stdout.trim()
        expect(agent).toMatch(/^\d+$/)
        // PID 1 and the agent: `node` can open neither its memory nor its env.
        const opened = await node.process.exec(
          `for p in 1 $(pgrep -f session-agent.mjs$); do for f in mem environ maps auxv; do head -c 1 /proc/$p/$f >/dev/null 2>&1 && echo "read $p/$f"; done; ls /proc/$p/fd >/dev/null 2>&1 && echo "read $p/fd"; done; echo checked`,
        )
        expect(opened.stdout).toBe("checked\n")
        // Root has no SYS_PTRACE, so each user searches its own processes,
        // and a process that it cannot read gives a "denied" line. The value
        // goes to `grep` in two parts on stdin, so that the search does not
        // find its own command.
        const processesWith = async (user: SandboxHandle, value: string) =>
          (
            await user.process.exec(
              `a=${value.slice(0, 8)}; b=${value.slice(8)}; for d in /proc/[0-9]*; do [ "$(stat -c %u "$d" 2>/dev/null)" = "$(id -u)" ] || continue; for f in environ cmdline; do printf %s "$a$b" | grep -qF -f - "$d/$f" 2>/dev/null; case $? in 0) echo "$f" ;; 1) ;; *) [ -d "$d" ] && echo "denied $d/$f" ;; esac; done; done; true`,
            )
          ).stdout
            .trim()
            .split("\n")
            .filter(Boolean)
        await node.process.exec("setsid sleep 300 >/dev/null 2>&1 &")
        for (const user of [root, node]) {
          // The search finds the credential that each command has.
          expect(new Set(await processesWith(user, commandCredential))).toEqual(
            new Set(["environ"]),
          )
          expect(await processesWith(user, channelCredential)).toEqual([])
        }
        // DAC_OVERRIDE lets root read each file.
        const files = await root.process.exec(
          `a=${channelCredential.slice(0, 8)}; b=${channelCredential.slice(8)}; printf %s "$a$b" | grep -rlF -f - /tmp /var /run /root /home /workspace /etc /usr/local/lib/ctxpipe 2>/dev/null; echo checked`,
        )
        expect(files.stdout).toBe("checked\n")
        expect(await exec("docker", ["logs", container])).toEqual({
          stdout: "",
          stderr: "",
        })

        // An agent that crashes leaves no file that `node` can read.
        await docker("exec", "-u", "0", container, "kill", "-ABRT", agent)
        await docker("wait", container)
        const added = (await docker("diff", container))
          .split("\n")
          .filter((line) => line.startsWith("A "))
          .map((line) => line.slice(2))
        for (const path of added.filter((name) =>
          /\/(core|report)[^/]*$/.test(name),
        )) {
          const { stdout } = await exec("sh", [
            "-c",
            'docker cp "$1:$2" - | tar -tvf - | head -1',
            "sh",
            container,
            path,
          ])
          expect(stdout).toMatch(/^-rw-------/)
        }
      }),
  )
})
