import { describe, expect, it, vi } from "vitest"

import { useMswServer } from "../../../test/msw.js"
import { parseEnv } from "../../config/env.js"
import {
  fakeTeams,
  OPS_TEAM,
  PLANS,
  ROOT,
  SHOP_TEAM,
  SHOP_THREAD_ID,
  TEAMS_ENV,
  TENANT,
  teamsMessage,
} from "../../test/teams.js"
import type { MicrosoftGraph } from "../microsoft-graph/request.js"
import { teamsServiceUrl } from "./bot.js"
import {
  listOwnedTeams,
  listTeamsChannels,
  readTeamsThread,
  readTeamToBind,
  teamsAppGraph,
  teamsProvider,
} from "./client.js"

const server = useMswServer()
const env = parseEnv({
  DATABASE_URL: "postgres://localhost:5432/ctxpipe",
  AUTH_SECRET: "test-secret-with-more-than-32-characters",
  ...TEAMS_ENV,
})
const thread = { teamId: SHOP_TEAM, channelId: PLANS, rootId: ROOT }

async function setUp() {
  const fake = await fakeTeams()
  server.use(...fake.handlers)
  const person: MicrosoftGraph = {
    withToken: (call) => call(fake.state.accessToken),
    isInteractive: true,
    pausedUntil: 0,
  }
  return { ...fake, person, app: teamsAppGraph(env, TENANT) }
}

describe("Teams Graph client", () => {
  it("lists only the teams that the person owns, not each team of the person", async () => {
    const { person, state } = await setUp()
    expect(await listOwnedTeams(person)).toEqual([
      { id: SHOP_TEAM, name: "Web Shop" },
    ])
    state.owned = []
    expect(await listOwnedTeams(person)).toEqual([])
  })

  it("names a team with the id of its General channel", async () => {
    const { person, state } = await setUp()
    const team = { id: SHOP_TEAM, name: "Web Shop" }
    expect(await readTeamToBind(person, team)).toEqual({
      ...team,
      threadId: SHOP_THREAD_ID,
    })
    state.general.set(OPS_TEAM, "not a channel")
    await expect(
      readTeamToBind(person, { id: OPS_TEAM, name: "Operations" }),
    ).rejects.toThrow("unknown id")
  })

  it("marks the private and the archived channels", async () => {
    const { person, state } = await setUp()
    state.channels = [
      { id: PLANS, displayName: " Plans ", membershipType: "private" },
      { id: SHOP_THREAD_ID, displayName: "General", isArchived: true },
    ]
    expect(await listTeamsChannels(person, SHOP_TEAM)).toEqual([
      { id: PLANS, name: "Plans", isPrivate: true, isArchived: false },
      {
        id: SHOP_THREAD_ID,
        name: "General",
        isPrivate: false,
        isArchived: true,
      },
    ])
  })

  it("takes an email address out of the names, because a source file has them", async () => {
    const { person, state } = await setUp()
    state.joined.set(SHOP_TEAM, "Shop robin@example.com")
    state.channels = [
      { id: PLANS, displayName: "Ask kim@example.com" },
      { id: SHOP_THREAD_ID, displayName: "  " },
    ]
    expect(await listOwnedTeams(person)).toContainEqual({
      id: SHOP_TEAM,
      name: "Shop [email removed]",
    })
    expect(
      (await listTeamsChannels(person, SHOP_TEAM)).map(({ name }) => name),
    ).toEqual(["Ask [email removed]", "Channel"])
  })

  it("reads all replies of a thread, in the order of time", async () => {
    const { app, state } = await setUp()
    state.replies = Array.from({ length: 620 }, (_, index) =>
      teamsMessage(String(Number(ROOT) + 1000 + index), "<p>x</p>"),
    )
    const read = await readTeamsThread(app, thread)
    expect(read.messages).toHaveLength(621)
    expect(read.isCut).toBe(false)
    const ids = read.messages.map(({ id }) => Number(id))
    expect(ids).toEqual([...ids].sort((a, b) => a - b))
    // 13 pages, and one token for all requests.
    expect(
      state.requests.filter((line) => line.endsWith("/replies")),
    ).toHaveLength(13)
    expect(state.tokenRequests).toHaveLength(1)
  })

  it("keeps the replies that came before the time limit", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      const { app, state } = await setUp()
      state.replies = Array.from({ length: 120 }, (_, index) =>
        teamsMessage(String(Number(ROOT) + 1000 + index), "<p>x</p>"),
      )
      state.failures = [
        {
          // The third page comes after more than the limit of 30 minutes.
          match: {
            test: (line: string) => {
              const pages = state.requests.filter((sent) =>
                sent.endsWith("/replies"),
              ).length
              if (line.endsWith("/replies") && pages === 3)
                vi.setSystemTime(Date.now() + 61 * 60_000)
              return false
            },
          } as RegExp,
          status: 500,
        },
      ]
      const read = await readTeamsThread(app, thread)
      expect(read.isCut).toBe(true)
      expect(read.messages).toHaveLength(101)
    } finally {
      vi.useRealTimers()
    }
  })

  it("holds no text of Microsoft in an error", async () => {
    const { app, state } = await setUp()
    state.appTenants.clear()
    const error = await readTeamsThread(app, thread).catch((e: unknown) => e)
    expect(error).toMatchObject({ isNoAccess: true })
    expect(String((error as Error).stack)).not.toMatch(/private|secret-/)
  })

  it("is not configured without the tenant of the bot", () => {
    expect(teamsProvider.isConfigured?.(env)).toBe(true)
    expect(
      teamsProvider.isConfigured?.({
        ...env,
        MICROSOFT_TEAMS_BOT_TENANT_ID: undefined,
      }),
    ).toBe(false)
  })

  it.each([
    [
      "https://smba.trafficmanager.net/emea/",
      "https://smba.trafficmanager.net/emea",
    ],
    [
      "https://smba.infra.gcc.teams.microsoft.com/teams",
      "https://smba.infra.gcc.teams.microsoft.com/teams",
    ],
    ["http://smba.trafficmanager.net/emea/", null],
    ["https://smba.trafficmanager.net.evil.example/", null],
    ["https://smba.trafficmanager.net@evil.example/", null],
    ["https://smba.trafficmanager.net:8443/", null],
    ["https://smba.trafficmanager.net/?next=x", null],
    ["https://other.trafficmanager.net/", null],
    ["no url", null],
  ])("the service URL %s gives %s", (value, expected) => {
    expect(teamsServiceUrl(value)).toBe(expected)
  })
})
