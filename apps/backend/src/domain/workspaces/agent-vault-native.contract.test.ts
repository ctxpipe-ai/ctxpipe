import { execFile } from "node:child_process"
import { promisify } from "node:util"

import { describe, expect, it } from "vitest"

import { withAgentVault } from "../../test/agent-vault-fixture.js"
import {
  retryAfterProbeCommand,
  runIngestFetch,
} from "../ingestion/ingest-shard-ops.js"
import {
  AgentVaultUnavailableError,
  agentVaultAccess,
  openRunVault,
  sweepRunVaults,
  writeProxyCaCommand,
} from "./agent-vault.js"
import { workspaceChatDockerImage } from "./chat-runtime.js"
import { ingestCredentialRules } from "./ingest-sandbox-egress.js"
import {
  bearerUrlRule,
  githubFetchCredentialRules,
  type SandboxCredentialRule,
} from "./sandbox-credential-rules.js"
import { WORKSPACE_CHAT_CREDENTIAL_PLACEHOLDER as PLACEHOLDER } from "./workspace-chat-opencode-contract.js"

const image = workspaceChatDockerImage()

function sectionsOf(stdout: string): Record<string, string> {
  return Object.fromEntries(
    stdout
      .split("== ")
      .filter(Boolean)
      .map((section) => {
        const [name, ...rest] = section.split("\n")
        return [name, rest.join("\n").trim()]
      }),
  )
}

describe("Agent Vault adds sandbox credentials in flight", () => {
  it(
    "keeps every credential out of the sandbox while Git, HTTP and gh calls get them",
    { timeout: 240_000 },
    async () => {
      await withAgentVault({ image }, async (fixture) => {
        const modelToken = "model-capability-secret"
        const ghToken = "ghs_cli_secret"
        const upstream = fixture.upstream
        const basic = `Basic ${Buffer.from(`x-access-token:${fixture.gitToken}`).toString("base64")}`
        const rules: SandboxCredentialRule[] = [
          bearerUrlRule(
            "model-proxy-chat",
            `http://${upstream}:8080/echo/model/v1/chat/completions`,
            modelToken,
          ),
          // A Git host and a GitHub API host, as `githubCredentialRules`
          // writes them for github.com and api.github.com.
          {
            name: "git",
            host: `${upstream}:8080`,
            path: "/git/repo.git/info/refs",
            authorization: basic,
          },
          {
            name: "git-upload",
            host: `${upstream}:8080`,
            path: "/git/repo.git/git-upload-pack",
            authorization: basic,
          },
          {
            name: "git-receive",
            host: `${upstream}:8080`,
            path: "/git/repo.git/git-receive-pack",
            authorization: basic,
          },
          {
            name: "github-api",
            host: `${upstream}:443`,
            authorization: `Bearer ${ghToken}`,
          },
        ]
        const vault = await openRunVault({
          access: fixture.access,
          runKey: `test:${crypto.randomUUID()}`,
          ttlSeconds: 600,
          rules,
        })
        try {
          const base = `http://${upstream}:8080`
          const result = await fixture.sandbox(
            { ...vault.env, GH_ENTERPRISE_TOKEN: PLACEHOLDER },
            `set -e
${writeProxyCaCommand(vault.caPem)}
echo "== curl"
curl -sS -H "Authorization: Bearer ${PLACEHOLDER}" ${base}/echo/model/v1/chat/completions
echo
echo "== dotdot"
curl -sS --path-as-is -H "Authorization: Bearer ${PLACEHOLDER}" ${base}/echo/model/v1/chat/completions/../../other
echo
echo "== git"
git clone -q ${base}/git/repo.git /tmp/clone
cd /tmp/clone
git -c user.name=t -c user.email=t@t commit -q --allow-empty -m change
git push -q origin HEAD:refs/heads/ctxpipe/chat/test
git fetch -q origin
git ls-remote origin
echo "== gh"
GH_HOST=${upstream} gh api /user
echo
echo "== node"
node --no-warnings -e 'fetch("https://${upstream}/node").then(r => console.log(r.status))'
echo "== manage"
curl -sS -o /dev/null -w "%{http_code}" http://${fixture.agentVaultName}:14321/health || true
echo
curl -sS -o /dev/null -w "%{http_code}" http://127.0.0.1:14321/health || true
echo
echo "== leak"
cat /proc/*/environ 2>/dev/null | tr '\\0' '\\n' > /tmp/environ
env >> /tmp/environ
cat /tmp/clone/.git/config >> /tmp/environ
git config --list --show-origin >> /tmp/environ 2>/dev/null || true
grep -c -e "${modelToken}" -e "${fixture.gitToken}" -e "${ghToken}" /tmp/environ || true
`,
          )
          expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0)
          const sections = sectionsOf(result.stdout)
          const curl = JSON.parse(sections.curl ?? "{}")
          expect(curl.headers.authorization).toBe(`Bearer ${modelToken}`)
          // An exact rule: a `..` path keeps the sandbox's own header.
          const dotdot = JSON.parse(sections.dotdot ?? "{}")
          expect(dotdot.headers.authorization).toBe(`Bearer ${PLACEHOLDER}`)
          expect(sections.git).toContain("refs/heads/ctxpipe/chat/test")
          // gh sends `Authorization: token <placeholder>`; the proxy replaces it.
          const gh = JSON.parse(sections.gh ?? "{}")
          expect(gh.url).toBe("/api/v3/user")
          expect(gh.headers.authorization).toBe(`Bearer ${ghToken}`)
          // TLS through the proxy: Node trusts the proxy CA.
          expect(sections.node).toBe("200")
          // The proxy never reaches Agent Vault's own management API.
          expect(sections.manage?.split("\n")).not.toContain("200")
          expect(sections.leak).toBe("0")
        } finally {
          await vault.close()
        }
        // The session ends with the run's vault.
        const after = await fixture.sandbox(
          vault.env,
          `${writeProxyCaCommand(vault.caPem)}
curl -sS -o /dev/null -w "%{http_code}" http://${upstream}:8080/echo/model/x`,
        )
        expect(after.stdout).not.toBe("200")
      })
    },
  )

  it(
    "reaches a public site through the proxy",
    { timeout: 120_000 },
    async () => {
      // The one public host in these tests: it proves that hosts with no rule
      // are forwarded, so agents keep open internet access.
      await withAgentVault({ image }, async (fixture) => {
        const vault = await openRunVault({
          access: fixture.access,
          runKey: `test:${crypto.randomUUID()}`,
          ttlSeconds: 600,
          rules: [],
        })
        try {
          const result = await fixture.sandbox(
            vault.env,
            `${writeProxyCaCommand(vault.caPem)}
curl -sS -o /dev/null -w "%{http_code}" https://example.com/`,
          )
          expect(result.stdout).toBe("200")
        } finally {
          await vault.close()
        }
      })
    },
  )

  it(
    "a closed vault forwards only its rules: the model proxy, the tool bridge and Git fetch; pushes, other hosts and paths, and its own API fail",
    { timeout: 240_000 },
    async () => {
      // The sandbox network is internal and reaches only the proxy port, as
      // the DinD and AWS hosts force with iptables.
      await withAgentVault({ image, closed: true }, async (fixture) => {
        const upstream = fixture.upstream
        const base = `http://${upstream}:8080`
        const rules: SandboxCredentialRule[] = [
          bearerUrlRule(
            "model-proxy-chat",
            `${base}/echo/model/v1/chat/completions`,
            "model-capability",
          ),
          bearerUrlRule("tool-bridge", `${base}/echo/bridge`, "bridge-token"),
          // The test Git server takes pushes with this token: only the vault
          // can refuse them.
          ...githubFetchCredentialRules(
            fixture.gitToken,
            ["git/repo"],
            `${upstream}:8080`,
          ),
          // The real github.com, with a token GitHub refuses: GitHub (not
          // Agent Vault) answers a fetch.
          ...githubFetchCredentialRules("ghs_not_a_real_token", [
            "octocat/hello-world",
          ]),
        ]
        const vault = await openRunVault({
          access: fixture.access,
          runKey: `test:${crypto.randomUUID()}`,
          ttlSeconds: 600,
          rules,
          unmatchedHosts: "deny",
        })
        try {
          const proxy = new URL(vault.env.HTTPS_PROXY ?? "")
          const sessionTokens = [proxy.username, proxy.password]
            .map(decodeURIComponent)
            .filter(Boolean)
          expect(sessionTokens.length).toBeGreaterThan(0)
          const settings = `/v1/vaults/${vault.name}/settings`
          const code = (args: string) =>
            `curl -sS -m 20 -o /dev/null -w "%{http_code}" ${args} 2>/dev/null || true`
          const result = await fixture.sandbox(
            vault.env,
            `${writeProxyCaCommand(vault.caPem)}
echo "== model"
curl -sS -m 20 ${base}/echo/model/v1/chat/completions
echo
echo "== bridge"
curl -sS -m 20 ${base}/echo/bridge
echo
echo "== git"
git clone -q ${base}/git/repo.git /tmp/clone 2>&1 && git -C /tmp/clone log --format=%s
echo "== push"
cd /tmp/clone && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m change
git push origin HEAD:refs/ctxpipe/ingest/test 2>&1 && echo PUSHED || echo REFUSED
cd /
echo "== github-fetch"
# 502 means the vault could not reach github.com: an outside outage. Retry.
for attempt in 1 2 3 4; do
  c=$(${code("https://github.com/octocat/hello-world.git/info/refs?service=git-upload-pack")})
  [ "$c" != 502 ] && break
  sleep 5
done
printf %s "$c"
echo
echo "== github-push"
${code("-X POST https://github.com/octocat/hello-world.git/git-receive-pack")}
echo
echo "== github-api"
${code("https://api.github.com/user")}
echo
echo "== github-api-write"
${code("-X POST https://api.github.com/repos/octocat/hello-world/git/refs")}
echo
echo "== example"
${code("https://example.com/")}
echo
echo "== example-http"
${code("http://example.com/")}
echo
echo "== other-path"
${code(`${base}/echo/other`)}
echo
echo "== api-via-proxy"
${code(`-X PATCH http://${fixture.agentVaultName}:14321${settings}`)}
echo
echo "== api-direct"
${code(`--noproxy '*' -X PATCH http://${proxy.hostname}:14321${settings}`)}
echo
echo "== api-on-proxy-port"
${code(`-k --noproxy '*' -X PATCH -H "Authorization: Bearer ${sessionTokens[0]}" -d '{"unmatched_host_policy":"passthrough"}' https://${proxy.hostname}:${proxy.port}${settings}`)}
echo
echo "== direct"
${code("--noproxy '*' https://example.com/")}
echo
echo "== direct-ip"
${code("--noproxy '*' http://1.1.1.1/")}
`,
          )
          expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0)
          const sections = sectionsOf(result.stdout)
          const output = `${result.stdout}\n${result.stderr}`
          expect(
            JSON.parse(sections.model ?? "{}").headers?.authorization,
            output,
          ).toBe("Bearer model-capability")
          expect(
            JSON.parse(sections.bridge ?? "{}").headers?.authorization,
            output,
          ).toBe("Bearer bridge-token")
          expect(sections.git, output).toBe("seed")
          // The vault refuses the push; the Git server would take it.
          expect(sections.push, output).toContain("403")
          expect(sections.push, output).toContain("REFUSED")
          // GitHub refuses the fake token: proof that the request got there.
          expect(sections["github-fetch"], output).toBe("401")
          // Hosts and paths with no rule: Agent Vault refuses them.
          for (const name of [
            "github-push",
            "github-api",
            "github-api-write",
            "example",
            "example-http",
            "other-path",
            "api-via-proxy",
          ])
            expect(sections[name], `${name}\n${output}`).toBe("403")
          // The API port is not open to the sandbox, and the proxy port does
          // not serve the API.
          expect(sections["api-direct"], output).toBe("000")
          expect(sections["api-on-proxy-port"], output).not.toMatch(/^2/)
          // No way around the proxy: no route and no DNS.
          for (const name of ["direct", "direct-ip"])
            expect(sections[name], `${name}\n${output}`).toBe("000")

          // The session token cannot change its own vault, even where the
          // API is open (here, from the test host).
          for (const token of sessionTokens) {
            for (const [method, path, body] of [
              ["PATCH", settings, { unmatched_host_policy: "passthrough" }],
              ["PUT", `/v1/vaults/${vault.name}/services`, { services: [] }],
            ] as const) {
              const response = await fetch(`${fixture.access.address}${path}`, {
                method,
                headers: {
                  authorization: `Bearer ${token}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify(body),
              })
              expect([401, 403], `${method} ${path}`).toContain(response.status)
            }
          }
          const still = await fixture.sandbox(
            vault.env,
            `${writeProxyCaCommand(vault.caPem)}
${code("https://example.com/")}`,
          )
          expect(still.stdout).toBe("403")
        } finally {
          await vault.close()
        }
      })
    },
  )

  it(
    "Node fetch reaches a plain-HTTP host with a rule through a closed vault; other hosts and paths stay closed",
    { timeout: 180_000 },
    async () => {
      // Node's fetch tunnels each URL through the proxy, and Agent Vault
      // closes a tunnel that carries plain HTTP. The model proxy and the tool
      // bridge are plain HTTP on Docker hosts. OpenCode (Bun) sends them in
      // absolute form; the image makes Node do the same for skill scripts.
      await withAgentVault({ image, closed: true }, async (fixture) => {
        const base = `http://${fixture.upstream}:8080`
        const vault = await openRunVault({
          access: fixture.access,
          runKey: `test:${crypto.randomUUID()}`,
          ttlSeconds: 600,
          rules: [
            bearerUrlRule("tool-bridge", `${base}/echo/bridge`, "bridge-token"),
          ],
          unmatchedHosts: "deny",
        })
        try {
          const fetchStatus = (url: string, body = false) =>
            `node -e 'fetch("${url}").then(async r => console.log(r.status${body ? ", await r.text()" : ""}), e => console.log("ERR", e.cause?.message ?? e.message))'`
          const result = await fixture.sandbox(
            vault.env,
            `${writeProxyCaCommand(vault.caPem)}
echo "== allowed"
${fetchStatus(`${base}/echo/bridge`, true)}
echo "== other-path"
${fetchStatus(`${base}/echo/other`)}
echo "== other-host"
${fetchStatus("http://example.com/")}
`,
          )
          const output = `${result.stdout}\n${result.stderr}`
          expect(result.exitCode, output).toBe(0)
          const sections = sectionsOf(result.stdout)
          const [status, ...body] = (sections.allowed ?? "").split(" ")
          expect(status, output).toBe("200")
          expect(
            JSON.parse(body.join(" ") || "{}").headers?.authorization,
            output,
          ).toBe("Bearer bridge-token")
          expect(
            JSON.parse(body.join(" ") || "{}").headers?.["proxy-authorization"],
            output,
          ).toBeUndefined()
          expect(sections["other-path"], output).toBe("403")
          expect(sections["other-host"], output).toBe("403")
        } finally {
          await vault.close()
        }
      })
    },
  )

  it(
    "on AgentCore, a host that a customer names reaches only port 443, also when its DNS points at the backend at connect time; the callback rules still work (CTX-1287)",
    { timeout: 240_000 },
    async () => {
      // The upstream's address is in Agent Vault's network allowlist, as the
      // backend's subnets are on AWS. It has two names: `backend` is the
      // backend's callback name, and `upstream` is a plain git host whose
      // DNS a customer controls. At write time, the customer's DNS answers
      // with a public address; when Agent Vault connects, the name resolves
      // to the backend (DNS rebinding). The backend listens on 8080.
      await withAgentVault({ image, closed: true }, async (fixture) => {
        const { upstream, backend } = fixture
        const env = {
          AGENT_VAULT_ADDR: fixture.access.address,
          SANDBOX_PROVIDER: "agentcore",
          SANDBOX_CALLBACK_HOST: backend,
        }
        const fromEnv = agentVaultAccess(env)
        if (!fromEnv?.agentCore) throw new Error("No AgentCore access")
        const access = {
          ...fixture.access,
          agentCore: {
            ...fromEnv.agentCore,
            lookup: async () => ["93.184.215.14"],
          },
        }
        const callback = `http://${backend}:8080`
        const rules = ingestCredentialRules(
          {
            repositories: [
              { kind: "git", host: upstream, path: "/public/repo.git" },
            ],
            modelProxyUrl: `${callback}/echo/model/v1`,
            capability: "model-capability",
            bridge: { url: `${callback}/echo/bridge`, token: "bridge-token" },
          },
          [],
          { fetchSource: true },
        )
        const vault = await openRunVault({
          access,
          runKey: `test:${crypto.randomUUID()}`,
          ttlSeconds: 600,
          rules,
          unmatchedHosts: "deny",
        })
        // Outside AgentCore, a rule with no port matches each port: the
        // same host then reaches the backend's port.
        const unpinned = await openRunVault({
          access: fixture.access,
          runKey: `test:${crypto.randomUUID()}`,
          ttlSeconds: 600,
          rules: [
            { name: "unpinned", host: upstream, authorization: "Bearer x" },
          ],
          unmatchedHosts: "deny",
        })
        try {
          const code = (url: string) =>
            `curl -sS -m 20 -o /dev/null -w "%{http_code}" ${url} 2>/dev/null || true`
          const result = await fixture.sandbox(
            vault.env,
            `${writeProxyCaCommand(vault.caPem)}
echo "== plain-fetch"
git ls-remote https://${upstream}/public/repo.git refs/heads/main 2>&1 | cut -f2
echo "== backend-port-http"
${code(`http://${upstream}:8080/public/repo.git/info/refs?service=git-upload-pack`)}
echo
echo "== backend-port-https"
${code(`https://${upstream}:8080/public/repo.git/info/refs?service=git-upload-pack`)}
echo
echo "== backend-port-echo"
${code(`http://${upstream}:8080/echo/model/v1/chat/completions`)}
echo
echo "== model"
curl -sS -m 20 -X POST ${callback}/echo/model/v1/chat/completions
echo
echo "== bridge"
curl -sS -m 20 ${callback}/echo/bridge
echo
`,
          )
          const output = `${result.stdout}\n${result.stderr}`
          expect(result.exitCode, output).toBe(0)
          const sections = sectionsOf(result.stdout)
          expect(sections["plain-fetch"], output).toBe("refs/heads/main")
          for (const name of [
            "backend-port-http",
            "backend-port-https",
            "backend-port-echo",
          ])
            expect(sections[name], `${name}\n${output}`).toBe("403")
          expect(
            JSON.parse(sections.model ?? "{}").headers?.authorization,
            output,
          ).toBe("Bearer model-capability")
          expect(
            JSON.parse(sections.bridge ?? "{}").headers?.authorization,
            output,
          ).toBe("Bearer bridge-token")

          const gap = await fixture.sandbox(
            unpinned.env,
            `${writeProxyCaCommand(unpinned.caPem)}
${code(`http://${upstream}:8080/echo/model/v1/chat/completions`)}`,
          )
          expect(gap.stdout, `${gap.stdout}\n${gap.stderr}`).toBe("200")
        } finally {
          await vault.close()
          await unpinned.close()
        }
      })
    },
  )

  it(
    "sweeps run vaults a turn end left, and fails closed when Agent Vault is down or has another owner",
    { timeout: 180_000 },
    async () => {
      await withAgentVault({ image }, async (fixture) => {
        const vault = await openRunVault({
          access: fixture.access,
          runKey: `test:${crypto.randomUUID()}`,
          ttlSeconds: 600,
          rules: [],
        })
        expect(await sweepRunVaults(fixture.access, 60_000)).toBe(0)
        expect(await sweepRunVaults(fixture.access, 0)).toBe(1)
        const swept = await fixture.sandbox(
          vault.env,
          `${writeProxyCaCommand(vault.caPem)}
curl -sS -o /dev/null -w "%{http_code}" http://${fixture.upstream}:8080/echo/x`,
        )
        expect(swept.stdout).not.toBe("200")

        // The instance has an owner: a wrong password never registers.
        await expect(
          openRunVault({
            access: {
              ...fixture.access,
              // Another name for the same instance, so no cached login applies.
              address: fixture.access.address.replace("127.0.0.1", "localhost"),
              ownerPassword: async () => "not-the-owner-password",
            },
            runKey: `test:${crypto.randomUUID()}`,
            ttlSeconds: 600,
            rules: [],
          }),
        ).rejects.toThrow(/refused the backend's owner password/)

        await fixture.stopAgentVault()
        await expect(
          openRunVault({
            access: fixture.access,
            runKey: `test:${crypto.randomUUID()}`,
            ttlSeconds: 600,
            rules: [],
          }),
        ).rejects.toBeInstanceOf(AgentVaultUnavailableError)
      })
    },
  )

  it(
    "lets many parallel Git fetches from one address through the proxy, because no fetch sends a CONNECT without credentials; while the gate is closed, shard fetches wait for its Retry-After and finish (CTX-1470)",
    { timeout: 240_000 },
    async () => {
      // The stock gate of Agent Vault refuses each CONNECT from an address
      // with 50 proxy-auth failures in 5 minutes (HTTP 429). ctxpipe turns
      // the gate off (agent-vault-limits.ts), but this test keeps it on: a
      // 429 can still come (the global tier), and the fetch must wait it
      // out. One container here is one address: 8 shards fetch 8 times each.
      await withAgentVault(
        { image, closed: true, stockAuthGateWindow: "15s" },
        async (fixture) => {
          const { upstream } = fixture
          const vault = await openRunVault({
            access: fixture.access,
            runKey: `test:${crypto.randomUUID()}`,
            ttlSeconds: 600,
            rules: ingestCredentialRules(
              {
                repositories: [
                  { kind: "git", host: upstream, path: "/public/repo.git" },
                ],
                modelProxyUrl: `http://${upstream}:8080/echo/model/v1`,
                capability: "model-capability",
                bridge: {
                  url: `http://${upstream}:8080/echo/bridge`,
                  token: "t",
                },
              },
              [],
              { fetchSource: true },
            ),
            unmatchedHosts: "deny",
          })
          try {
            const result = await fixture.sandbox(
              vault.env,
              `${writeProxyCaCommand(vault.caPem)}
for shard in 1 2 3 4 5 6 7 8; do
  ( for fetch in 1 2 3 4 5 6 7 8; do
      git ls-remote https://${upstream}/public/repo.git refs/heads/main >/dev/null 2>>/tmp/errors && echo ok || echo failed
    done ) &
done > /tmp/results
wait
echo "== ok"
grep -c '^ok$' /tmp/results || true
echo "== errors"
sort -u /tmp/errors
`,
            )
            const output = `${result.stdout}\n${result.stderr}`
            expect(result.exitCode, output).toBe(0)
            const sections = sectionsOf(result.stdout)
            expect(sections.errors, output).toBe("")
            expect(sections.ok, output).toBe("64")

            // Git's default (`anyauth`) sends each CONNECT first with no
            // credentials, so 50 fetches close the gate of this address. While
            // it is closed, 8 shards fetch with `runIngestFetch`: each waits
            // for the gate's Retry-After (the test window is 15 seconds) and
            // then finishes.
            const url = `https://${upstream}/public/repo.git`
            const shards = await fixture.startSandbox(vault.env)
            try {
              const closed = await shards.process.exec(
                `${writeProxyCaCommand(vault.caPem)}
for fetch in $(seq 1 60); do
  GIT_HTTP_PROXY_AUTHMETHOD=anyauth git ls-remote ${url} refs/heads/main >/dev/null 2>/tmp/error || { grep -o 'response 429' /tmp/error; break; }
done
${retryAfterProbeCommand(url)}`,
              )
              const [gate, retryAfter] = closed.stdout.trim().split("\n")
              const closedOutput = `${closed.stdout}\n${closed.stderr}`
              expect(gate, closedOutput).toBe("response 429")
              expect(Number(retryAfter), closedOutput).toBeGreaterThan(0)
              expect(Number(retryAfter), closedOutput).toBeLessThanOrEqual(15)
              const fetched = await Promise.all(
                Array.from({ length: 8 }, () =>
                  runIngestFetch(shards, {
                    command: `git ls-remote ${url} refs/heads/main`,
                    url,
                  }),
                ),
              )
              for (const out of fetched)
                expect(out).toContain("refs/heads/main")
            } finally {
              await shards.remove()
            }
          } finally {
            await vault.close()
          }
        },
      )
    },
  )
})

describe("the Agent Vault test fixture", () => {
  it(
    "replaces Agent Vault at the same address and binds no host port again, so a busy host port cannot fail the replacement (CTX-2239)",
    { timeout: 180_000 },
    async () => {
      await withAgentVault({ image }, async (fixture) => {
        const published = async () =>
          (
            await promisify(execFile)("docker", [
              "port",
              fixture.agentVaultName,
            ])
          ).stdout.trim()
        // The forwarder holds the host port for the life of the fixture.
        expect(await published()).toBe("")
        await fixture.replaceAgentVault()
        expect(await published()).toBe("")
        const health = await fetch(`${fixture.access.address}/health`)
        expect(health.ok).toBe(true)
      })
    },
  )
})
