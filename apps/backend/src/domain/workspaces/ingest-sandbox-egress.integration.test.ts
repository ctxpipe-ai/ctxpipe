import { execFile } from "node:child_process"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { promisify } from "node:util"

import type { SandboxHandle, SandboxProvider } from "@tanstack/ai-sandbox"
import { eq } from "drizzle-orm"
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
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
import { agentVaultServices } from "../../test/agent-vault-services.js"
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
const vault = agentVaultServices(vaultAddress)
const vaultWrites = vault.writes

useMswServer(
  ...vault.handlers,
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

/**
 * The commands of a task run in a real shell, where `curl` answers a request
 * whose arguments hold a key of `codes` with that HTTP code. Each other
 * request gets no connection.
 */
function taskWithCurl(
  codes: Record<string, string>,
  env: Record<string, string> = {},
) {
  const bin = mkdtempSync(join(tmpdir(), "nitro-curl-"))
  const cases = Object.entries(codes)
    .map(([part, code]) => `  *'${part}'*) printf '${code}'; exit 0 ;;`)
    .join("\n")
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh\ncase "$*" in\n${cases}\nesac\ncase "$*" in *http_code*) printf '000' ;; esac\nexit 28\n`,
  )
  chmodSync(join(bin, "curl"), 0o755)
  onTestFinished(() => rmSync(bin, { recursive: true, force: true }))
  return {
    exec: async (command: string) => ({
      ...(await promisify(execFile)("sh", ["-c", command], {
        env: { PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`, ...env },
      })),
      exitCode: 0,
    }),
  }
}

/** The nitro provider of one shard that reads `alpha-owner/source`, with its sessions on `task`. */
function nitroShard(task: ReturnType<typeof taskWithCurl>) {
  const destroyed: string[] = []
  const sessions: SandboxProvider = {
    name: "nitro",
    capabilities: () => {
      throw new Error("not used")
    },
    create: async () =>
      ({ id: "session-shard", process: task }) as unknown as SandboxHandle,
    resume: async () => null,
    destroy: async ({ id }) => {
      destroyed.push(id)
    },
  }
  const shard = {
    orgId,
    runId: `run_${crypto.randomUUID()}`,
    shard: 0,
    egress: {
      repositories: [
        { fullName: "alpha-owner/source", githubConnectionId: alpha },
      ],
      modelProxyUrl: "https://app.example.test/acme/openai/v1",
      capability: "cap",
      bridge: { url: "https://app.example.test/bridge", token: "b" },
    },
    access: {
      address: vaultAddress,
      ownerPassword: async () => "owner-password",
    },
  }
  return {
    shard,
    destroyed,
    provider: nitroIngestSandboxProvider({ ...shard, sessions }),
  }
}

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
    const { shard, provider, destroyed } = nitroShard(taskWithCurl({}))
    vaultWrites.length = 0
    const handle = await provider.create({})
    const session = runVaultName(handle.id)
    expect(vaultWrites.map((write) => write.vault)).toEqual([session])
    expect(vaultWrites[0]?.hosts).toContain("app.example.test/bridge")
    expect(vaultWrites[0]?.hosts).toContain(
      "github.com/alpha-owner/source.git/git-upload-pack",
    )

    // A later step replaces the rules of the same session vault.
    await refreshIngestSandboxEgress({
      ...shard,
      egress: {
        ...shard.egress,
        bridge: { url: "https://app.example.test/next", token: "n" },
      },
      runKey: handle.id,
    })
    expect(vaultWrites.map((write) => write.vault)).toEqual([session, session])
    expect(vaultWrites[1]?.hosts).toContain("app.example.test/next")
    expect(vaultWrites[1]?.hosts).not.toContain("app.example.test/bridge")

    await provider.destroy({ id: handle.id })
    expect(destroyed).toEqual([handle.id])
    expect(log.revoked).toEqual(["ghs_111"])
  })

  it("accepts a task whose metadata endpoints refuse: 401, 403 or 404, as with no task role", async () => {
    const { provider } = nitroShard(
      taskWithCurl({
        "169.254.169.254/latest/api/token": "403",
        "169.254.169.254/latest/meta-data": "401",
        "169.254.170.2/": "404",
      }),
    )
    await expect(provider.create({})).resolves.toMatchObject({
      id: "session-shard",
    })
  })

  it.each([
    ["imds-token", "http://169.254.169.254/latest/api/token"],
    ["imds", "http://169.254.169.254/latest/meta-data/"],
    ["imds-ipv6-token", "http://[fd00:ec2::254]/latest/api/token"],
    ["imds-ipv6", "http://[fd00:ec2::254]/latest/meta-data/"],
    ["ecs-credentials", "http://169.254.170.2/v2/credentials/"],
    ["eks-credentials", "http://169.254.170.23/v1/credentials"],
  ])(
    "refuses a task where %s gives data, ends its session and revokes the shard tokens",
    async (name, url) => {
      const { provider, destroyed } = nitroShard(taskWithCurl({ [url]: "200" }))
      await expect(provider.create({})).rejects.toThrow(`${name} 200`)
      expect(destroyed).toEqual(["session-shard"])
      expect(log.revoked).toEqual(["ghs_111"])
    },
  )

  it("refuses a task whose role gives credentials at its own path, and does not name the path", async () => {
    const path = "/v2/credentials/0a1b2c3d"
    const { provider, destroyed } = nitroShard(
      taskWithCurl(
        { [`http://169.254.170.2${path}`]: "200" },
        { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: path },
      ),
    )
    const error = await provider.create({}).catch((e: unknown) => String(e))
    expect(error).toContain("ecs-credentials 200")
    expect(error).not.toContain("0a1b2c3d")
    expect(destroyed).toEqual(["session-shard"])
  })

  it("refuses a task whose check gives no full result", async () => {
    const { provider, destroyed } = nitroShard({
      // The direct connections are refused, and the metadata probes do not run.
      exec: async () => ({ stdout: "closed\n", stderr: "", exitCode: 0 }),
    })
    await expect(provider.create({})).rejects.toThrow(
      "must get nothing from a metadata or credential endpoint",
    )
    expect(destroyed).toEqual(["session-shard"])
  })
})
