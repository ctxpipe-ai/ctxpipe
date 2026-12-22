import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

import { testLabelArgs } from "../../../../scripts/ci/test-containers.mjs"
import { workspaceChatDockerImage } from "../domain/workspaces/chat-runtime.js"
import type { AgentConfig } from "../domain/workspaces/nitro-contract.js"

const exec = promisify(execFile)
const docker = async (...args: string[]) =>
  (await exec("docker", args, { timeout: 180_000 })).stdout.trim()

const listen = (server: Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, "0.0.0.0", () =>
      resolve((server.address() as AddressInfo).port),
    ),
  )

/** A host port for the channel of a test. */
export async function freePort(): Promise<number> {
  const server = createServer()
  const port = await listen(server)
  await new Promise((resolve) => server.close(resolve))
  return port
}

/**
 * A pool task on the Docker host: the session agent of this checkout as the
 * entry point of the chat sandbox image (as its `nitro` target), as root and
 * with the capabilities of the agent task. It waits for its config until
 * `claim`.
 */
export async function startNitroSessionAgent(network: string) {
  // The config bucket. As a presigned URL, only the unpredictable key
  // reaches the config, and the config goes when the start marker is there.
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
  const s3Url = `http://host.docker.internal:${await listen(s3)}/${key}`
  const date = new Date().toISOString().replace(/[-:]|\.\d{3}/g, "")
  const query = `X-Amz-Date=${date}&X-Amz-Expires=900`
  const agent = fileURLToPath(
    new URL(
      "../../../../scripts/chat-sandbox/session-agent.mjs",
      import.meta.url,
    ),
  )
  const container = `ctxpipe-nitro-agent-${randomBytes(4).toString("hex")}`
  const stop = async () => {
    await docker("rm", "-f", container).catch(() => "")
    s3.close()
  }
  try {
    await docker(
      "run",
      "-d",
      "--name",
      container,
      ...testLabelArgs(),
      "--network",
      network,
      "--add-host",
      "host.docker.internal:host-gateway",
      // `--init` stands for tini, the PID 1 of the `nitro` target.
      "--init",
      "--user",
      "0:0",
      // The capabilities of the agent task (factory `sandbox-tasks.ts`,
      // `AGENT_SESSION_CAPABILITIES`): the task drops all others.
      "--cap-drop",
      "ALL",
      ...["CHOWN", "DAC_OVERRIDE", "KILL", "SETGID", "SETUID"].flatMap(
        (name) => ["--cap-add", name],
      ),
      "-v",
      `${agent}:/usr/local/lib/ctxpipe/session-agent.mjs:ro`,
      "-e",
      `AGENT_CONFIG_URL=${s3Url}/config.json?${query}`,
      "-e",
      `AGENT_START_MARKER_URL=${s3Url}/start?${query}`,
      "--entrypoint",
      "node",
      workspaceChatDockerImage(),
      "/usr/local/lib/ctxpipe/session-agent.mjs",
    )
  } catch (error) {
    await stop()
    throw error
  }
  return {
    /** The `If-None-Match` of each start marker PUT. */
    markers,
    claim: (value: AgentConfig) => {
      config = JSON.stringify(value)
    },
    /** What the agent wrote to its log. */
    logs: () => exec("docker", ["logs", container]),
    /** Waits for the end of the agent, and gives its exit code. */
    exitCode: () => docker("wait", container),
    stop,
  }
}
