import type { SandboxHandle, SandboxProvider } from "@tanstack/ai-sandbox"
import { eq } from "drizzle-orm"
import { HttpResponse, http } from "msw"
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { useMswServer } from "../../../test/msw.js"
import { parseEnv } from "../../config/env.js"
import {
  closeDb,
  getSystemDb,
  initDb,
  withOrgDbContext,
} from "../../db/client.js"
import { organizations } from "../../db/schema/auth.js"
import { connections } from "../../db/schema/connections.js"
import { generateObjectId } from "../../lib/id.js"
import { sandboxGitTokenStore } from "../../models/sandbox-git-tokens.js"
import {
  type GithubTokenLog,
  githubTokenHandlers,
  insertGithubConnection,
  stubGithubApp,
} from "../../test/ingest-github.js"
import { runVaultName } from "./agent-vault.js"
import {
  ingestCredentialRules,
  ingestGitAccess,
  nitroIngestSandboxProvider,
  refreshIngestSandboxEgress,
} from "./ingest-sandbox-egress.js"

const orgId = generateObjectId("org")
const alpha = generateObjectId("con")
const beta = generateObjectId("con")
const log: GithubTokenLog = { minted: [], revoked: [], mintedPermissions: [] }

const vaultAddress = "http://agent-vault-nitro-ingest.test"
/** Each services write of Agent Vault: the vault and the hosts of its rules. */
const vaultWrites: { vault: string; hosts: string[] }[] = []

useMswServer(
  http.post(`${vaultAddress}/v1/auth/login`, () =>
    HttpResponse.json({ token: "owner-token" }),
  ),
  http.get(`${vaultAddress}/v1/vaults/:name/services`, ({ params }) =>
    HttpResponse.json({ vault: params.name, services: [] }),
  ),
  http.post(`${vaultAddress}/v1/credentials`, () =>
    HttpResponse.json({ set: [] }),
  ),
  http.put(
    `${vaultAddress}/v1/vaults/:name/services`,
    async ({ params, request }) => {
      const body = (await request.json()) as { services: { host: string }[] }
      vaultWrites.push({
        vault: String(params.name),
        hosts: body.services.map((service) => service.host),
      })
      return HttpResponse.json({ vault: params.name, servicesCount: 0 })
    },
  ),
  ...githubTokenHandlers(
    log,
    (installationId) => `ghs_${installationId}`,
    // The beta installation follows the self-host docs without the optional
    // Issues permission.
    (installationId): Record<string, string> => ({
      contents: "write",
      metadata: "read",
      pull_requests: "write",
      ...(installationId === 222 ? {} : { issues: "read" }),
    }),
  ),
)

beforeAll(async () => {
  const url = process.env.DATABASE_URL
  if (!url) throw new Error("DATABASE_URL is required for ingest tokens")
  initDb(url)
  stubGithubApp()
  await getSystemDb().insert(organizations).values({
    id: orgId,
    slug: orgId,
    name: "Ingest egress tokens",
    createdAt: new Date(),
  })
  await insertGithubConnection({
    orgId,
    id: alpha,
    installationId: 111,
    accountSlug: "alpha-owner",
  })
  await insertGithubConnection({
    orgId,
    id: beta,
    installationId: 222,
    accountSlug: "beta-owner",
  })
})

beforeEach(() => {
  log.minted.length = 0
  log.revoked.length = 0
  log.mintedPermissions = []
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  stubGithubApp()
})

afterAll(async () => {
  const store = sandboxGitTokenStore(orgId, parseEnv(process.env))
  for (const row of await store.list("ingest:")) await store.take(row.key)
  await withOrgDbContext(orgId, (db) =>
    db.delete(connections).where(eq(connections.orgId, orgId)),
  )
  await getSystemDb().delete(organizations).where(eq(organizations.id, orgId))
  await closeDb()
})

/** The hosted provider of one shard that reads `alpha-owner/source`. */
describe("ingest GitHub tokens", () => {
  it("mints one token per GitHub connection, each with its own fetch rules", async () => {
    const runId = `run_${crypto.randomUUID()}`
    const git = await ingestGitAccess({
      orgId,
      runId,
      shard: 0,
      repositories: [
        { fullName: "alpha-owner/source", githubConnectionId: alpha },
        { fullName: "beta-owner/context", githubConnectionId: beta },
        { fullName: "alpha-owner/notes", githubConnectionId: alpha },
      ],
    })
    expect(git).toEqual([
      {
        token: "ghs_111",
        repositories: ["alpha-owner/source", "alpha-owner/notes"],
      },
      { token: "ghs_222", repositories: ["beta-owner/context"] },
    ])
    expect(log.minted).toEqual([
      { installationId: 111, repositories: ["notes", "source"] },
      { installationId: 222, repositories: ["context"] },
    ])
    const rules = ingestCredentialRules(
      {
        repositories: [],
        modelProxyUrl: "https://app.example.test/acme/openai/v1",
        capability: "cap",
        bridge: { url: "https://app.example.test/bridge", token: "b" },
      },
      git,
    )
    const basic = (token: string) =>
      `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`
    expect(
      rules.find((rule) => rule.path === "/beta-owner/context.git/info/refs")
        ?.authorization,
    ).toBe(basic("ghs_222"))
    expect(
      rules.find(
        (rule) => rule.path === "/alpha-owner/source.git/git-upload-pack",
      )?.authorization,
    ).toBe(basic("ghs_111"))
  })

  it("asks for Issues read only when the installation grants Issues", async () => {
    await ingestGitAccess({
      orgId,
      runId: `run_${crypto.randomUUID()}`,
      shard: 0,
      repositories: [
        { fullName: "alpha-owner/source", githubConnectionId: alpha },
        { fullName: "beta-owner/context", githubConnectionId: beta },
      ],
    })
    expect(log.minted.map((mint) => mint.installationId)).toEqual([111, 222])
    expect(log.mintedPermissions).toEqual([
      {
        contents: "read",
        issues: "read",
        pull_requests: "read",
        metadata: "read",
      },
      { contents: "read", pull_requests: "read", metadata: "read" },
    ])
  })

  it("throws when a connection does not cover a repository, and mints nothing", async () => {
    await expect(
      ingestGitAccess({
        orgId,
        runId: `run_${crypto.randomUUID()}`,
        shard: 0,
        repositories: [
          { fullName: "alpha-owner/source", githubConnectionId: alpha },
          { fullName: "beta-owner/context", githubConnectionId: alpha },
        ],
      }),
    ).rejects.toThrow(`The GitHub connection ${alpha} does not cover`)
    await expect(
      ingestGitAccess({
        orgId,
        runId: `run_${crypto.randomUUID()}`,
        shard: 0,
        repositories: [
          { fullName: "alpha-owner/source", githubConnectionId: "con_unknown" },
        ],
      }),
    ).rejects.toThrow("The GitHub connection con_unknown does not cover")
    expect(log.minted).toEqual([])
  })
})

describe("the nitro provider of an ingest shard", () => {
  it("writes the step rules into the session vault of the task at create and at each refresh, and revokes the shard tokens at destroy", async () => {
    const runId = `run_${crypto.randomUUID()}`
    const egress = {
      repositories: [
        { fullName: "alpha-owner/source", githubConnectionId: alpha },
      ],
      modelProxyUrl: "https://app.example.test/acme/openai/v1",
      capability: "cap",
      bridge: { url: "https://app.example.test/bridge", token: "b" },
    }
    const access = {
      address: vaultAddress,
      ownerPassword: async () => "owner-password",
    }
    const destroyed: string[] = []
    // The sessions of the nitro provider: a task where a direct connection
    // is refused.
    const sessions: SandboxProvider = {
      name: "nitro",
      capabilities: () => {
        throw new Error("not used")
      },
      create: async () =>
        ({
          id: "session-shard",
          process: {
            exec: async () => ({ stdout: "closed\n", stderr: "", exitCode: 0 }),
          },
        }) as unknown as SandboxHandle,
      resume: async () => null,
      destroy: async ({ id }) => {
        destroyed.push(id)
      },
    }
    vaultWrites.length = 0
    const provider = nitroIngestSandboxProvider({
      orgId,
      runId,
      shard: 0,
      egress,
      access,
      sessions,
    })
    const handle = await provider.create({})
    const session = runVaultName(handle.id)
    expect(vaultWrites.map((write) => write.vault)).toEqual([session])
    expect(vaultWrites[0]?.hosts).toContain("app.example.test/bridge")
    expect(vaultWrites[0]?.hosts).toContain(
      "github.com/alpha-owner/source.git/git-upload-pack",
    )

    // A later step replaces the rules of the same session vault.
    await refreshIngestSandboxEgress({
      orgId,
      runId,
      shard: 0,
      egress: {
        ...egress,
        bridge: { url: "https://app.example.test/next", token: "n" },
      },
      access,
      sessionId: handle.id,
    })
    expect(vaultWrites.map((write) => write.vault)).toEqual([session, session])
    expect(vaultWrites[1]?.hosts).toContain("app.example.test/next")
    expect(vaultWrites[1]?.hosts).not.toContain("app.example.test/bridge")

    await provider.destroy({ id: handle.id })
    expect(destroyed).toEqual([handle.id])
    expect(log.revoked).toEqual(["ghs_111"])
  })
})
