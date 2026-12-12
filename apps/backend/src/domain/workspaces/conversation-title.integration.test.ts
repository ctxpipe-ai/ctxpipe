import { eq } from "drizzle-orm"
import { HttpResponse, http } from "msw"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { useMswServer } from "../../../test/msw.js"
import { withUserIdContext } from "../../auth/context.js"
import { withOrgIdContext } from "../../auth/withAuth.js"
import {
  closeDb,
  getSystemDb,
  initDb,
  withOrgDbContext,
} from "../../db/client.js"
import { organizations } from "../../db/schema/auth.js"
import { conversations } from "../../db/schema/conversations.js"
import { generateObjectId } from "../../lib/id.js"
import {
  ensureConversation,
  getConversation,
  updateConversation,
} from "../../models/conversations.js"
import { nameConversationIfUnnamed } from "./conversation-title.js"

const server = useMswServer()

const orgId = generateObjectId("org")
const org = { id: orgId, slug: `conversation-title-${orgId}` }
const userId = "user_conversation_title"
const renamedId = generateObjectId("conv")
const unnamedId = generateObjectId("conv")

function asUser<T>(run: () => Promise<T>): Promise<T> {
  return withOrgIdContext(org, () => withUserIdContext(userId, run))
}

describe("automatic conversation title (Postgres)", () => {
  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
    initDb(process.env.DATABASE_URL)
    await getSystemDb().insert(organizations).values({
      id: orgId,
      name: "Conversation title integration",
      slug: org.slug,
      createdAt: new Date(),
    })
  })

  afterAll(async () => {
    await withOrgDbContext(orgId, (db) =>
      db.delete(conversations).where(eq(conversations.orgId, orgId)),
    )
    await getSystemDb().delete(organizations).where(eq(organizations.id, orgId))
    await closeDb()
  })

  it("keeps the user's name when the user renames while the title is made", async () => {
    const result = await asUser(async () => {
      await ensureConversation({ id: renamedId, source: "ui" })
      return nameConversationIfUnnamed({
        conversationId: renamedId,
        prompt: "Where is the billing ledger?",
        generate: async () => {
          // The user saves a name before the model replies.
          await updateConversation(renamedId, { name: "My billing notes" })
          return "Billing ledger"
        },
      })
    })

    expect(result).toBeNull()
    const stored = await asUser(() => getConversation(renamedId))
    expect(stored?.name).toBe("My billing notes")
  })

  it("scrubs the prompt before its cut: a token across the cut goes to the model as no fragment", async () => {
    const id = generateObjectId("conv")
    // A made-up token, in two parts so that the secret scanner of a Git
    // host does not refuse the push. The 200-character cut would remove
    // only its last character.
    const token = `ghp_${"aB3dE6gH9jK2mN5pQ8sT1vW4yZ7cF0iL3oR6"}`
    const prompt = `${"x".repeat(160)} ${token}`
    let sent = ""
    await asUser(async () => {
      await ensureConversation({ id, source: "ui" })
      return nameConversationIfUnnamed({
        conversationId: id,
        prompt,
        generate: async (text) => {
          sent = text
          return "Token"
        },
      })
    })
    expect(sent).not.toContain(token.slice(0, -1))
    expect(sent).toContain("[REDACTED:")
  })

  it("asks the fast model for the title at low reasoning effort (CTX-2112)", async () => {
    vi.stubEnv("MODEL_PROVIDER", "openai-like")
    vi.stubEnv("MODEL_PROVIDER_API_KEY", "fixture-key")
    vi.stubEnv("MODEL_PROVIDER_URL", "https://models.test/v1")
    vi.stubEnv("MODEL_FAST_NAME", "fast?reasoning.effort=high")
    let body: Record<string, unknown> | undefined
    server.use(
      http.post(
        "https://models.test/v1/chat/completions",
        async ({ request }) => {
          body = (await request.json()) as Record<string, unknown>
          return HttpResponse.json({
            id: "reply",
            model: "fast",
            choices: [
              {
                message: { role: "assistant", content: "Billing ledger" },
                finish_reason: "stop",
              },
            ],
          })
        },
      ),
    )
    const id = generateObjectId("conv")
    try {
      const result = await asUser(async () => {
        await ensureConversation({ id, source: "ui" })
        return nameConversationIfUnnamed({
          conversationId: id,
          prompt: "Where is the billing ledger?",
        })
      })
      expect(result).toBe("Billing ledger")
      expect(body).toMatchObject({ model: "fast", reasoning_effort: "low" })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("names a conversation that is still unnamed", async () => {
    const result = await asUser(async () => {
      await ensureConversation({ id: unnamedId, source: "ui" })
      return nameConversationIfUnnamed({
        conversationId: unnamedId,
        prompt: "Where is the billing ledger?",
        generate: async () => "Billing ledger",
      })
    })

    expect(result).toBe("Billing ledger")
    const stored = await asUser(() => getConversation(unnamedId))
    expect(stored?.name).toBe("Billing ledger")
  })
})
