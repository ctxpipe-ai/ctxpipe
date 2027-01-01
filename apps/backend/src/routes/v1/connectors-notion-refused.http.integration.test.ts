import { HttpResponse, http } from "msw"
import { afterAll, beforeAll, expect, it, vi } from "vitest"

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../../test/db.js"
import { useMswServer } from "../../../test/msw.js"
import { parseEnv } from "../../config/env.js"
import { withOrgDbContext } from "../../db/client.js"
import { connections } from "../../db/schema/connections.js"
import { encodeNotionTokensForDb } from "../../lib/connection-config.js"

// The app loads the conversation graph, which builds its model at import time.
vi.hoisted(() => vi.stubEnv("MODEL_PROVIDER_API_KEY", "test-key"))

const server = useMswServer()
const connectionId = `con_notion_refused_${Date.now().toString(36)}`
let seed: SeededOrg | undefined

beforeAll(async () => {
  seed = await seedOrg()
  const { orgId } = seed
  const env = parseEnv(process.env)
  await withOrgDbContext(orgId, (db) =>
    db.insert(connections).values({
      id: connectionId,
      orgId,
      type: "notion",
      config: {
        ...encodeNotionTokensForDb(
          { accessToken: "revoked", refreshToken: null },
          env,
        ),
        workspaceId: `notion-${connectionId}`,
        workspaceName: "Example",
        status: "installed",
      },
    }),
  )
})

afterAll(async () => {
  if (seed) await cleanupSeededOrg(seed)
})

/** The pages that the picker reads, when Notion answers with `status`. */
async function resources(status: number) {
  server.use(
    http.post("https://api.notion.com/v1/search", () =>
      HttpResponse.json({ message: "internal-detail" }, { status }),
    ),
  )
  const { createApp } = await import("../../app/app.js")
  const res = await createApp().request(
    `http://localhost/${seed?.orgSlug}/api/v1/connectors/notion/available-resources?connectionId=${connectionId}`,
    { headers: { cookie: seed?.cookie ?? "" } },
  )
  return { status: res.status, body: await res.json() }
}

it("tells the user to reconnect when Notion refuses the connection", async () => {
  expect(await resources(401)).toEqual({
    status: 401,
    body: {
      message:
        "Notion refused the connection. Reconnect Notion, then try again.",
    },
  })
})

it("gives the general answer for another refusal of Notion", async () => {
  expect(await resources(400)).toEqual({
    status: 500,
    body: { message: "Internal server error" },
  })
})
