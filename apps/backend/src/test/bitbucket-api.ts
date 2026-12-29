import { HttpResponse, http } from "msw"

const API = "https://api.bitbucket.org/2.0/repositories"

type FakeComment = {
  body: string
  author?: string
  deleted?: boolean
  pending?: boolean
  inline?: { path: string; from: number | null; to: number | null }
}

type FakePullRequest = {
  id: number
  state?: "OPEN" | "MERGED" | "DECLINED" | "SUPERSEDED"
  draft?: boolean
  updatedAt: string
  description?: string
  reason?: string
  comments?: FakeComment[]
  base?: string
  merge?: string
  source?: string
}

/**
 * Bitbucket Cloud as msw handlers: the pages of 50, the filters, and the
 * answers for a wrong token, a repository out of reach, a missing scope and a
 * used-up hour are those of the API (ADR-095). The people and the texts are
 * made up.
 */
export function bitbucketApi() {
  const fake = {
    /** The repositories, by name. */
    repositories: new Map<string, FakePullRequest[]>(),
    /** The repositories that each token reads. Another token gets a 401. */
    tokens: new Map<string, string[]>(),
    /** Tokens with no scope for pull requests. */
    withoutPullRequests: new Set<string>(),
    scopes: undefined as string | undefined,
    /** The API answers 429 when no request is left. */
    left: Number.POSITIVE_INFINITY,
    nearLimit: false,
    /** Pull requests whose comments answer with a 500. */
    broken: new Set<number>(),
    /** Lists that always give a next page, by name or pull request id. */
    endless: new Set<string | number>(),
    /** The requests with this in their URL fail. */
    failure: undefined as
      | { url: RegExp; how: 429 | 500 | 404 | "no answer" }
      | undefined,
    /** Each API request, for example `list acme/web 1`. */
    requests: [] as string[],
    /** Each token that Bitbucket got, on the API or on git. */
    received: [] as string[],
    gitChecks: 0,
    /** The changed paths of a compare, by `<source>..<target>`. */
    diffstats: new Map<string, string[]>(),
  }

  const answer = (
    request: Request,
    name: string,
    what: string,
    body: () => object,
  ) => {
    const token = (request.headers.get("authorization") ?? "").replace(
      "Bearer ",
      "",
    )
    fake.received.push(token)
    fake.requests.push(what)
    const reach = fake.tokens.get(token)
    if (!reach)
      return HttpResponse.json(
        { type: "error", error: { message: "Token is invalid" } },
        { status: 401 },
      )
    if (fake.left <= 0)
      return HttpResponse.text(
        "Rate limit for this resource has been exceeded",
        {
          status: 429,
        },
      )
    fake.left -= 1
    if (what.startsWith("list") && fake.withoutPullRequests.has(token))
      return HttpResponse.json({ type: "error" }, { status: 403 })
    if (!what.startsWith("workspace") && !reach.includes(name))
      return HttpResponse.json({ type: "error" }, { status: 404 })
    return HttpResponse.json(body(), {
      headers: {
        ...(fake.scopes ? { "x-oauth-scopes": fake.scopes } : {}),
        ...(fake.nearLimit ? { "x-ratelimit-nearlimit": "true" } : {}),
      },
    })
  }

  const handlers = [
    http.all(`${API}/*`, ({ request }) => {
      const { failure } = fake
      if (!failure?.url.test(decodeURIComponent(request.url))) return undefined
      // `fetch` throws, as at a timeout.
      return failure.how === "no answer"
        ? HttpResponse.error()
        : HttpResponse.json({}, { status: failure.how })
    }),
    http.get(`${API}/:workspace`, ({ request, params }) =>
      answer(request, "", `workspace ${params.workspace}`, () => {
        const reach =
          fake.tokens.get(
            (request.headers.get("authorization") ?? "").replace("Bearer ", ""),
          ) ?? []
        return {
          values: reach
            .filter((name) => name.startsWith(`${params.workspace}/`))
            .map((full_name) => ({ full_name })),
        }
      }),
    ),
    http.get(`${API}/:workspace/:name/refs/branches`, ({ request, params }) => {
      const name = `${params.workspace}/${params.name}`
      return answer(request, name, `branches ${name}`, () => ({ size: 1 }))
    }),
    http.get(`${API}/:workspace/:name/pullrequests`, ({ request, params }) => {
      const name = `${params.workspace}/${params.name}`
      const search = new URL(request.url).searchParams
      const states = search.getAll("state")
      const q = search.get("q")
      const ids = q?.startsWith("id=")
        ? q.split(" OR ").map((part) => Number(part.slice(3)))
        : undefined
      const [, order, limit = ""] =
        /^updated_on ([<>]=) (.+)$/.exec(q ?? "") ?? []
      const inRange = (time: string) =>
        !order ||
        (order === ">="
          ? Date.parse(time) >= Date.parse(limit)
          : Date.parse(time) <= Date.parse(limit))
      const oldestFirst = search.get("sort") === "updated_on"
      const pagelen = Number(search.get("pagelen") ?? 10)
      if (pagelen > 50)
        return HttpResponse.json(
          { type: "error", error: { message: "Invalid pagelen" } },
          { status: 400 },
        )
      const page = Number(search.get("page") ?? 1)
      return answer(
        request,
        name,
        `${oldestFirst ? "changes" : "list"} ${name} ${ids ? ids.join(",") : page}`,
        () => {
          const all = (fake.repositories.get(name) ?? [])
            .filter(({ state = "MERGED" }) => states.includes(state))
            .filter(({ id }) => !ids || ids.includes(id))
            .filter(({ updatedAt }) => inRange(updatedAt))
            .sort(
              (a, b) =>
                (Date.parse(b.updatedAt) - Date.parse(a.updatedAt)) *
                (oldestFirst ? -1 : 1),
            )
          const values = all
            .slice((page - 1) * pagelen, page * pagelen)
            .map((item) => ({
              id: item.id,
              title: `Pull request ${item.id}`,
              state: item.state ?? "MERGED",
              draft: item.draft ?? false,
              summary: { raw: item.description ?? "Text" },
              reason: item.reason ?? "",
              author: { display_name: "Robin Lee" },
              closed_by: { display_name: "Alex Kim" },
              participants: [
                {
                  role: "REVIEWER",
                  approved: true,
                  state: "approved",
                  user: { display_name: "Alex Kim" },
                },
              ],
              source: {
                branch: { name: `fix-${item.id}` },
                commit: item.source ? { hash: item.source } : null,
              },
              destination: {
                branch: { name: "main" },
                commit: item.base ? { hash: item.base } : null,
              },
              merge_commit: item.merge ? { hash: item.merge } : null,
              comment_count: item.comments?.length ?? 0,
              created_on: "2026-12-01T00:00:00.000000+00:00",
              updated_on: item.updatedAt,
              closed_on: item.updatedAt,
            }))
          return {
            size: fake.endless.has(name) ? 200 : all.length,
            pagelen,
            page,
            values,
            ...(all.length > page * pagelen || fake.endless.has(name)
              ? { next: "https://api.example.test/never-followed" }
              : {}),
          }
        },
      )
    }),
    http.get(
      `${API}/:workspace/:name/diffstat/:spec`,
      ({ request, params }) => {
        const name = `${params.workspace}/${params.name}`
        const spec = String(params.spec)
        const paths = fake.diffstats.get(spec)
        if (!paths) {
          fake.requests.push(`diffstat ${name} ${spec}`)
          return HttpResponse.json({ type: "error" }, { status: 404 })
        }
        return answer(request, name, `diffstat ${name} ${spec}`, () => ({
          values: paths.map((path) => ({ old: null, new: { path } })),
        }))
      },
    ),
    http.get(
      `${API}/:workspace/:name/pullrequests/:id/comments`,
      ({ request, params }) => {
        const name = `${params.workspace}/${params.name}`
        const id = Number(params.id)
        if (fake.broken.has(id)) {
          fake.requests.push(`comments ${name} ${id}`)
          return HttpResponse.json({ type: "error" }, { status: 500 })
        }
        const page = Number(new URL(request.url).searchParams.get("page") ?? 1)
        return answer(
          request,
          name,
          `comments ${name} ${id}${page > 1 ? ` ${page}` : ""}`,
          () => {
            const newestFirst = (
              fake.repositories.get(name)?.find((item) => item.id === id)
                ?.comments ?? []
            )
              .map((comment, index) => ({
                deleted: comment.deleted ?? false,
                pending: comment.pending ?? false,
                content: { raw: comment.body },
                user: { display_name: comment.author ?? "Alex Kim" },
                created_on: new Date(Date.UTC(2026, 11, 2) + index * 1000)
                  .toISOString()
                  .replace("Z", "000+00:00"),
                ...(comment.inline ? { inline: comment.inline } : {}),
              }))
              .reverse()
            return {
              values: newestFirst.slice((page - 1) * 100, page * 100),
              ...(newestFirst.length > page * 100 || fake.endless.has(id)
                ? { next: "https://api.example.test/never-followed" }
                : {}),
            }
          },
        )
      },
    ),
    http.get(
      "https://bitbucket.org/:workspace/:name/info/refs",
      ({ request, params }) => {
        fake.gitChecks += 1
        const basic = (request.headers.get("authorization") ?? "").replace(
          "Basic ",
          "",
        )
        const [username, token = ""] = Buffer.from(basic, "base64")
          .toString()
          .split(":")
        fake.received.push(token)
        const name = `${params.workspace}/${String(params.name).replace(/\.git$/, "")}`
        return username === "x-token-auth" &&
          fake.tokens.get(token)?.includes(name)
          ? HttpResponse.text("")
          : HttpResponse.text("", { status: 401 })
      },
    ),
  ]
  return { fake, handlers }
}
