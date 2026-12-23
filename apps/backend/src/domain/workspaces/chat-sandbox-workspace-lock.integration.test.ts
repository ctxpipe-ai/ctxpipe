import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  defineSandbox,
  defineWorkspace,
  type SandboxProvider,
} from "@tanstack/ai-sandbox"
import { localProcessSandbox } from "@tanstack/ai-sandbox-local-process"
import { eq } from "drizzle-orm"
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { useMswServer } from "../../../test/msw.js"
import { withOrgIdContext } from "../../auth/withAuth.js"
import {
  closeDb,
  getSystemDb,
  initDb,
  withOrgDbContext,
} from "../../db/client.js"
import { organizations } from "../../db/schema/auth.js"
import { conversations } from "../../db/schema/conversations.js"
import { sandboxLocks } from "../../db/schema/sandbox-locks.js"
import {
  workspaceSandboxInstances,
  workspaces,
} from "../../db/schema/workspaces.js"
import { generateObjectId } from "../../lib/id.js"
import { listSandboxInstances } from "../../models/workspaces.js"
import { agentVaultServices } from "../../test/agent-vault-services.js"
import { stubNitroEnv } from "../../test/nitro-env.js"
import { runVaultName } from "./agent-vault.js"
import { withConversationSandboxSlots } from "./conversation-sandbox-lifecycle.js"
import { postgresSandboxInstanceStore } from "./sandbox-instance-store.js"
import { workspaceLockUntilCreated } from "./sandbox-lock-store.js"
import {
  destroySandboxesForWorkspace,
  withDestroyedWorkspaceSandboxes,
} from "./workspace-sandbox-cleanup.js"

/*
 * Chat sandbox starts in one Workspace, against Postgres. A start holds the
 * Workspace lock only until its sandbox is created, as
 * `buildWorkspaceChatSandbox` composes it: the slots reserve the row, the
 * provider creates, then the setup runs. The commands of a session run as
 * local processes. The cleanup ends a session through the nitro provider of
 * the deployment, which deletes the session vault first.
 */
const vaultAddress = "http://agent-vault-workspace-lock.test"
const vault = agentVaultServices(vaultAddress)
useMswServer(...vault.handlers)
const local = localProcessSandbox()
const sessions: SandboxProvider = {
  name: "nitro",
  capabilities: () => local.capabilities(),
  create: (input) => local.create(input),
  resume: (input) => local.resume(input),
  destroy: (input) => local.destroy(input),
}
let dir = ""

beforeAll(() => {
  const url = process.env.DATABASE_URL
  if (!url) throw new Error("DATABASE_URL is required for the sandbox locks")
  initDb(url)
})
afterAll(() => closeDb())
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

async function withWorkspace<T>(
  fn: (ids: { orgId: string; workspaceId: string }) => Promise<T>,
): Promise<T> {
  stubNitroEnv(vaultAddress)
  dir = mkdtempSync(join(tmpdir(), "workspace-lock-"))
  const orgId = generateObjectId("org")
  const workspaceId = generateObjectId("ws")
  await getSystemDb().insert(organizations).values({
    id: orgId,
    slug: orgId,
    name: "Workspace lock proof",
    createdAt: new Date(),
  })
  try {
    await withOrgDbContext(orgId, (db) =>
      db.insert(workspaces).values({
        id: workspaceId,
        orgId,
        slug: "context",
        displayName: "Context",
        workspaceRepositoryUrl: "https://example.test/context.git",
      }),
    )
    return await fn({ orgId, workspaceId })
  } finally {
    await withOrgDbContext(orgId, async (db) => {
      await db
        .delete(workspaceSandboxInstances)
        .where(eq(workspaceSandboxInstances.orgId, orgId))
      await db.delete(conversations).where(eq(conversations.orgId, orgId))
      await db.delete(workspaces).where(eq(workspaces.orgId, orgId))
    })
    await getSystemDb().delete(organizations).where(eq(organizations.id, orgId))
  }
}

/** Start the chat sandbox of a new conversation, with these setup steps. */
async function startChatSandbox(
  ids: { orgId: string; workspaceId: string },
  setup: string[],
) {
  const { orgId, workspaceId } = ids
  const conversationId = generateObjectId("conv")
  await withOrgDbContext(orgId, (db) =>
    db.insert(conversations).values({ id: conversationId, orgId, workspaceId }),
  )
  const revision = {
    workspaceId,
    remote: { url: "https://example.test/context.git", connectionId: null },
    sha: "a".repeat(40),
    generation: 1,
    defaultBranch: "main",
    access: "read" as const,
  }
  const owner = {
    orgId,
    workspaceId,
    conversationId,
    provider: "nitro" as const,
    image: "nitro-agent",
    revision,
  }
  const workspaceLock = workspaceLockUntilCreated(orgId, workspaceId)
  const sandbox = defineSandbox({
    id: "chat",
    provider: workspaceLock.provider(
      withConversationSandboxSlots(sessions, owner),
    ),
    workspace: defineWorkspace({ source: { type: "none" }, setup }),
  })
  return sandbox.ensure({
    threadId: conversationId,
    runId: "run_1",
    store: postgresSandboxInstanceStore(owner),
    locks: workspaceLock.locks(),
    tenant: { orgId },
  })
}

/** A setup step that says it started, then waits for `go`. */
const blockedSetup = () => [
  `touch ${join(dir, "started")}; while [ ! -f ${join(dir, "go")} ]; do sleep 0.05; done`,
]

describe("the Workspace lock of a chat sandbox start (Postgres)", () => {
  it("lets the next conversation of the Workspace start while the first one's setup runs", async () => {
    await withWorkspace(async (ids) => {
      const first = startChatSandbox(ids, blockedSetup())
      await vi.waitFor(
        () => expect(existsSync(join(dir, "started"))).toBe(true),
        {
          timeout: 20_000,
        },
      )
      let timer: ReturnType<typeof setTimeout> | undefined
      const second = await Promise.race([
        startChatSandbox(ids, ["true"]).then(() => "started"),
        new Promise((resolve) => {
          timer = setTimeout(resolve, 15_000, "waited")
        }),
      ]).finally(() => clearTimeout(timer))
      writeFileSync(join(dir, "go"), "")
      await first
      expect(second).toBe("started")
    })
  }, 60_000)

  it.each(["delete", "relink"] as const)(
    "a Workspace %s during the first setup destroys that sandbox after its setup",
    async (cleanup) => {
      await withWorkspace(async (ids) => {
        const first = startChatSandbox(ids, blockedSetup())
        await vi.waitFor(
          () => expect(existsSync(join(dir, "started"))).toBe(true),
          { timeout: 20_000 },
        )
        let done = false
        // Delete: lists and destroys under the Workspace lock. Relink:
        // lists first, then destroys each row under the Workspace lock.
        const cleaning = (
          cleanup === "delete"
            ? withDestroyedWorkspaceSandboxes(ids, async () => {})
            : // As the relink of a request, in its org.
              withOrgIdContext({ id: ids.orgId, slug: ids.orgId }, () =>
                destroySandboxesForWorkspace(ids.workspaceId),
              )
        ).finally(() => {
          done = true
        })
        // The cleanup holds the Workspace lock and waits for the sandbox's
        // own lock, which the setup holds.
        await vi.waitFor(
          async () =>
            expect(
              await withOrgDbContext(ids.orgId, (db) =>
                db
                  .select({ key: sandboxLocks.key })
                  .from(sandboxLocks)
                  .where(
                    eq(
                      sandboxLocks.key,
                      `workspace-sandboxes:${ids.workspaceId}`,
                    ),
                  ),
              ),
            ).toHaveLength(1),
          { timeout: 20_000 },
        )
        expect(done).toBe(false)
        writeFileSync(join(dir, "go"), "")
        const handle = await first
        await cleaning
        expect(
          await withOrgDbContext(ids.orgId, () =>
            listSandboxInstances({ workspaceId: ids.workspaceId }),
          ),
        ).toEqual([])
        expect(vault.deleted).toContain(runVaultName(handle.id))
        await local.destroy({ id: handle.id })
      })
    },
    60_000,
  )
})
