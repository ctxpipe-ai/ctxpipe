import type { SandboxHandle, SandboxProvider } from "@tanstack/ai-sandbox"
import { eq } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { useMswServer } from "../../../test/msw.js"
import {
  closeDb,
  getSystemDb,
  initDb,
  withOrgDbContext,
} from "../../db/client.js"
import { organizations } from "../../db/schema/auth.js"
import { connections } from "../../db/schema/connections.js"
import { conversations } from "../../db/schema/conversations.js"
import {
  workspaceSandboxInstances,
  workspaces,
} from "../../db/schema/workspaces.js"
import { generateObjectId } from "../../lib/id.js"
import { getSandboxInstance } from "../../models/workspaces.js"
import { agentVaultServices } from "../../test/agent-vault-services.js"
import {
  type GithubTokenLog,
  githubTokenHandlers,
  insertGithubConnection,
  stubGithubApp,
} from "../../test/ingest-github.js"
import { stubNitroEnv } from "../../test/nitro-env.js"
import { runVaultName } from "./agent-vault.js"
import { CHAT_SANDBOX_IDLE_STOP_MS } from "./chat-lifecycle.js"
import { sweepConversationSandboxes } from "./conversation-sandbox-lifecycle.js"
import { nitroTurnVault } from "./docker-run-vault.js"
import { bearerUrlRule } from "./sandbox-credential-rules.js"
import { attachProviderSandbox } from "./sandbox-provider.js"
import { nitroConversationProvider } from "./tanstack-workspace-chat.js"

const address = "http://agent-vault-nitro-wiring.test"
const orgId = generateObjectId("org")
const connectionId = generateObjectId("con")
const log: GithubTokenLog = { minted: [], revoked: [], mintedPermissions: [] }
// The session vault keeps its channel rule.
const vault = agentVaultServices(address, [
  { name: "sandbox-channel", host: "backend.test:14330/sandbox-channel/v1" },
])
useMswServer(
  ...vault.handlers,
  ...githubTokenHandlers(log, (installationId) => `ghs_${installationId}`),
)

beforeAll(async () => {
  const url = process.env.DATABASE_URL
  if (!url) throw new Error("DATABASE_URL is required for the nitro wiring")
  initDb(url)
  stubGithubApp()
  await getSystemDb().insert(organizations).values({
    id: orgId,
    slug: orgId,
    name: "Nitro wiring",
    createdAt: new Date(),
  })
  await insertGithubConnection({
    orgId,
    id: connectionId,
    installationId: 333,
    accountSlug: "acme",
  })
})

afterAll(async () => {
  vi.unstubAllEnvs()
  await withOrgDbContext(orgId, (db) =>
    db.delete(connections).where(eq(connections.orgId, orgId)),
  )
  await getSystemDb().delete(organizations).where(eq(organizations.id, orgId))
  await closeDb()
})

/** What happened, in order: the commands in the session and the vault writes. */
const events: string[] = []

/** The sessions of the nitro provider, as a turn sees them. */
const sessions: SandboxProvider = {
  name: "nitro",
  capabilities: () => {
    throw new Error("not used")
  },
  create: async () => handle("session-new"),
  resume: async ({ id }) => handle(id),
  destroy: async ({ id }) => {
    events.push(`destroy ${id}`)
  },
}

function handle(id: string): SandboxHandle {
  return {
    id,
    process: {
      exec: async (command: string) => {
        events.push(`exec ${command.split("\n")[0]}`)
        return { stdout: "", stderr: "", exitCode: 0 }
      },
    },
    env: {
      set: async (values: Record<string, string>) => {
        events.push(`env ${Object.keys(values).join(",")}`)
      },
    },
  } as unknown as SandboxHandle
}

const turnVault = () =>
  nitroTurnVault({
    access: { address, ownerPassword: async () => "owner-password" },
    orgId,
    conversationId: crypto.randomUUID(),
    label: `clone:${crypto.randomUUID()}`,
    revision: {
      workspaceId: "wks_nitro_wiring",
      generation: 1,
      remote: { url: "https://github.com/acme/repo", connectionId },
      defaultBranch: "main",
      sha: "0".repeat(40),
      access: "read",
    },
  })

const lastWrite = () => vault.writes.at(-1)

describe("the rules of a nitro turn in the session vault", () => {
  it("writes them at create, keeps the channel rule, and at the turn end leaves only the channel rule and revokes the turn's token", async () => {
    const first = turnVault()
    // A rule before the turn has its sandbox waits for it.
    await first.addRules([
      bearerUrlRule("model-proxy-chat", "http://backend.test:8080/one", "one"),
    ])
    expect(vault.writes).toEqual([])
    const created = await nitroConversationProvider({
      sessions,
      agentPassword: "agent-password",
      vault: first,
    }).create({})
    expect(created.id).toBe("session-new")
    const session = runVaultName("session-new")
    expect(lastWrite()).toEqual({
      vault: session,
      hosts: ["backend.test:14330/sandbox-channel/v1", "backend.test:8080/one"],
    })
    // The turn mints its GitHub token; its rules join the turn's rules.
    await first.github()
    expect(log.minted).toEqual([
      { installationId: 333, repositories: ["repo"] },
    ])
    expect(
      lastWrite()?.hosts.some((host) => host.startsWith("github.com")),
    ).toBe(true)
    expect(lastWrite()?.hosts).toContain("backend.test:8080/one")

    await first.close()
    expect(lastWrite()).toEqual({
      vault: session,
      hosts: ["backend.test:14330/sandbox-channel/v1"],
    })
    expect(log.revoked).toEqual(["ghs_333"])
  })

  it("stops the processes of an earlier turn before a resumed session gets the rules of the next turn", async () => {
    const next = turnVault()
    await next.addRules([
      bearerUrlRule("tool-bridge", "http://backend.test:41234/two", "two"),
    ])
    events.length = 0
    const writes = vault.writes.length
    const resumed = await nitroConversationProvider({
      sessions,
      agentPassword: "agent-password",
      vault: {
        ...next,
        bind: async (id) => {
          events.push("bind")
          await next.bind(id)
        },
      },
    }).resume({ id: "session-old" })
    expect(resumed?.id).toBe("session-old")
    expect(events[0]).toMatch(/^exec /)
    expect(events[1]).toBe("bind")
    expect(vault.writes.slice(writes)).toEqual([
      {
        vault: runVaultName("session-old"),
        hosts: [
          "backend.test:14330/sandbox-channel/v1",
          "backend.test:41234/two",
        ],
      },
    ])
    await next.close()
  })

  it("ends a new session whose rules cannot be written: no task stays claimed with no owner", async () => {
    const turn = turnVault()
    events.length = 0
    await expect(
      nitroConversationProvider({
        sessions,
        agentPassword: "agent-password",
        vault: {
          ...turn,
          bind: async () => {
            throw new Error("Agent Vault does not answer")
          },
        },
      }).create({}),
    ).rejects.toThrow("Agent Vault does not answer")
    expect(events).toEqual(["destroy session-new"])
  })
})

/** An organization with a conversation whose nitro session was last used `idleMs` ago. */
async function withNitroRow(
  idleMs: number,
  check: (row: { orgId: string; id: string; session: string }) => Promise<void>,
): Promise<void> {
  const owner = generateObjectId("org")
  const workspaceId = generateObjectId("ws")
  const conversationId = generateObjectId("conv")
  const id = generateObjectId("sbx")
  const session = crypto.randomUUID()
  const url = "https://example.test/context.git"
  await getSystemDb().insert(organizations).values({
    id: owner,
    slug: owner,
    name: "Nitro sweep",
    createdAt: new Date(),
  })
  try {
    await withOrgDbContext(owner, async (db) => {
      await db.insert(workspaces).values({
        id: workspaceId,
        orgId: owner,
        slug: "context",
        displayName: "Context",
        workspaceRepositoryUrl: url,
      })
      await db
        .insert(conversations)
        .values({ id: conversationId, orgId: owner, name: "Chat", workspaceId })
      await db.insert(workspaceSandboxInstances).values({
        id,
        kind: "chat",
        orgId: owner,
        workspaceId,
        conversationId,
        provider: "nitro",
        providerSandboxId: session,
        image: "nitro-agent",
        revision: {
          workspaceId,
          remote: { url, connectionId: null },
          sha: "a".repeat(40),
          generation: 1,
          defaultBranch: "main",
          access: "read",
        },
        state: "live",
        lastHeartbeatAt: new Date(Date.now() - idleMs),
      })
    })
    await check({ orgId: owner, id, session })
  } finally {
    await withOrgDbContext(owner, async (db) => {
      await db
        .delete(workspaceSandboxInstances)
        .where(eq(workspaceSandboxInstances.orgId, owner))
      await db.delete(conversations).where(eq(conversations.orgId, owner))
      await db.delete(workspaces).where(eq(workspaces.orgId, owner))
    })
    await getSystemDb().delete(organizations).where(eq(organizations.id, owner))
  }
}

describe("a detached nitro session", () => {
  beforeAll(() => stubNitroEnv(address))

  it("gives no handle for a session with no claimed pool task", async () => {
    await expect(
      attachProviderSandbox({
        provider: "nitro",
        providerSandboxId: crypto.randomUUID(),
      }),
    ).resolves.toBeNull()
  })

  it("is ended by the sweep after 5 idle minutes, not stopped: a stopped task keeps no files", async () => {
    await withNitroRow(
      CHAT_SANDBOX_IDLE_STOP_MS + 60_000,
      async ({ orgId: owner, id, session }) => {
        expect(await sweepConversationSandboxes(owner)).toMatchObject({
          stopped: 0,
          deleted: 1,
        })
        expect(await getSandboxInstance(id, owner)).toBeNull()
        expect(vault.deleted).toContain(runVaultName(session))
      },
    )
  })

  it("is kept by the sweep when a turn used it in the last 5 minutes", async () => {
    await withNitroRow(60_000, async ({ orgId: owner, id, session }) => {
      expect(await sweepConversationSandboxes(owner)).toMatchObject({
        stopped: 0,
        deleted: 0,
      })
      expect((await getSandboxInstance(id, owner))?.state).toBe("live")
      expect(vault.deleted).not.toContain(runVaultName(session))
    })
  })
})
