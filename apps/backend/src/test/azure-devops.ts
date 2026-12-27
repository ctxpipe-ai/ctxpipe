import { HttpResponse, http, type HttpResponseResolver } from "msw"

/**
 * An Azure DevOps and a Microsoft Entra that msw serves, with the answers of
 * the documentation (ADR-089). Each test changes the fields.
 */
export const SHOP = "11111111-2222-4333-8444-000000000001"
export const APP = "11111111-2222-4333-8444-000000000002"
export const TENANT = "aaaaaaaa-bbbb-4ccc-8ddd-000000000001"
export const OTHER_TENANT = "aaaaaaaa-bbbb-4ccc-8ddd-000000000002"
export const PERSON = "aaaaaaaa-bbbb-4ccc-8ddd-000000000003"
export const SCREENSHOT = "99999999-2222-4333-8444-000000000001"
export const WIKI = "77777777-2222-4333-8444-000000000001"
export const ENTRA_CLIENT_ID = "aaaaaaaa-bbbb-4ccc-8ddd-00000000000c"

const RESOURCE = "499b84ac-1321-427f-aa17-267ca6975798"

type FakeItem = {
  projectId: string
  changed: string
  fields?: Record<string, unknown>
  relations?: Array<Record<string, unknown>>
  comments?: Array<{ text: string; format?: string }>
}

export function fakeAzureDevOps() {
  const state = {
    accessToken: "secret-access-1",
    issued: 1,
    /** What Entra answers to a token request, when it refuses it. */
    refusal: null as string | null,
    tenantId: TENANT,
    accountId: PERSON,
    scope: ["vso.work", "vso.wiki", "vso.profile"]
      .map((scope) => `${RESOURCE}/${scope}`)
      .join(" "),
    tokenRequests: [] as Array<{ url: string; body: URLSearchParams }>,
    organizations: ["Acme"],
    projects: new Map([
      [SHOP, "Web Shop"],
      [APP, "Mobile App"],
    ]),
    now: "2026-12-01T10:00:00Z",
    items: new Map<number, FakeItem>(),
    /** The ids in the recycle bin. */
    deleted: new Set<number>(),
    /** Work items that a list gives, but a batch read leaves out. */
    omitted: new Set<number>(),
    /** The ids of each batch read. */
    batches: [] as number[][],
    pages: new Map<number, { path: string; content: string }>(),
    /** The requests, as `<method> <path after the organization>`. */
    requests: [] as string[],
    /** A status for each request whose line matches. */
    failures: [] as Array<{ match: RegExp; status: number }>,
    retryAfter: null as string | null,
  }

  const idToken = () =>
    [
      { alg: "none" },
      {
        aud: ENTRA_CLIENT_ID,
        tid: state.tenantId,
        oid: state.accountId,
        name: "Robin Lee robin@example.com",
        preferred_username: "robin@example.com",
      },
    ]
      .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
      .join(".")

  const api =
    (resolver: HttpResponseResolver): HttpResponseResolver =>
    async (info) => {
      const url = new URL(info.request.url)
      const line = `${info.request.method} ${url.pathname.replace(/^\/acme/, "")}`
      state.requests.push(line)
      if (
        info.request.headers.get("authorization") !==
        `Bearer ${state.accessToken}`
      )
        // Azure DevOps answers a bad token with its sign-in page.
        return new HttpResponse("<html>Sign in</html>", { status: 203 })
      const failure = state.failures.find(({ match }) => match.test(line))
      if (failure)
        return HttpResponse.json(
          { message: "TF000: robin@example.com" },
          // A short wait before the next try, so that a test is fast.
          { status: failure.status, headers: { "retry-after": "0.01" } },
        )
      const answer = await resolver(info)
      if (state.retryAfter && answer instanceof Response)
        answer.headers.set("retry-after", state.retryAfter)
      return answer
    }

  const project = "https://dev.azure.com/acme/:project/_apis"
  const handlers = [
    http.post(
      "https://login.microsoftonline.com/:tenant/oauth2/v2.0/token",
      async ({ request }) => {
        state.tokenRequests.push({
          url: request.url,
          body: new URLSearchParams(await request.text()),
        })
        if (state.refusal)
          return HttpResponse.json(
            {
              error: state.refusal,
              error_description: "AADSTS50173: robin@example.com",
              error_codes: [50173],
            },
            { status: 400 },
          )
        state.issued += 1
        state.accessToken = `secret-access-${state.issued}`
        return HttpResponse.json({
          token_type: "Bearer",
          access_token: state.accessToken,
          refresh_token: `secret-refresh-${state.issued}`,
          id_token: idToken(),
          expires_in: 4000,
          scope: state.scope,
        })
      },
    ),
    http.get(
      "https://app.vssps.visualstudio.com/_apis/profile/profiles/me",
      api(() => HttpResponse.json({ id: PERSON })),
    ),
    http.get(
      "https://app.vssps.visualstudio.com/_apis/accounts",
      api(() =>
        HttpResponse.json({
          count: state.organizations.length,
          value: state.organizations.map((accountName) => ({ accountName })),
        }),
      ),
    ),
    http.get(
      "https://dev.azure.com/acme/_apis/projects",
      api(({ request }) => {
        const query = new URL(request.url).searchParams
        const skip = Number(query.get("$skip"))
        const value = [...state.projects]
          .map(([id, name]) => ({ id, name, state: "wellFormed" }))
          .slice(skip, skip + 100)
        return HttpResponse.json({ count: value.length, value })
      }),
    ),
    http.get(
      "https://dev.azure.com/acme/_apis/projects/:id",
      api(({ params }) => {
        const id = String(params.id)
        const name = state.projects.get(id)
        return name
          ? HttpResponse.json({ id, name })
          : HttpResponse.json({ message: "TF200016" }, { status: 404 })
      }),
    ),
    http.post(
      `${project}/wit/wiql`,
      api(async ({ request, params }) => {
        const { query } = (await request.json()) as { query: string }
        const after = Number(/\[System\.Id\] > (\d+)/.exec(query)?.[1])
        const since = /\[System\.ChangedDate\] >= '([^']+)'/.exec(query)?.[1]
        const top = Number(new URL(request.url).searchParams.get("$top"))
        const ids = [...state.items]
          .filter(
            ([id, item]) =>
              item.projectId === params.project &&
              id > after &&
              (!since || item.changed >= since),
          )
          .map(([id]) => id)
          .sort((a, b) => a - b)
          .slice(0, top)
        return HttpResponse.json({
          queryType: "flat",
          asOf: state.now,
          workItems: ids.map((id) => ({ id, url: `https://x.test/${id}` })),
        })
      }),
    ),
    http.get(
      `${project}/wit/recyclebin`,
      api(() =>
        HttpResponse.json({
          value: [...state.deleted].map((id) => ({ id: String(id) })),
        }),
      ),
    ),
    ...[project, "https://dev.azure.com/acme/_apis"].map((path) =>
      http.post(
        `${path}/wit/workitemsbatch`,
        api(async ({ request }) => {
          const body = (await request.json()) as {
            ids: number[]
            $expand: string
            errorPolicy: string
          }
          if (body.ids.length > 200 || body.errorPolicy !== "Omit")
            return HttpResponse.json({}, { status: 400 })
          state.batches.push(body.ids)
          return HttpResponse.json({
            count: body.ids.length,
            value: body.ids.map((id) => {
              const item = state.items.get(id)
              return item && !state.omitted.has(id)
                ? {
                    id,
                    rev: 1,
                    fields: {
                      "System.Title": `Item ${id}`,
                      "System.WorkItemType": "User Story",
                      "System.TeamProject": state.projects.get(item.projectId),
                      "System.State": "Active",
                      "System.CreatedDate": "2026-11-01T08:00:00Z",
                      "System.ChangedDate": item.changed,
                      "System.CommentCount": item.comments?.length ?? 0,
                      ...item.fields,
                    },
                    relations: item.relations,
                  }
                : null
            }),
          })
        }),
      ),
    ),
    http.get(
      `${project}/wit/workItems/:id/comments`,
      api(({ params }) =>
        HttpResponse.json({
          comments: (state.items.get(Number(params.id))?.comments ?? []).map(
            (comment, index) => ({
              id: index + 1,
              createdBy: {
                displayName: "Sam Park",
                uniqueName: "sam@example.com",
              },
              createdDate: "2026-11-02T08:00:00Z",
              format: "html",
              ...comment,
            }),
          ),
        }),
      ),
    ),
    http.get(
      `${project}/wit/attachments/:id`,
      api(() => HttpResponse.arrayBuffer(new Uint8Array([1, 2, 3]).buffer)),
    ),
    http.get(
      `${project}/wiki/wikis`,
      api(() =>
        HttpResponse.json({
          value: state.pages.size
            ? [
                {
                  id: WIKI,
                  name: "Shop.wiki",
                  type: "projectWiki",
                  versions: [{ version: "wikiMaster" }],
                },
              ]
            : [],
        }),
      ),
    ),
    http.post(
      `${project}/wiki/wikis/:wiki/pagesbatch`,
      api(async ({ request }) => {
        const { continuationToken } = (await request.json()) as {
          continuationToken?: string
        }
        const start = Number(continuationToken ?? 0)
        const all = [...state.pages].map(([id, { path }]) => ({ id, path }))
        // Two pages in each answer, to test the paging.
        return HttpResponse.json(
          { value: all.slice(start, start + 2) },
          {
            headers:
              start + 2 < all.length
                ? { "x-ms-continuationtoken": String(start + 2) }
                : {},
          },
        )
      }),
    ),
    http.get(
      `${project}/wiki/wikis/:wiki/pages`,
      api(({ request }) => {
        const path = new URL(request.url).searchParams.get("path")
        const page = [...state.pages.values()].find(
          (candidate) => candidate.path === path,
        )
        return page
          ? HttpResponse.json({ path, content: page.content })
          : HttpResponse.json({}, { status: 404 })
      }),
    ),
  ]
  return { state, handlers }
}
