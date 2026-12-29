import { afterAll, beforeAll, beforeEach, expect, it } from "vitest"

import { useMswServer } from "../../../test/msw.js"
import { parseEnv } from "../../config/env.js"
import { initDb } from "../../db/client.js"
import { runVaultName } from "../../domain/workspaces/agent-vault.js"
import { refreshIngestSandboxEgress } from "../../domain/workspaces/ingest-sandbox-egress.js"
import {
  getBitbucketConnection,
  getBitbucketConnectionConfig,
  saveBitbucketConnection,
} from "../../models/bitbucket-connector.js"
import { replaceWorkspaceSourceRows } from "../../models/workspace-sources.js"
import { agentVaultServices } from "../../test/agent-vault-services.js"
import { bitbucketApi } from "../../test/bitbucket-api.js"
import { githubCoverage } from "../../test/github-coverage.js"
import { seedSourcesOrg } from "../../test/workspace-sources-fixture.js"
import { plainGitReadCredential } from "../git/plain-git-credential.js"
import {
  checkedPlainGitRemote,
  usePlainGitNetwork,
} from "../git/plain-git-remote.js"

/*
 * One organization never reads with the Bitbucket token of another one
 * (ADR-095), on a real Postgres with row-level security. The approval rules are
 * those of each host with a connector: see the test of gitlab.com.
 */
const { fake, handlers } = bitbucketApi()
const vaultAddress = "http://agent-vault-bitbucket.test"
const vault = agentVaultServices(vaultAddress)
useMswServer(...githubCoverage().handlers, ...vault.handlers, ...handlers)

type Org = Awaited<ReturnType<typeof seedSourcesOrg>>
let alpha: Org
let beta: Org
let restoreNetwork: () => void
const url = "https://bitbucket.org/shared/lib"

const connect = (org: Org, accessToken: string) =>
  saveBitbucketConnection({
    orgId: org.orgId,
    env: parseEnv(process.env),
    accessToken,
    repository: "shared/lib",
    requests: 0,
  })

async function selectRepositories(org: Org, names: string[]) {
  const workspaceId = await org.addWorkspace(`bb-${crypto.randomUUID()}`)
  await org.coverWorkspaceRepository(workspaceId)
  await replaceWorkspaceSourceRows({
    orgId: org.orgId,
    workspaceId,
    revision: "a".repeat(40),
    rows: names.map((name) => ({
      sourceKey: `sources/git/bitbucket.org/${name.replace("/", "-")}.md`,
      provider: "git",
      connectionId: null,
      scope: { url: `https://bitbucket.org/${name}` },
      status: "ok",
      statusDetail: null,
    })),
  })
}

beforeAll(async () => {
  restoreNetwork = usePlainGitNetwork({
    lookup: async () => [{ address: "104.192.142.24" }],
  })
  alpha = await seedSourcesOrg("bitbucket_alpha")
  beta = await seedSourcesOrg("bitbucket_beta")
  for (const org of [alpha, beta])
    await selectRepositories(org, ["shared/lib", "globex/api"])
  await connect(alpha, "token-alpha")
  await connect(beta, "token-beta")
})
beforeEach(() => {
  fake.tokens = new Map([
    ["token-alpha", ["shared/lib", "acme/payroll"]],
    ["token-beta", ["shared/lib", "globex/api"]],
  ])
  fake.received.length = 0
})
afterAll(async () => {
  restoreNetwork?.()
  for (const org of [alpha, beta]) {
    initDb(process.env.DATABASE_URL ?? "")
    await org?.cleanup()
  }
})

it("gives each organization only its own token, with the user name of Bitbucket", async () => {
  for (const [org, token] of [
    [alpha, "token-alpha"],
    [beta, "token-beta"],
  ] as const) {
    fake.received.length = 0
    expect(await checkedPlainGitRemote({ orgId: org.orgId, url })).toEqual({
      url,
      http: expect.any(Boolean),
      credential: { username: "x-token-auth", token },
    })
    expect(fake.received).toEqual([token])
  }
})

it("gives no token for a repository that only another organization reads, or that no merged source names", async () => {
  expect(
    await plainGitReadCredential({
      orgId: alpha.orgId,
      url: "https://bitbucket.org/globex/api",
    }),
  ).toBeUndefined()
  expect(new Set(fake.received)).toEqual(new Set(["token-alpha"]))
  fake.received.length = 0
  expect(
    await plainGitReadCredential({
      orgId: alpha.orgId,
      url: "https://bitbucket.org/acme/payroll",
    }),
  ).toBeUndefined()
  expect(fake.received).toEqual([])
})

it.each([
  "http://bitbucket.org/shared/lib",
  "https://bitbucket.org:8443/shared/lib",
  "https://bitbucket.org.example.org/shared/lib",
  "https://bitbucket.org./shared/lib",
  "https://bitbucket.org@example.org/shared/lib",
  "https://someone@bitbucket.org/shared/lib",
  "https://someone:secret@bitbucket.org/shared/lib",
  "https://www.bitbucket.org/shared/lib",
  "ssh://git@bitbucket.org/shared/lib",
  "https://gitlab.com/shared/lib",
])("sends no token for %s", async (other) => {
  expect(
    await plainGitReadCredential({ orgId: alpha.orgId, url: other }),
  ).toBeUndefined()
  expect(fake.received).toEqual([])
})

it("reads the host in each case, and gives git the URL in lower case", async () => {
  const upper = "https://BitBucket.ORG/shared/lib"
  expect(
    await checkedPlainGitRemote({ orgId: alpha.orgId, url: upper }),
  ).toMatchObject({ url, credential: { token: "token-alpha" } })
})

it.each([
  "https://someone@bitbucket.org/shared/lib",
  "https://bitbucket.org./shared/lib",
  "https://bitbucket.org\\@example.org/shared/lib",
  "https://bitbucket.org/shared/lib?to=example.org",
])("refuses to read %s before it looks for a token", async (other) => {
  await expect(
    checkedPlainGitRemote({ orgId: alpha.orgId, url: other }),
  ).rejects.toThrow("plain git URL")
  expect(fake.received).toEqual([])
})

it("does not read the connection of one organization for another one", async () => {
  const id = (await connect(beta, "token-beta-two")) ?? ""
  expect(
    await getBitbucketConnection(alpha.orgId, id, parseEnv(process.env)),
  ).toBeUndefined()
  // A reconnect of another organization changes nothing.
  expect(
    await saveBitbucketConnection({
      orgId: alpha.orgId,
      env: parseEnv(process.env),
      connectionId: id,
      accessToken: "token-alpha",
      repository: "shared/lib",
      requests: 0,
    }),
  ).toBeUndefined()
})

it("puts the token in the vault of the shard only while the shard fetches its source", async () => {
  const refresh = async (fetchSource: boolean) => {
    const runKey = `ingest:${crypto.randomUUID()}:0`
    await refreshIngestSandboxEgress({
      orgId: alpha.orgId,
      runId: "run_bitbucket",
      shard: 0,
      runKey,
      fetchSource,
      access: { address: vaultAddress, ownerPassword: async () => "owner" },
      egress: {
        repositories: [{ kind: "git", url }],
        modelProxyUrl: "https://app.example.test/acme/openai/v1",
        capability: "cap",
        bridge: { url: "https://app.example.test/bridge", token: "b" },
      },
    })
    const name = runVaultName(runKey)
    return {
      hosts: vault.writes
        .filter((write) => write.vault === name)
        .flatMap((write) => write.hosts)
        .filter((host) => host.startsWith("bitbucket.org")),
      credentials: (vault.credentials.get(name) ?? []).filter((value) =>
        value.startsWith("Basic "),
      ),
    }
  }
  const basic = `Basic ${Buffer.from("x-token-auth:token-alpha").toString("base64")}`
  expect(await refresh(true)).toEqual({
    hosts: [
      "bitbucket.org:443/shared/lib/info/refs",
      "bitbucket.org:443/shared/lib/git-upload-pack",
    ],
    credentials: [basic, basic],
  })
  expect(await refresh(false)).toEqual({ hosts: [], credentials: [] })
})

it("marks a connection revoked when its token ended, and uses it no more", async () => {
  fake.tokens.delete("token-alpha")
  const read = () => plainGitReadCredential({ orgId: alpha.orgId, url })
  expect(await read()).toBeUndefined()
  fake.received.length = 0
  expect(await read()).toBeUndefined()
  expect(fake.received).toEqual([])
  const id = (await connect(alpha, "token-new")) ?? ""
  expect(await getBitbucketConnectionConfig(alpha.orgId, id)).toMatchObject({
    status: "installed",
  })
})
