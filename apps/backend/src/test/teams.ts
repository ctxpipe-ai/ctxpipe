import { randomUUID } from "node:crypto"

import { exportJWK, generateKeyPair, SignJWT } from "jose"
import { HttpResponse, http, type HttpResponseResolver } from "msw"

/**
 * A Microsoft Entra, a Microsoft Graph and a Bot Connector that msw serves,
 * with the answers of the documentation (ADR-091). Each test changes `state`.
 */
const ENTRA_CLIENT_ID = "aaaaaaaa-bbbb-4ccc-8ddd-00000000000c"
const BOT_TENANT = "aaaaaaaa-bbbb-4ccc-8ddd-0000000000b0"
/** New in each test file: one team has one connection in the database. */
export const TENANT = randomUUID()
export const OTHER_TENANT = randomUUID()
const PERSON = "aaaaaaaa-bbbb-4ccc-8ddd-000000000003"
export const SHOP_TEAM = "11111111-2222-4333-8444-000000000001"
export const OPS_TEAM = "11111111-2222-4333-8444-000000000002"
export const SHOP_THREAD_ID = "19:shopGeneral@thread.tacv2"
const OPS_THREAD_ID = "19:opsGeneral@thread.tacv2"
export const PLANS = "19:shopPlans@thread.tacv2"
export const SECRET_CHANNEL = "19:shopSecret@thread.tacv2"
export const SERVICE_URL = "https://smba.trafficmanager.net/emea/"
/** 1 December 2026, 10:00 UTC. */
export const ROOT = "1796119200000"
export const MENTION = "1796119500000"

export const TEAMS_ENV = {
  MICROSOFT_ENTRA_CLIENT_ID: ENTRA_CLIENT_ID,
  MICROSOFT_ENTRA_CLIENT_SECRET: "secret-client",
  MICROSOFT_TEAMS_BOT_TENANT_ID: BOT_TENANT,
}

/** The first bytes of a PNG file. */
export const PNG = Buffer.from("\x89PNG\r\n\x1a\nfixture-image", "latin1")

type FakeMessage = Record<string, unknown> & { id: string }

export const teamsMessage = (
  id: string,
  content: string,
  extra: Record<string, unknown> = {},
): FakeMessage => ({
  id,
  messageType: "message",
  createdDateTime: new Date(Number(id)).toISOString(),
  deletedDateTime: null,
  subject: null,
  webUrl: `https://teams.microsoft.com/l/message/${encodeURIComponent(PLANS)}/${id}?groupId=${SHOP_TEAM}&tenantId=${TENANT}&createdTime=${id}&parentMessageId=${ROOT}`,
  from: {
    user: { displayName: "Sam Park", id: PERSON },
    application: null,
  },
  body: { contentType: "html", content },
  attachments: [],
  ...extra,
})

export const mentionMessage = (id = MENTION, text = "") =>
  teamsMessage(id, `<p><at id="0">ctxpipe</at>&nbsp;${text}</p>`, {
    mentions: [
      {
        id: 0,
        mentionText: "ctxpipe",
        mentioned: {
          user: null,
          application: {
            id: ENTRA_CLIENT_ID,
            displayName: "ctxpipe",
            applicationIdentityType: "bot",
          },
        },
      },
    ],
  })

/** The signing keys of the Bot Connector, for a test that sends a request. */
let signingKeys: Promise<Record<"teams" | "direct", CryptoKeyPair>> | undefined
const connectorKeys = () => {
  signingKeys ??= Promise.all([
    generateKeyPair("RS256"),
    generateKeyPair("RS256"),
  ]).then(([teams, direct]) => ({ teams, direct }))
  return signingKeys
}

export async function fakeTeams() {
  const state = {
    tenantId: TENANT,
    accountId: PERSON,
    accessToken: "secret-access-1",
    issued: 1,
    /** What Entra answers to a refresh, when it refuses it. */
    refusal: null as string | null,
    /** What Entra answers to the app alone, when it refuses it. */
    appRefusal: null as string | null,
    tokenRequests: [] as Array<{ tenant: string; body: URLSearchParams }>,
    owned: [SHOP_TEAM],
    joined: new Map([
      [SHOP_TEAM, "Web Shop"],
      [OPS_TEAM, "Operations"],
    ]),
    general: new Map([
      [SHOP_TEAM, SHOP_THREAD_ID],
      [OPS_TEAM, OPS_THREAD_ID],
    ]),
    /** The channels that the person can open. */
    channels: [
      {
        id: SHOP_THREAD_ID,
        displayName: "General",
        membershipType: "standard",
      },
      { id: PLANS, displayName: "Plans", membershipType: "standard" },
    ] as Array<Record<string, unknown> & { id: string }>,
    /** The tenants where a team has the app with its permission. */
    appTenants: new Set([TENANT]),
    root: teamsMessage(ROOT, "<p>We keep Postgres.</p>", {
      subject: "Database choice",
      webUrl: `https://teams.microsoft.com/l/message/${encodeURIComponent(PLANS)}/${ROOT}?groupId=${SHOP_TEAM}&tenantId=${TENANT}&createdTime=${ROOT}&parentMessageId=${ROOT}`,
    }) as FakeMessage | null,
    replies: [mentionMessage()] as FakeMessage[],
    hosted: new Map<string, Buffer>(),
    /** The messages of the bot, by id. */
    sent: new Map<string, string>(),
    /** Each write of the bot, as `<method> <conversation>: <text>`. */
    writes: [] as string[],
    /** The requests, as `<method> <path>`. */
    requests: [] as string[],
    /** A status for each request whose line matches, at most `times` times. */
    failures: [] as Array<{ match: RegExp; status: number; times?: number }>,
  }

  /** A JWT with the claims of a request token of the Bot Connector. */
  const requestToken = async (
    claims: Record<string, unknown> = {},
    options: { kid?: "teams" | "direct"; signWith?: CryptoKey } = {},
  ) => {
    const now = Math.floor(Date.now() / 1000)
    const kid = options.kid ?? "teams"
    return new SignJWT({
      iss: "https://api.botframework.com",
      aud: ENTRA_CLIENT_ID,
      nbf: now - 10,
      exp: now + 3600,
      serviceurl: SERVICE_URL,
      ...claims,
    })
      .setProtectedHeader({ alg: "RS256", kid })
      .sign(options.signWith ?? (await connectorKeys())[kid].privateKey)
  }

  /** The body that Teams sends for a message in a channel. */
  const activity = (
    over: {
      tenant?: string
      team?: string
      channel?: string
      root?: string
      id?: string
      mentions?: boolean
      extra?: Record<string, unknown>
    } = {},
  ) => {
    const channel = over.channel ?? PLANS
    const tenant = over.tenant ?? TENANT
    return {
      type: "message",
      id: over.id ?? MENTION,
      channelId: "msteams",
      serviceUrl: SERVICE_URL,
      from: { id: "29:person", name: "Sam Park", aadObjectId: PERSON },
      recipient: { id: `28:${ENTRA_CLIENT_ID}`, name: "ctxpipe" },
      conversation: {
        isGroup: true,
        conversationType: "channel",
        tenantId: tenant,
        id: `${channel};messageid=${over.root ?? ROOT}`,
      },
      text: "<at>ctxpipe</at> private-words-of-a-person",
      entities:
        over.mentions === false
          ? []
          : [
              {
                type: "mention",
                text: "<at>ctxpipe</at>",
                mentioned: { id: `28:${ENTRA_CLIENT_ID}`, name: "ctxpipe" },
              },
            ],
      channelData: {
        tenant: { id: tenant },
        team: { id: over.team ?? SHOP_THREAD_ID },
        channel: { id: channel },
      },
      ...over.extra,
    }
  }

  const idToken = () =>
    [
      { alg: "none" },
      {
        aud: ENTRA_CLIENT_ID,
        tid: state.tenantId,
        oid: state.accountId,
        name: "Robin Lee",
      },
    ]
      .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
      .join(".")

  const failureOf = (line: string) => {
    state.requests.push(line)
    const failure = state.failures.find(
      ({ match, times }) => match.test(line) && (times ?? 1) > 0,
    )
    if (!failure) return null
    if (failure.times) failure.times -= 1
    return HttpResponse.json(
      { error: { code: "x", message: "private text of Microsoft" } },
      // A short wait before the next try, so that a test is fast.
      { status: failure.status, headers: { "retry-after": "0.01" } },
    )
  }
  const appToken = (tenant: string) => `secret-app-${tenant}`
  const graph =
    (as: "person" | "app", resolver: HttpResponseResolver) =>
    async (info: Parameters<HttpResponseResolver>[0]) => {
      const { pathname } = new URL(info.request.url)
      const failure = failureOf(
        `${info.request.method} ${decodeURIComponent(pathname)}`,
      )
      if (failure) return failure
      const authorization = info.request.headers.get("authorization")
      if (as === "person")
        return authorization === `Bearer ${state.accessToken}`
          ? resolver(info)
          : new HttpResponse(null, { status: 401 })
      // The app reads a team only with a token of the tenant of the team.
      return state.appTenants.has(TENANT) &&
        authorization === `Bearer ${appToken(TENANT)}`
        ? resolver(info)
        : HttpResponse.json(
            { error: { code: "Forbidden", message: "private text" } },
            { status: 403 },
          )
    }

  const G = "https://graph.microsoft.com/v1.0"
  const thread = `${G}/teams/${SHOP_TEAM}/channels/:channel/messages/:root`
  const image: HttpResponseResolver = ({ params }) => {
    const bytes = state.hosted.get(String(params.hosted))
    return bytes
      ? HttpResponse.arrayBuffer(new Uint8Array(bytes).buffer)
      : new HttpResponse(null, { status: 404 })
  }
  const handlers = [
    http.get(
      "https://login.botframework.com/v1/.well-known/openidconfiguration",
      () =>
        HttpResponse.json({
          issuer: "https://api.botframework.com",
          jwks_uri: "https://login.botframework.com/v1/.well-known/keys",
          id_token_signing_alg_values_supported: ["RS256"],
        }),
    ),
    http.get("https://login.botframework.com/v1/.well-known/keys", async () => {
      const { teams, direct } = await connectorKeys()
      return HttpResponse.json({
        keys: [
          {
            ...(await exportJWK(teams.publicKey)),
            kid: "teams",
            endorsements: ["msteams"],
          },
          {
            ...(await exportJWK(direct.publicKey)),
            kid: "direct",
            endorsements: ["directline"],
          },
        ],
      })
    }),
    http.post(
      "https://login.microsoftonline.com/:tenant/oauth2/v2.0/token",
      async ({ request, params }) => {
        const tenant = String(params.tenant)
        const body = new URLSearchParams(await request.text())
        state.tokenRequests.push({ tenant, body })
        const isApp = body.get("grant_type") === "client_credentials"
        const refusal = isApp ? state.appRefusal : state.refusal
        if (refusal)
          return HttpResponse.json(
            { error: refusal, error_description: "robin@example.com" },
            { status: 400 },
          )
        if (isApp)
          return HttpResponse.json({
            token_type: "Bearer",
            expires_in: 3600,
            access_token: appToken(tenant),
          })
        state.issued += 1
        state.accessToken = `secret-access-${state.issued}`
        return HttpResponse.json({
          token_type: "Bearer",
          access_token: state.accessToken,
          refresh_token: `secret-refresh-${state.issued}`,
          id_token: idToken(),
          expires_in: 4000,
          scope: ["User.Read", "Team.ReadBasic.All", "Channel.ReadBasic.All"]
            .map((scope) => `https://graph.microsoft.com/${scope}`)
            .join(" "),
        })
      },
    ),
    http.get(
      `${G}/me/ownedObjects`,
      graph("person", () =>
        HttpResponse.json({
          value: [
            { "@odata.type": "#microsoft.graph.application", id: OPS_TEAM },
            ...state.owned.map((id) => ({
              "@odata.type": "#microsoft.graph.group",
              id,
              displayName: null,
            })),
          ],
        }),
      ),
    ),
    http.get(
      `${G}/me/joinedTeams`,
      graph("person", () =>
        HttpResponse.json({
          value: [...state.joined].map(([id, displayName]) => ({
            id,
            displayName,
          })),
        }),
      ),
    ),
    http.get(
      `${G}/teams/:team/primaryChannel`,
      graph("person", ({ params }) =>
        HttpResponse.json({
          id: state.general.get(String(params.team)),
          displayName: "General",
        }),
      ),
    ),
    http.get(
      `${G}/teams/${SHOP_TEAM}/channels`,
      graph("person", () => HttpResponse.json({ value: state.channels })),
    ),
    http.get(
      thread,
      graph("app", () =>
        state.root
          ? HttpResponse.json(state.root)
          : HttpResponse.json({}, { status: 404 }),
      ),
    ),
    http.get(
      `${thread}/replies`,
      graph("app", ({ request }) => {
        const url = new URL(request.url)
        const top = Number(url.searchParams.get("$top"))
        const skip = Number(url.searchParams.get("$skiptoken") ?? 0)
        if (top !== 50) return HttpResponse.json({}, { status: 400 })
        // The newest reply is the first one.
        const all = [...state.replies].reverse()
        url.searchParams.set("$skiptoken", String(skip + top))
        return HttpResponse.json({
          value: all.slice(skip, skip + top),
          ...(skip + top < all.length ? { "@odata.nextLink": url.href } : {}),
        })
      }),
    ),
    http.get(
      `${thread}/replies/:reply`,
      graph("app", ({ params }) =>
        params.reply === MENTION
          ? HttpResponse.json(mentionMessage())
          : HttpResponse.json({}, { status: 404 }),
      ),
    ),
    http.get(`${thread}/hostedContents/:hosted/:value`, graph("app", image)),
    http.get(
      `${thread}/replies/:reply/hostedContents/:hosted/:value`,
      graph("app", image),
    ),
    ...(["post", "put"] as const).map((method) =>
      http[method](
        `https://smba.trafficmanager.net/emea/v3/conversations/:conversation/activities${method === "put" ? "/:id" : ""}`,
        async ({ request, params }) => {
          const conversation = decodeURIComponent(String(params.conversation))
          const failure = failureOf(`${request.method} bot ${conversation}`)
          if (failure) return failure
          if (
            request.headers.get("authorization") !==
            `Bearer ${appToken(BOT_TENANT)}`
          )
            return new HttpResponse(null, { status: 401 })
          const { text } = (await request.json()) as { text: string }
          const id = params.id ? String(params.id) : `bot-${state.sent.size}`
          state.sent.set(id, text)
          state.writes.push(`${request.method} ${conversation}: ${text}`)
          return HttpResponse.json({ id })
        },
      ),
    ),
  ]
  return { state, handlers, requestToken, activity }
}
