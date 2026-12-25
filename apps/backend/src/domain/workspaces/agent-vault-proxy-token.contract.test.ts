import { expect, it } from "vitest"

import {
  PROXY_TOKEN_PREFIX,
  withAgentVault,
} from "../../test/agent-vault-fixture.js"
import { runAsRoot } from "../ingestion/ingest-root.js"
import { ingestErrorFields } from "../ingestion/ingest-telemetry.js"
import {
  deleteRunVault,
  openRunVault,
  sweepRunVaults,
  writeProxyCaCommand,
} from "./agent-vault.js"
import { workspaceChatDockerImage } from "./chat-runtime.js"
import { ingestCredentialRules } from "./ingest-sandbox-egress.js"
import { plainGitFetchRules } from "./sandbox-credential-rules.js"

/*
 * The proxy token of a run vault has no expiry, so a delete must end it: the
 * close of the run, or the sweep when the process of the run stopped before
 * its close. A sandbox that lives on then reaches nothing: the proxy
 * refuses each CONNECT, and Git exits with code 128 (the root command failure
 * of CTX-1515).
 */

type Fixture = Parameters<Parameters<typeof withAgentVault>[1]>[0]

const closed = <T>(fn: (fixture: Fixture) => Promise<T>) =>
  withAgentVault({ image: workspaceChatDockerImage(), closed: true }, fn)

/** The vault of an ingest step that may fetch the repository of the upstream. */
const open = ({ access, upstream }: Fixture) =>
  openRunVault({
    access,
    runKey: `test:${crypto.randomUUID()}`,
    rules: ingestCredentialRules(
      {
        repositories: [
          { kind: "git", url: `https://${upstream}/public/repo.git` },
        ],
        modelProxyUrl: `http://${upstream}:8080/echo/model/v1`,
        capability: "model-capability",
        bridge: { url: `http://${upstream}:8080/echo/bridge`, token: "t" },
      },
      [],
      plainGitFetchRules(`https://${upstream}/public/repo.git`),
    ),
    unmatchedHosts: "deny",
  })

/** A call to the API of the instance as its owner, which the first open registers. */
async function asOwner({ access }: Fixture, method: string, path: string) {
  const call = async (url: string, init: RequestInit) => {
    const response = await fetch(`${access.address}${url}`, init)
    expect(response.ok, `${init.method} ${url}: ${response.status}`).toBe(true)
    return (await response.json()) as {
      token?: string
      agents?: { name: string }[]
    }
  }
  const { token } = await call("/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: "backend@agent-vault.ctxpipe.internal",
      password: await access.ownerPassword(),
    }),
  })
  return call(path, { method, headers: { authorization: `Bearer ${token}` } })
}

it(
  "ends the proxy token at the close, in the sweep after a crash before the close, and when only its vault is gone",
  { timeout: 240_000 },
  async () => {
    await closed(async (fixture) => {
      const agents = async () =>
        ((await asOwner(fixture, "GET", "/v1/agents")).agents ?? []).map(
          ({ name }) => name,
        )
      const ends: [
        string,
        (vault: Awaited<ReturnType<typeof open>>) => Promise<unknown>,
      ][] = [
        ["the close", (vault) => vault.close()],
        [
          "the sweep, when nothing closed the vault",
          async () => {
            expect(await sweepRunVaults(fixture.access, 60_000)).toBe(0)
            expect(await sweepRunVaults(fixture.access, 0)).toBe(1)
          },
        ],
        [
          "the loss of the vault alone",
          (vault) => asOwner(fixture, "DELETE", `/v1/vaults/${vault.name}`),
        ],
      ]
      for (const [name, end] of ends) {
        const vault = await open(fixture)
        // The scan of a Workspace base searches for this prefix.
        expect(new URL(vault.env.HTTPS_PROXY ?? "").username).toMatch(
          new RegExp(`^${PROXY_TOKEN_PREFIX}`),
        )
        const fetchSource = `git ls-remote https://${fixture.upstream}/public/repo.git refs/heads/main`
        const box = await fixture.startSandbox(vault.env)
        try {
          const live = await box.process.exec(
            `${writeProxyCaCommand(vault.caPem)}\n${fetchSource}`,
          )
          expect(live.exitCode, live.stderr).toBe(0)
          expect(await agents()).toEqual([vault.name])

          await end(vault)
          const ended = await box.process.exec(fetchSource)
          expect(ended.exitCode, `${name}: ${ended.stderr}`).toBe(128)
          // Agent Vault does not know the token, or its vault.
          expect(ended.stderr, name).toMatch(/response 40[47]/)
          if (name === "the close") {
            // The step event names the proxy status, not the URL (CTX-1517).
            const failure = await runAsRoot(
              async () => ended,
              fetchSource,
            ).catch((error: unknown) => error)
            expect(ingestErrorFields(failure)).toMatchObject({
              errorKind: "Ingest root command failed (exit 128)",
              errorHead: expect.stringMatching(
                /^(?:CONNECT tunnel failed, response 407|Received HTTP code 407 from proxy after CONNECT)$/,
              ),
            })
          }
        } finally {
          await box.remove()
          // A delete whose vault is gone still deletes the agent.
          await deleteRunVault(fixture.access, vault.name)
        }
        expect(await agents(), name).toEqual([])
      }
    })
  },
)

it(
  "counts the proxy limits for each vault: a run above its rate gets 429, and another run does not",
  { timeout: 180_000 },
  async () => {
    await closed(async (fixture) => {
      const [busy, calm] = [await open(fixture), await open(fixture)]
      // Refused requests count too: no rule names this host.
      const requests = (count: number) => `node -e '
const http = require("node:http")
const proxy = new URL(process.env.HTTP_PROXY)
const agent = new http.Agent({ keepAlive: true, maxSockets: 64 })
const authorization = "Basic " + Buffer.from(decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password)).toString("base64")
const counts = {}
let left = ${count}
const one = () => new Promise((resolve, reject) => http.get({ agent, host: proxy.hostname, port: proxy.port, path: "http://blocked.ctxpipe.test/", headers: { host: "blocked.ctxpipe.test", "proxy-authorization": authorization } }, (answer) => { counts[answer.statusCode] = (counts[answer.statusCode] ?? 0) + 1; answer.resume().on("end", resolve) }).on("error", reject))
Promise.all(Array.from({ length: 64 }, async () => { while (left-- > 0) await one() })).then(() => console.log(JSON.stringify(counts)))
'`
      const [flooder, other] = [
        await fixture.startSandbox(busy.env),
        await fixture.startSandbox(calm.env),
      ]
      try {
        const count = async (box: typeof other, requested: number) => {
          const run = await box.process.exec(requests(requested))
          expect(run.exitCode, run.stderr).toBe(0)
          return JSON.parse(run.stdout) as Record<string, number>
        }
        // Past the burst, the busy run stays at its limit while the calm one runs.
        expect((await count(flooder, 6000))["429"]).toBeGreaterThan(0)
        let flooding = true
        const flood = count(flooder, 20_000).finally(() => {
          flooding = false
        })
        expect(await count(other, 20)).toEqual({ "403": 20 })
        expect(flooding, "the flood ended before the calm run").toBe(true)
        expect((await flood)["429"]).toBeGreaterThan(10_000)
      } finally {
        await flooder.remove()
        await other.remove()
      }
    })
  },
)
