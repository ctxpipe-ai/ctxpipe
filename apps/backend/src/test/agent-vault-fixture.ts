import { execFile } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

import { AGENT_VAULT_RATE_LIMIT_ENV } from "../../../../packages/aws-cdk/src/internal/agent-vault-limits.js"
import { testLabelArgs } from "../../../../scripts/ci/test-containers.mjs"
import type { AgentVaultAccess } from "../domain/workspaces/agent-vault.js"
import { contractImage } from "./contract-images.js"

const exec = promisify(execFile)

const docker = async (...args: string[]) =>
  (await exec("docker", args, { timeout: 180_000 })).stdout.trim()

/**
 * Create a container, copy host directories into it, then start it. A bind
 * mount shows host file ownership inside the container, and the host uid
 * differs between Linux and Docker Desktop. A copy gives the same result on
 * both: the files are readable by any user (mode 0644, directory 0755).
 */
async function dockerRunWithFiles(
  name: string,
  createArgs: string[],
  files: { directory: string; target: string }[],
) {
  await docker("create", "--name", name, ...testLabelArgs(), ...createArgs)
  for (const { directory, target } of files)
    await docker("cp", `${directory}/.`, `${name}:${target}`)
  await docker("start", name)
}

/**
 * An upstream on the test network: it echoes the request headers at
 * `/echo/*` (HTTP) and at every other path over HTTPS on 443 (a GitHub API
 * stand-in for `gh`), and serves the bare repository `/srv/repo.git` with
 * `git http-backend` at `/git/*` when Basic auth is `x-access-token:<GIT_TOKEN>`,
 * and at `/public/*` with no auth, over HTTP and over HTTPS on 443 (a public
 * plain git repository, CTX-815). With `BACKEND_PORT`, port 3000 and the
 * port `BACKEND_PORT` itself forward each TCP connection to that port on the
 * Docker host (a test backend), as the backend's `sandbox` address does in
 * Compose. A callback URL that names the port of its own server (the
 * channel of a Nitro session) uses the second.
 */
const UPSTREAM = `
const http = require("node:http")
const https = require("node:https")
const fs = require("node:fs")
const { spawn } = require("node:child_process")
const echo = (req, res) => {
  res.setHeader("content-type", "application/json")
  res.end(JSON.stringify({ url: req.url, headers: req.headers }))
}
const gitBackend = (req, res) => {
  const url = new URL(req.url, "http://upstream")
  const cgi = spawn("git", ["http-backend"], { env: {
    ...process.env,
    GIT_PROJECT_ROOT: "/srv",
    GIT_HTTP_EXPORT_ALL: "1",
    REMOTE_USER: "x-access-token",
    REQUEST_METHOD: req.method,
    PATH_INFO: url.pathname.replace(/^\\/(git|public)/, ""),
    QUERY_STRING: url.search.slice(1),
    CONTENT_TYPE: req.headers["content-type"] || "",
    HTTP_CONTENT_ENCODING: req.headers["content-encoding"] || "",
  } })
  req.pipe(cgi.stdin)
  let head = Buffer.alloc(0), sent = false
  cgi.stdout.on("data", (chunk) => {
    if (sent) return void res.write(chunk)
    head = Buffer.concat([head, chunk])
    const end = head.indexOf("\\r\\n\\r\\n")
    if (end < 0) return
    sent = true
    let status = 200
    for (const line of head.subarray(0, end).toString().split("\\r\\n")) {
      const i = line.indexOf(":")
      const key = line.slice(0, i), value = line.slice(i + 1).trim()
      if (key.toLowerCase() === "status") status = Number.parseInt(value)
      else res.setHeader(key, value)
    }
    res.writeHead(status)
    res.write(head.subarray(end + 4))
  })
  cgi.on("close", () => res.end())
}
https.createServer({ key: fs.readFileSync("/tls/server.key"), cert: fs.readFileSync("/tls/server.crt") }, (req, res) => {
  if (req.url.startsWith("/public/")) gitBackend(req, res)
  else echo(req, res)
}).listen(443, "0.0.0.0")
http.createServer((req, res) => {
  if (req.url.startsWith("/echo/")) {
    echo(req, res)
    return
  }
  const expected = "Basic " + Buffer.from("x-access-token:" + process.env.GIT_TOKEN).toString("base64")
  const open = req.url.startsWith("/public/")
  if (!open && req.headers.authorization !== expected) {
    res.writeHead(401, { "www-authenticate": 'Basic realm="git"' })
    res.end()
    return
  }
  gitBackend(req, res)
}).listen(8080, "0.0.0.0")
if (process.env.BACKEND_PORT) for (const port of new Set([3000, Number(process.env.BACKEND_PORT)])) require("node:net").createServer((client) => {
  const backend = require("node:net").connect(Number(process.env.BACKEND_PORT), "host.docker.internal")
  client.pipe(backend).pipe(client)
  backend.on("error", () => client.destroy())
  client.on("error", () => backend.destroy())
}).listen(port, "0.0.0.0")
`

/** What each proxy token starts with; a token must never land in a base. */
export const PROXY_TOKEN_PREFIX = "av_agt_"

type AgentVaultFixture = {
  access: AgentVaultAccess
  network: string
  /** The network that sandboxes join (internal with `closed`). */
  sandboxNetwork: string
  /** The upstream's name on the test network (rules take names, not IPs). */
  upstream: string
  /** Another name of the upstream, for the backend's callback name. */
  backend: string
  gitToken: string
  /** Agent Vault's container name, which the test network resolves. */
  agentVaultName: string
  /**
   * A chat-image container on the sandbox network that stays until
   * `remove`: its commands share one address, as on the AWS sandbox host.
   */
  startSandbox: (env: Record<string, string>) => Promise<{
    process: {
      exec: (
        command: string,
      ) => Promise<{ exitCode: number; stdout: string; stderr: string }>
    }
    remove: () => Promise<void>
  }>
  /** Run `script` in a fresh chat-image container on the sandbox network. */
  sandbox: (
    env: Record<string, string>,
    script: string,
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>
  stopAgentVault: () => Promise<void>
  /**
   * Replace Agent Vault as ECS replaces its task: a new container on the
   * same address, with no data (no owner, vault or session) and a new CA.
   * In `closed`, the sandboxes reach it through the same forwarder.
   */
  replaceAgentVault: () => Promise<void>
}

/** `docker run` arguments that set each variable of `env`. */
function envArgs(env: Record<string, string>): string[] {
  return Object.entries(env).flatMap(([key, value]) => [
    "-e",
    `${key}=${value}`,
  ])
}

/** The deployed limits, or the stock gate with `stockAuthGateWindow`. */
function rateLimitEnv(stockAuthGateWindow: string | undefined) {
  if (!stockAuthGateWindow) return AGENT_VAULT_RATE_LIMIT_ENV
  const {
    AGENT_VAULT_RATELIMIT_AUTH_MAX: _max,
    AGENT_VAULT_RATELIMIT_AUTH_WINDOW: _window,
    ...rest
  } = AGENT_VAULT_RATE_LIMIT_ENV
  return { ...rest, AGENT_VAULT_RATELIMIT_AUTH_WINDOW: stockAuthGateWindow }
}

async function ipOn(container: string, network: string): Promise<string> {
  return docker(
    "inspect",
    "--format",
    `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`,
    container,
  )
}

/**
 * A real Agent Vault (the pinned `agentVault` contract image) on its own network, as
 * Compose runs it: the proxy may dial only the upstream (the backend's place).
 *
 * With `closed`, sandboxes run on an internal network, as the DinD and AWS
 * sandbox hosts force with iptables: a sandbox has no route and no DNS, and
 * it reaches only the proxy port of Agent Vault (through a TCP forwarder),
 * not its API.
 */
export async function withAgentVault<T>(
  input: {
    image: string
    closed?: boolean
    /** A port of a test backend on the Docker host: the upstream forwards its port 3000 there. */
    backendPort?: number
    /**
     * The stock pre-auth gate of the proxy (Agent Vault's `AUTH` tier: 50
     * failures for each peer address), with this window instead of 5
     * minutes, for example `15s`. For a test of the 429 path only. Without
     * it, Agent Vault runs with the gate off, as ctxpipe deploys it
     * (`AGENT_VAULT_RATE_LIMIT_ENV`).
     */
    stockAuthGateWindow?: string
  },
  fn: (fixture: AgentVaultFixture) => Promise<T>,
): Promise<T> {
  const id = randomUUID().slice(0, 8)
  const network = `ctxpipe-av-test-${id}`
  const closedNetwork = `ctxpipe-av-closed-${id}`
  const forwarderName = `ctxpipe-av-forward-${id}`
  const apiForwarderName = `ctxpipe-av-api-${id}`
  const vaultName = `ctxpipe-av-test-${id}`
  const upstreamName = `ctxpipe-av-upstream-${id}`
  const gitToken = `ghs_${randomBytes(12).toString("hex")}`
  const ownerPassword = randomBytes(16).toString("hex")
  // The upstream's HTTPS certificate, from a CA only Agent Vault trusts.
  const tls = await mkdtemp(join(tmpdir(), "ctxpipe-av-tls-"))
  const openssl = (...args: string[]) =>
    exec("openssl", args, { timeout: 20_000 })
  await openssl(
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=ctxpipe-av-test-ca",
    "-keyout",
    join(tls, "ca.key"),
    "-out",
    join(tls, "ca.crt"),
  )
  await openssl(
    "req",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-subj",
    "/CN=upstream.ctxpipe.test",
    "-keyout",
    join(tls, "server.key"),
    "-out",
    join(tls, "server.csr"),
  )
  await writeFile(
    join(tls, "server.ext"),
    "subjectAltName=DNS:upstream.ctxpipe.test\n",
  )
  await openssl(
    "x509",
    "-req",
    "-days",
    "1",
    "-in",
    join(tls, "server.csr"),
    "-CA",
    join(tls, "ca.crt"),
    "-CAkey",
    join(tls, "ca.key"),
    "-CAcreateserial",
    "-extfile",
    join(tls, "server.ext"),
    "-out",
    join(tls, "server.crt"),
  )
  await chmod(join(tls, "server.key"), 0o644)
  await chmod(tls, 0o755)
  await docker("network", "create", network)
  try {
    await dockerRunWithFiles(
      upstreamName,
      [
        "--network",
        network,
        "--network-alias",
        "upstream.ctxpipe.test",
        // A second name of the same address: the backend's callback name.
        "--network-alias",
        "backend.ctxpipe.test",
        "--user",
        "0:0",
        "-e",
        `GIT_TOKEN=${gitToken}`,
        ...(input.backendPort
          ? [
              "--add-host",
              "host.docker.internal:host-gateway",
              "-e",
              `BACKEND_PORT=${input.backendPort}`,
            ]
          : []),
        "--entrypoint",
        "sh",
        input.image,
        "-c",
        `git init -q --bare /srv/repo.git &&
git -C /srv/repo.git config http.receivepack true &&
git init -q /tmp/seed && cd /tmp/seed &&
git -c user.name=t -c user.email=t@t commit -q --allow-empty -m seed &&
git push -q /srv/repo.git HEAD:refs/heads/main &&
git -C /srv/repo.git symbolic-ref HEAD refs/heads/main &&
cat > /tmp/upstream.cjs <<'EOF'
${UPSTREAM}
EOF
exec node /tmp/upstream.cjs`,
      ],
      [{ directory: tls, target: "/tls" }],
    )
    // The upstream seeds a Git repository before it listens. A call through the
    // proxy before that gets 502 "bad gateway", so wait until both ports answer.
    const upstreamDeadline = Date.now() + 60_000
    for (;;) {
      const ready = await docker(
        "exec",
        upstreamName,
        "node",
        "-e",
        `const net=require("node:net");let n=0;for(const port of [8080,443]){const s=net.connect({port,host:"127.0.0.1"});s.once("connect",()=>{s.destroy();if(++n===2)process.exit(0)});s.once("error",()=>process.exit(1))}`,
      )
        .then(() => true)
        .catch(() => false)
      if (ready) break
      const running = await docker(
        "inspect",
        "-f",
        "{{.State.Running}}",
        upstreamName,
      ).catch(() => "false")
      if (running !== "true" || Date.now() > upstreamDeadline)
        throw new Error(
          `Agent Vault test upstream ${running === "true" ? "did not listen within 60s" : "exited before it listened"}: ${await exec(
            "docker",
            ["logs", upstreamName],
          ).then(
            (r) => `${r.stdout}${r.stderr}`.trim(),
            () => "<no logs>",
          )}`,
        )
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    const upstreamIp = await ipOn(upstreamName, network)
    const extraCaDirectory = join(tls, "extra-ca")
    await mkdir(extraCaDirectory)
    await copyFile(join(tls, "ca.crt"), join(extraCaDirectory, "ca.crt"))
    // A TCP forwarder to `port` of the vault, by its name on the test
    // network: a replaced vault is behind the same forwarder.
    const forward = (name: string, port: number, publish: string[] = []) =>
      docker(
        "run",
        "-d",
        ...testLabelArgs(),
        "--name",
        name,
        "--network",
        network,
        ...publish,
        "-e",
        `VAULT=${vaultName}`,
        "-e",
        `PORT=${port}`,
        "--entrypoint",
        "node",
        input.image,
        "-e",
        `const net = require("node:net")
const port = Number(process.env.PORT)
net.createServer((client) => {
  const vault = net.connect(port, process.env.VAULT)
  client.pipe(vault).pipe(client)
  vault.on("error", () => client.destroy())
  client.on("error", () => vault.destroy())
}).listen(port, "0.0.0.0")`,
      )
    // The API forwarder holds a host port that Docker selects, for the life
    // of the fixture. A replaced Agent Vault answers at the same address, and
    // nothing binds a host port again.
    await forward(apiForwarderName, 14321, ["-p", "127.0.0.1::14321"])
    const address = `http://127.0.0.1:${await publishedPort(apiForwarderName, 14321)}`
    const startVault = async () => {
      await dockerRunWithFiles(
        vaultName,
        [
          "--network",
          network,
          // Random at each start, as the deployment makes it: a new
          // instance keeps no data and has a new CA.
          "-e",
          `AGENT_VAULT_MASTER_PASSWORD=${randomBytes(16).toString("hex")}`,
          ...envArgs(rateLimitEnv(input.stockAuthGateWindow)),
          "-e",
          "SSL_CERT_DIR=/etc/ssl/certs:/extra-ca",
          "-e",
          "AGENT_VAULT_TELEMETRY=false",
          "-e",
          `AGENT_VAULT_NETWORK_ALLOWLIST=${upstreamIp}`,
          contractImage("agentVault"),
          // Fixed ports, for the forwarder.
          "server",
          "--host",
          "0.0.0.0",
          "--port",
          "14321",
          "--mitm-port",
          "14322",
        ],
        [{ directory: extraCaDirectory, target: "/extra-ca" }],
      )
      const deadline = Date.now() + 60_000
      for (;;) {
        const healthy = await fetch(`${address}/health`)
          .then((response) => response.ok)
          .catch(() => false)
        if (healthy) break
        if (Date.now() > deadline)
          throw new Error("Agent Vault did not become healthy")
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
    }
    await startVault()
    if (input.closed) {
      await docker("network", "create", "--internal", closedNetwork)
      // Only the proxy port: the closed network does not reach the API.
      await forward(forwarderName, 14322)
      await docker("network", "connect", closedNetwork, forwarderName)
    }
    const sandboxNetwork = input.closed ? closedNetwork : network
    const proxyHost = await ipOn(
      input.closed ? forwarderName : vaultName,
      sandboxNetwork,
    )
    return await fn({
      access: {
        address,
        proxyHost,
        ownerPassword: async () => ownerPassword,
      },
      network,
      sandboxNetwork,
      upstream: "upstream.ctxpipe.test",
      backend: "backend.ctxpipe.test",
      gitToken,
      agentVaultName: vaultName,
      startSandbox: async (env) => {
        const name = `ctxpipe-av-sandbox-${randomUUID().slice(0, 8)}`
        const args = ["run", "-d", "--name", name, ...testLabelArgs()]
        args.push("--network", sandboxNetwork)
        for (const [key, value] of Object.entries(env))
          args.push("-e", `${key}=${value}`)
        await docker(...args, input.image, "sleep", "infinity")
        return {
          process: {
            exec: async (command) => {
              try {
                const { stdout, stderr } = await exec(
                  "docker",
                  ["exec", name, "sh", "-c", command],
                  { timeout: 180_000 },
                )
                return { exitCode: 0, stdout, stderr }
              } catch (error) {
                const failed = error as {
                  code?: number
                  stdout?: string
                  stderr?: string
                }
                return {
                  exitCode: typeof failed.code === "number" ? failed.code : 1,
                  stdout: failed.stdout ?? "",
                  stderr: failed.stderr ?? "",
                }
              }
            },
          },
          remove: async () => {
            await docker("rm", "-f", "-v", name).catch(() => "")
          },
        }
      },
      sandbox: async (env, script) => {
        const args = [
          "run",
          "--rm",
          ...testLabelArgs(),
          "--network",
          sandboxNetwork,
        ]
        for (const [key, value] of Object.entries(env))
          args.push("-e", `${key}=${value}`)
        args.push(input.image, "sh", "-c", script)
        try {
          const { stdout, stderr } = await exec("docker", args, {
            timeout: 120_000,
          })
          return { exitCode: 0, stdout, stderr }
        } catch (error) {
          const failed = error as {
            code?: number
            stdout?: string
            stderr?: string
          }
          return {
            exitCode: typeof failed.code === "number" ? failed.code : 1,
            stdout: failed.stdout ?? "",
            stderr: failed.stderr ?? "",
          }
        }
      },
      stopAgentVault: async () => {
        await docker("stop", "-t", "1", vaultName)
      },
      replaceAgentVault: async () => {
        await docker("rm", "-f", "-v", vaultName)
        await startVault()
      },
    })
  } finally {
    await docker(
      "rm",
      "-f",
      "-v",
      vaultName,
      upstreamName,
      forwarderName,
      apiForwarderName,
    ).catch(() => "")
    await docker("network", "rm", network).catch(() => "")
    if (input.closed)
      await docker("network", "rm", closedNetwork).catch(() => "")
    await rm(tls, { recursive: true, force: true })
  }
}

/** The host port that Docker published for `port` of `container`. */
async function publishedPort(container: string, port: number) {
  return (await docker("port", container, `${port}/tcp`))
    .split("\n")[0]
    ?.split(":")
    .pop()
}

/**
 * A real Agent Vault for chat tests on the local Docker daemon, as host dev
 * runs it: sandboxes reach its proxy at `host.docker.internal`, and it dials
 * the test backend there. It sets what the backend reads; `stop` restores
 * it. `extraCa` is a CA file the proxy trusts (a test Git server's). Join a
 * test network with `docker network connect <network> <name>`.
 */
export async function startTestAgentVaultEnv(
  options: { extraCa?: string } = {},
): Promise<{ name: string; stop: () => Promise<void> }> {
  const name = `ctxpipe-test-agent-vault-${randomUUID().slice(0, 8)}`
  const ownerPassword = randomBytes(16).toString("hex")
  const keys = ["AGENT_VAULT_ADDR", "AGENT_VAULT_OWNER_PASSWORD"]
  const previous = Object.fromEntries(
    keys.map((key) => [key, process.env[key]]),
  )
  const stop = async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await docker("rm", "-f", "-v", name).catch(() => "")
  }
  try {
    const extraCaDirectory = options.extraCa
      ? await mkdtemp(join(tmpdir(), "ctxpipe-av-extra-ca-"))
      : undefined
    if (options.extraCa && extraCaDirectory)
      await copyFile(options.extraCa, join(extraCaDirectory, "ca.crt"))
    if (extraCaDirectory) await chmod(extraCaDirectory, 0o755)
    // Agent Vault reports the port that its proxy listens on, and sandboxes
    // dial that port on their Docker host: the host port and the container
    // port are one number. Agent Vault cannot report another port, so Docker
    // cannot select it. Another process can hold the port that we select:
    // then select a new one.
    for (let attempt = 1; ; attempt++) {
      // Below the ephemeral ranges of Linux and macOS, where Docker and the
      // kernel select ports.
      const proxyPort = 20_000 + Math.floor(Math.random() * 10_000)
      try {
        await dockerRunWithFiles(
          name,
          [
            "--add-host",
            "host.docker.internal:host-gateway",
            "-p",
            "127.0.0.1::14321",
            "-p",
            `${proxyPort}:${proxyPort}`,
            "-e",
            `AGENT_VAULT_MASTER_PASSWORD=${randomBytes(16).toString("hex")}`,
            ...envArgs(AGENT_VAULT_RATE_LIMIT_ENV),
            "-e",
            "AGENT_VAULT_TELEMETRY=false",
            // Test only: the Docker host (the test backend) and test networks.
            "-e",
            "AGENT_VAULT_NETWORK_ALLOWLIST=172.16.0.0/12,192.168.0.0/16",
            ...(options.extraCa
              ? ["-e", "SSL_CERT_DIR=/etc/ssl/certs:/extra-ca"]
              : []),
            contractImage("agentVault"),
            "server",
            "--host",
            "0.0.0.0",
            "--port",
            "14321",
            "--mitm-port",
            String(proxyPort),
          ],
          extraCaDirectory
            ? [{ directory: extraCaDirectory, target: "/extra-ca" }]
            : [],
        )
        break
      } catch (error) {
        const portTaken = /address already in use|port is already allocated/i
        if (attempt === 5 || !portTaken.test(String(error))) throw error
        await docker("rm", "-f", "-v", name)
      }
    }
    if (extraCaDirectory) await rm(extraCaDirectory, { recursive: true })
    const address = `http://127.0.0.1:${await publishedPort(name, 14321)}`
    const deadline = Date.now() + 60_000
    while (
      !(await fetch(`${address}/health`)
        .then((response) => response.ok)
        .catch(() => false))
    ) {
      if (Date.now() > deadline)
        throw new Error("Agent Vault did not become healthy")
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    process.env.AGENT_VAULT_ADDR = address
    process.env.AGENT_VAULT_OWNER_PASSWORD = ownerPassword
    return { name, stop }
  } catch (error) {
    await stop()
    throw error
  }
}

export async function withTestAgentVaultEnv<T>(
  options: { extraCa?: string },
  fn: () => Promise<T>,
): Promise<T> {
  const agentVault = await startTestAgentVaultEnv(options)
  try {
    return await fn()
  } finally {
    await agentVault.stop()
  }
}
