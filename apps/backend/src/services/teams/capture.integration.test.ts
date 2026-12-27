import { execFile } from "node:child_process"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { promisify } from "node:util"

import { http, HttpResponse } from "msw"
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest"

import { useMswServer } from "../../../test/msw.js"
import { type Env, parseEnv } from "../../config/env.js"
import { diffSlice } from "../../domain/workspace-sources/slice-diff.js"
import {
  cleanupRemovedSources,
  type SliceWriter,
} from "../../domain/workspace-sources/sync.js"
import {
  bindMicrosoftTeam,
  deleteMicrosoftConnection,
  getMicrosoftConnection,
  type MicrosoftConnection,
  saveMicrosoftConnection,
} from "../../models/microsoft-connector.js"
import { replaceWorkspaceSourceRows } from "../../models/workspace-sources.js"
import {
  fakeTeams,
  MENTION,
  mentionMessage,
  OPS_TEAM,
  PLANS,
  PNG,
  ROOT,
  SECRET_CHANNEL,
  SHOP_TEAM,
  SHOP_THREAD_ID,
  TEAMS_ENV,
  TENANT,
  teamsMessage,
} from "../../test/teams.js"
import { seedSourcesOrg } from "../../test/workspace-sources-fixture.js"
import { gitFileBytes } from "../git/file-change.js"
import { teamsAnswer } from "./answers.js"
import { captureTeamsThread } from "./capture.js"
import { teamsSourceAdapter } from "./source-adapter.js"

const execFileAsync = promisify(execFile)
const server = useMswServer()
let env: Env
const ACCOUNT = {
  tenantId: TENANT,
  accountId: "aaaaaaaa-bbbb-4ccc-8ddd-000000000003",
}
const THREAD_DIR = `teams/${SHOP_TEAM}/channels/shopPlans/threads/2026-12-01-${ROOT}`

const git = async (dir: string, ...args: string[]) =>
  (await execFileAsync("git", ["-C", dir, ...args])).stdout

async function blobs(dir: string) {
  return (await git(dir, "ls-files", "-s"))
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [meta = "", path = ""] = line.split("\t")
      return { path, sha: meta.split(" ")[1] ?? "" }
    })
}

const scopeOf = (...channels: string[]) => ({
  teams: [
    {
      id: SHOP_TEAM,
      name: "Web Shop",
      channels: channels.map((id) => ({ id, name: "Plans" })),
    },
  ],
})

describe("Teams thread capture (Postgres, msw, git)", () => {
  let seed: Awaited<ReturnType<typeof seedSourcesOrg>>
  let fake: Awaited<ReturnType<typeof fakeTeams>>
  let connection: MicrosoftConnection
  let shop: string
  let docs: string
  let revision = 0
  const repos = new Map<string, string>()

  const write: SliceWriter = async (slice) => {
    const dir = repos.get(slice.workspaceId) ?? ""
    const change = diffSlice(
      slice,
      (await blobs(dir)).map(({ path }) => path),
    )
    for (const file of change.files) {
      await mkdir(dirname(join(dir, file.path)), { recursive: true })
      await writeFile(join(dir, file.path), gitFileBytes(file))
    }
    for (const path of change.deletePaths) await rm(join(dir, path))
    await git(dir, "add", "-A")
    await git(dir, "commit", "-q", "--allow-empty", "-m", "capture")
  }
  const commits = async (workspaceId: string) =>
    Number(
      await git(repos.get(workspaceId) ?? "", "rev-list", "--count", "HEAD"),
    ) - 1
  const files = async (workspaceId: string) =>
    (await blobs(repos.get(workspaceId) ?? ""))
      .map(({ path }) => path)
      .filter((path) => path.startsWith("teams/"))
  const threadText = (workspaceId = shop) =>
    readFile(
      join(repos.get(workspaceId) ?? "", THREAD_DIR, "thread.md"),
      "utf8",
    )
  const load = async () => {
    const found = await getMicrosoftConnection(
      { type: "teams", orgId: seed.orgId, connectionId: connection.id },
      env,
    )
    if (!found) throw new Error("no connection")
    return found
  }
  const capture = async (channelId = PLANS) =>
    captureTeamsThread({
      orgId: seed.orgId,
      env,
      connection: await load(),
      channel: { teamId: SHOP_TEAM, channelId },
      rootId: ROOT,
      mentionId: MENTION,
      capturedAt: "2026-12-01T10:10:00.000Z",
      write,
      readExisting: (workspaceId) => blobs(repos.get(workspaceId) ?? ""),
    })
  const setSource = async (workspaceId: string, ...channels: string[]) => {
    revision += 1
    await replaceWorkspaceSourceRows({
      orgId: seed.orgId,
      workspaceId,
      revision: String(revision).padStart(40, "0"),
      rows: channels.length
        ? [
            {
              sourceKey: "sources/teams/shop.md",
              provider: "teams",
              connectionId: connection.id,
              scope: scopeOf(...channels),
              status: "ok",
              statusDetail: null,
            },
          ]
        : [],
    })
  }
  const access = (scope = scopeOf(PLANS)) =>
    teamsSourceAdapter.checkAccess?.({
      orgId: seed.orgId,
      connectionId: connection.id,
      scope,
      env,
    })

  beforeAll(async () => {
    // The seed loads `.env.local`.
    seed = await seedSourcesOrg("teams_src")
    env = parseEnv({
      ...process.env,
      ...TEAMS_ENV,
      MODEL_PROVIDER_API_KEY: "",
    })
    shop = await seed.addWorkspace("shop")
    docs = await seed.addWorkspace("docs")
  })
  afterAll(() => seed.cleanup())
  afterEach(() =>
    deleteMicrosoftConnection({
      type: "teams",
      orgId: seed.orgId,
      connectionId: connection.id,
    }),
  )
  beforeEach(async () => {
    fake = await fakeTeams()
    server.use(...fake.handlers)
    const key = { type: "teams", orgId: seed.orgId } as const
    const saved = await saveMicrosoftConnection({
      ...key,
      env,
      account: { ...ACCOUNT, name: "Robin Lee" },
      tokens: {
        accessToken: "secret-access-1",
        refreshToken: "secret-refresh-1",
        accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
    })
    if (!saved.ok) throw new Error(saved.reason)
    expect(
      await bindMicrosoftTeam(
        { orgId: seed.orgId, connectionId: saved.connectionId },
        { id: SHOP_TEAM, threadId: SHOP_THREAD_ID, name: "Web Shop" },
        ACCOUNT,
      ),
    ).toBe("bound")
    connection = { ...connection, id: saved.connectionId }
    connection = await load()
    for (const workspaceId of [shop, docs]) {
      const repo = await seed.gitRepository()
      await repo.commit({ "README.md": "# Workspace\n" })
      repos.set(workspaceId, repo.dir)
    }
    await setSource(shop, PLANS)
    await setSource(docs)
  })

  it("writes the thread into each Workspace with the channel, one commit each", async () => {
    await setSource(docs, PLANS)
    fake.state.replies.unshift(
      teamsMessage("1796119300000", "<p>Because of the extensions.</p>"),
    )

    const outcome = await capture()

    expect(outcome).toMatchObject({
      kind: "captured",
      threadPath: `${THREAD_DIR}/thread.md`,
      isCut: false,
    })
    expect(outcome.kind === "captured" && outcome.workspaces.sort()).toEqual(
      [docs, shop].sort(),
    )
    for (const workspaceId of [shop, docs]) {
      expect(await commits(workspaceId)).toBe(1)
      const text = await threadText(workspaceId)
      expect(text.indexOf("We keep Postgres.")).toBeLessThan(
        text.indexOf("Because of the extensions."),
      )
      expect(text).toContain("sources/teams/shop.md")
    }
    // The person opens the channel, and the app reads the thread, each with
    // its own token. The app token is of the tenant of the connection.
    expect(
      fake.state.tokenRequests.map(({ tenant, body }) => [
        tenant,
        body.get("grant_type"),
        body.get("scope"),
      ]),
    ).toEqual([
      [TENANT, "client_credentials", "https://graph.microsoft.com/.default"],
    ])
  })

  it("reads and writes nothing for a channel that no source has", async () => {
    const outcome = await capture(SECRET_CHANNEL)
    expect(outcome).toEqual({ kind: "failed", errorCode: "no_source" })
    expect(teamsAnswer(outcome)).toContain(
      "Add the channel to a Microsoft Teams source",
    )
    expect(fake.state.requests).toEqual([])
    expect(await commits(shop)).toBe(0)
  })

  it("updates the same file, and removes what is deleted in Teams", async () => {
    const image = `https://graph.microsoft.com/v1.0/teams/${SHOP_TEAM}/channels/${PLANS}/messages/${ROOT}/replies/1796119300000/hostedContents/aW1hZ2U=/$value`
    fake.state.hosted.set("aW1hZ2U=", PNG)
    fake.state.replies.unshift(
      teamsMessage(
        "1796119300000",
        `<p>A wrong number</p><img src="${image}" alt="chart">`,
      ),
    )
    await capture()
    const [asset = ""] = (await files(shop)).filter((path) =>
      path.includes("/assets/"),
    )
    expect(asset).toMatch(/\/assets\/[0-9a-f]{16}\.png$/)
    expect(await readFile(join(repos.get(shop) ?? "", asset))).toEqual(PNG)
    expect(await threadText()).toContain(
      `![chart](${asset.slice(THREAD_DIR.length + 1)})`,
    )

    // Teams does not answer for the image now: the copy stays.
    fake.state.failures = [{ match: /hostedContents/, status: 404, times: 9 }]
    await capture()
    expect(await files(shop)).toContain(asset)
    fake.state.failures = []

    fake.state.replies[0] = teamsMessage("1796119300000", "", {
      deletedDateTime: "2026-12-01T11:00:00Z",
    })
    await capture()
    expect(await files(shop)).toEqual([`${THREAD_DIR}/thread.md`])
    expect(await threadText()).not.toContain("A wrong number")
  })

  it("links an old image only when each Workspace has it", async () => {
    fake.state.hosted.set("aW1hZ2U=", PNG)
    const src = `https://graph.microsoft.com/v1.0/teams/t/channels/c/messages/m/hostedContents/aW1hZ2U=/$value`
    fake.state.replies.unshift(
      teamsMessage("1796119300000", `<img src="${src}" alt="chart">`),
    )
    await capture()
    const asset = (await files(shop)).find((path) => path.includes("/assets/"))
    // A second Workspace selects the channel, and the image does not load now.
    await setSource(docs, PLANS)
    fake.state.hosted.clear()
    await capture()
    for (const workspaceId of [shop, docs])
      expect(await threadText(workspaceId)).toContain(
        "_Image not copied: chart_",
      )
    // No copy is lost.
    expect(await files(shop)).toContain(asset)
  })

  it("leaves out its own messages, system messages and files that are no image", async () => {
    const src = `https://graph.microsoft.com/v1.0/teams/t/channels/c/messages/m/hostedContents/dGV4dA==/$value`
    fake.state.hosted.set("dGV4dA==", Buffer.from("<html>not an image</html>"))
    fake.state.replies.push(
      teamsMessage("1796119510000", "<p>ctxpipe agent working…</p>", {
        from: {
          application: {
            id: TEAMS_ENV.MICROSOFT_ENTRA_CLIENT_ID,
            displayName: "ctxpipe",
          },
        },
      }),
      teamsMessage("1796119520000", "<systemEventMessage/>", {
        messageType: "unknownFutureValue",
        from: null,
      }),
      teamsMessage("1796119530000", `<img src="${src}" alt="page">`),
    )
    await capture()
    const text = await threadText()
    expect(text).not.toMatch(/working…|systemEvent/)
    expect(text).toContain("messageCount: 3")
    expect(text).toContain("_Image not copied: page_")
    expect(await files(shop)).toEqual([`${THREAD_DIR}/thread.md`])
  })

  it("refuses a redirect of an image, and saves no file from it", async () => {
    const src = `https://graph.microsoft.com/v1.0/teams/t/channels/c/messages/m/hostedContents/bW92ZWQ=/$value`
    const asked: string[] = []
    const followed: string[] = []
    server.use(
      http.get("*/hostedContents/:hosted/:value", ({ request }) => {
        asked.push(request.url)
        return HttpResponse.arrayBuffer(new Uint8Array(PNG).buffer, {
          status: 302,
          headers: { location: "https://files.example.com/a.png" },
        })
      }),
      http.get("https://files.example.com/a.png", ({ request }) => {
        followed.push(request.url)
        return HttpResponse.arrayBuffer(new Uint8Array(PNG).buffer)
      }),
    )
    fake.state.replies.push(teamsMessage("1796119530000", `<img src="${src}">`))
    expect((await capture()).kind).toBe("captured")
    expect(await threadText()).toContain("_Image not copied_")
    expect(await files(shop)).toEqual([`${THREAD_DIR}/thread.md`])
    expect(asked).toHaveLength(1)
    expect(followed).toEqual([])
  })

  it.each([
    [
      "deleted",
      () =>
        teamsMessage(MENTION, "", { deletedDateTime: "2026-12-01T11:00:00Z" }),
    ],
    [
      "changed to a mention of another app",
      () =>
        teamsMessage(MENTION, '<p><at id="0">other</at> do this</p>', {
          mentions: [
            {
              id: 0,
              mentioned: { application: { id: "another-app" } },
            },
          ],
        }),
    ],
    ["changed to other text", () => teamsMessage(MENTION, "<p>Never mind</p>")],
  ])("saves nothing when the mention is %s before the job", async (_, now) => {
    fake.state.replies = [
      ...fake.state.replies.filter(({ id }) => id !== MENTION),
      now(),
    ]
    expect(await capture()).toEqual({
      kind: "failed",
      errorCode: "mention_gone",
    })
    expect(await commits(shop)).toBe(0)
  })

  it("leaves out an image that is too large", async () => {
    const src = `https://graph.microsoft.com/v1.0/teams/t/channels/c/messages/m/hostedContents/YmlnCg==/$value`
    fake.state.hosted.set(
      "YmlnCg==",
      Buffer.concat([PNG, Buffer.alloc(25 * 1024 * 1024)]),
    )
    fake.state.replies.push(teamsMessage("1796119530000", `<img src="${src}">`))
    expect((await capture()).kind).toBe("captured")
    expect(await threadText()).toContain("_Image not copied_")
  })

  it("captures a very long thread in part, and says so", async () => {
    fake.state.replies = Array.from({ length: 620 }, (_, index) =>
      teamsMessage(
        String(Number(ROOT) + 1000 + index),
        `<p>reply-${index} ${"word ".repeat(200)}</p>`,
      ),
    )
    const outcome = await capture()
    expect(outcome).toMatchObject({ kind: "captured", isCut: true })
    expect(teamsAnswer(outcome)).toContain("very long")
    const text = await threadText()
    expect(text).toContain("isCut: true")
    expect(text).toContain("The text is cut here")
    expect(text).toContain("reply-0 ")
  })

  it("continues after a rate limit in the middle of the replies", async () => {
    fake.state.replies = [
      ...Array.from({ length: 60 }, (_, index) =>
        teamsMessage(String(Number(ROOT) + 1000 + index), `<p>r${index}</p>`),
      ),
      mentionMessage(),
    ]
    let calls = 0
    fake.state.failures = [
      {
        match: {
          test: (line: string) => line.endsWith("/replies") && ++calls === 2,
        } as RegExp,
        status: 429,
      },
    ]
    expect((await capture()).kind).toBe("captured")
    expect(await threadText()).toContain("messageCount: 62")
  })

  it.each([
    [
      "the app lost its permission, or the bot is not in the team",
      () => fake.state.appTenants.clear(),
      "app_not_allowed",
    ],
    [
      "the tenant removed the app",
      () => {
        fake.state.appRefusal = "invalid_grant"
      },
      "app_not_allowed",
    ],
    [
      "the first message is not there",
      () => {
        fake.state.root = null
      },
      "app_not_allowed",
    ],
    [
      "the connected person cannot open the channel",
      () => {
        fake.state.channels = fake.state.channels.filter(
          ({ id }) => id !== PLANS,
        )
      },
      "channel_not_open",
    ],
    [
      "each message is deleted",
      () => {
        const deletedDateTime = "2026-12-01T11:00:00Z"
        fake.state.root = teamsMessage(ROOT, "", { deletedDateTime })
        fake.state.replies = [{ ...mentionMessage(), deletedDateTime }]
      },
      "mention_gone",
    ],
  ])("writes nothing when %s", async (_, change, errorCode) => {
    change()
    expect(await capture()).toEqual({ kind: "failed", errorCode })
    expect(await commits(shop)).toBe(0)
  })

  it("asks for a reconnect when Microsoft refuses the refresh token", async () => {
    fake.state.accessToken = "secret-access-other"
    fake.state.refusal = "invalid_grant"
    expect(await capture()).toEqual({ kind: "failed", errorCode: "reconnect" })
    expect((await load()).status).toBe("revoked")
    expect(await access()).toContain("Reconnect Microsoft Teams")

    // The reconnect keeps the binding, so a mention works again.
    fake.state.refusal = null
    fake.state.accessToken = "secret-access-new"
    const saved = await saveMicrosoftConnection({
      type: "teams",
      orgId: seed.orgId,
      env,
      connectionId: connection.id,
      account: { ...ACCOUNT, accountId: "another-owner", name: "Kim Doe" },
      tokens: {
        accessToken: "secret-access-new",
        refreshToken: "secret-refresh-new",
        accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
    })
    expect(saved).toMatchObject({ ok: true, isNew: false })
    expect((await capture()).kind).toBe("captured")
  })

  it("captures a mention that the list of replies does not have yet", async () => {
    fake.state.replies = []
    expect((await capture()).kind).toBe("captured")
    const text = await threadText()
    expect(text).toContain("messageCount: 2")
    expect(text).toContain("@ctxpipe")
  })

  it("needs a model only for a mention with words", async () => {
    fake.state.replies = [mentionMessage(MENTION, "what is this?")]
    expect(await capture()).toEqual({
      kind: "failed",
      errorCode: "model_not_configured",
    })
    expect(await commits(shop)).toBe(0)
  })

  it("keeps the captured files when the source goes away", async () => {
    await capture()
    await setSource(shop)
    const writes = await cleanupRemovedSources({
      orgId: seed.orgId,
      workspaceId: shop,
      revision: "f".repeat(40),
      removed: [
        {
          provider: "teams",
          connectionId: connection.id,
          scope: scopeOf(PLANS),
        },
      ],
      adapters: { teams: teamsSourceAdapter as never },
      write,
    })
    expect(writes).toEqual([])
    expect(await files(shop)).toEqual([`${THREAD_DIR}/thread.md`])
    expect(await capture()).toEqual({ kind: "failed", errorCode: "no_source" })
  })

  it("tells which channels of a source cannot work", async () => {
    expect(await access()).toBeNull()
    expect(await access(scopeOf(PLANS, SECRET_CHANNEL))).toEqual({
      okDetail: "The connected account cannot open the channel Plans.",
    })
    const [team] = scopeOf(PLANS).teams
    expect(
      await access({
        teams: [{ ...team, id: OPS_TEAM, name: "Operations" }],
      } as never),
    ).toContain("The team Operations is not connected")
    fake.state.channels = fake.state.channels.map((channel) => ({
      ...channel,
      isArchived: true,
    }))
    expect(await access()).toBe("The channel Plans is archived.")
    // Microsoft does not answer: this says nothing about the access.
    fake.state.failures = [{ match: /channels$/, status: 503, times: 9 }]
    expect(await access()).toBeNull()
  })
})
