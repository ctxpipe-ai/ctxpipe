import { z } from "zod"

import { assertNotInOrgDbContext } from "../../db/client.js"
import { GITLAB_ORIGIN } from "../../domain/workspace-sources/providers/git.js"
import { readBoundedJson } from "../connectors/bounded-json.js"

/** The token scopes of the connector (ADR-085): each one only reads. */
const GITLAB_REQUIRED_SCOPES = ["read_api", "read_repository"]

/** GitLab does not accept the access token any more (401). */
export class GitlabUnauthorizedError extends Error {
  constructor() {
    super("GitLab does not accept the access token")
    this.name = "GitlabUnauthorizedError"
  }
}

/**
 * One request to gitlab.com: a GET, or a POST when it has a `body`. On a rate
 * limit, wait for the time that GitLab gives and send the same request again,
 * at most four times and at most 30 seconds in all. Then the 429 answer goes
 * to the caller.
 */
export async function gitlabRequest(
  accessToken: string,
  path: string,
  body?: object,
): Promise<Response> {
  assertNotInOrgDbContext()
  let waitedMs = 0
  for (let attempt = 0; ; attempt += 1) {
    // Follow no redirect: the token stays on the GitLab API host.
    const response = await fetch(new URL(path, GITLAB_ORIGIN), {
      headers: {
        accept: "application/json",
        authorization: `Bearer ${accessToken}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      redirect: "manual",
      // GitLab stops a GraphQL query after 30 seconds.
      signal: AbortSignal.timeout(body ? 35_000 : 15_000),
    })
    if (response.status === 401) throw new GitlabUnauthorizedError()
    if (response.status !== 429 || attempt >= 4) return response
    const seconds = Number(response.headers.get("retry-after"))
    const delayMs = seconds > 0 ? seconds * 1000 : 500 * 2 ** attempt
    if (waitedMs + delayMs > 30_000) return response
    waitedMs += delayMs
    await new Promise((resolve) => setTimeout(resolve, delayMs))
  }
}

/** One GET on the REST API. */
function gitlabGet(
  accessToken: string,
  path: string,
  search: Record<string, string> = {},
): Promise<Response> {
  return gitlabRequest(
    accessToken,
    `/api/v4${path}?${new URLSearchParams(search)}`,
  )
}

export async function readGitlabJson<T>(
  response: Response,
  schema: z.ZodType<T>,
  what: string,
  maxBytes = 1024 * 1024,
): Promise<T> {
  if (!response.ok)
    throw new Error(`GitLab ${what} failed (${response.status})`)
  return schema.parse(await readBoundedJson(response, maxBytes))
}

/**
 * Check that the token is active, has the two read scopes only, and can read
 * the code of one project or more. Gives the reason to show the admin.
 */
export async function verifyGitlabToken(
  accessToken: string,
): Promise<
  | { ok: true; name: string; expiresAt: string | null }
  | { ok: false; error: string }
> {
  let response: Response
  try {
    // A project or group token is the personal token of a bot user, so `self`
    // answers for each token type.
    response = await gitlabGet(accessToken, "/personal_access_tokens/self")
  } catch (error) {
    if (error instanceof GitlabUnauthorizedError)
      return {
        ok: false,
        error:
          "GitLab does not accept this access token. Check that you copied all of it, and that it is not expired or revoked.",
      }
    throw error
  }
  const missing = (scopes: string[]) => ({
    ok: false as const,
    error: `Give the token these scopes: ${scopes.join(", ")}.`,
  })
  if (response.status === 403) return missing(GITLAB_REQUIRED_SCOPES)
  const token = await readGitlabJson(
    response,
    z.object({
      name: z.string(),
      scopes: z.array(z.string()),
      expires_at: z.string().nullish(),
    }),
    "token check",
  )
  const extra = token.scopes.filter(
    (scope) => !GITLAB_REQUIRED_SCOPES.includes(scope),
  )
  if (extra.length)
    return {
      ok: false,
      error: `Remove these scopes from the token: ${extra.join(", ")}. Use only ${GITLAB_REQUIRED_SCOPES.join(" and ")}.`,
    }
  const absent = GITLAB_REQUIRED_SCOPES.filter(
    (scope) => !token.scopes.includes(scope),
  )
  if (absent.length) return missing(absent)
  const projects = await readGitlabJson(
    await gitlabGet(accessToken, "/projects", {
      membership: "true",
      // Reporter: the lowest role that reads the code of a private project.
      min_access_level: "20",
      simple: "true",
      per_page: "1",
    }),
    z.array(z.unknown()),
    "project list",
  )
  if (!projects.length)
    return {
      ok: false,
      error:
        "The token cannot read the code of any project. Give it the Reporter role, or a higher role, in your group or project.",
    }
  return { ok: true, name: token.name, expiresAt: token.expires_at ?? null }
}

/**
 * True when the token can read the code of the project `projectPath`
 * (`group/subgroup/project`). The branch list needs the same role as a
 * clone, so a Guest of a private project gets false. After a rename or a
 * move, git still reads the old path, and the API answers with a redirect to
 * the numeric id of the project.
 */
export async function gitlabTokenReadsCode(
  accessToken: string,
  projectPath: string,
): Promise<boolean> {
  const branches = async (project: string) => {
    const response = await gitlabGet(
      accessToken,
      `/projects/${encodeURIComponent(project)}/repository/branches`,
      { per_page: "1" },
    )
    // The caller needs only the status and the headers.
    response.body?.cancel().catch(() => {})
    return response
  }
  let response = await branches(projectPath)
  const movedTo = response.headers
    .get("location")
    ?.match(/^https:\/\/gitlab\.com\/api\/v4\/projects\/(\d+)\//)?.[1]
  if (response.status === 301 && movedTo) response = await branches(movedTo)
  if (response.ok) return true
  if (response.status === 403 || response.status === 404) return false
  throw new Error(`GitLab project check failed (${response.status})`)
}

/** The paths of a list, at most 1,000: a person selects from it. */
async function listPaths<T>(
  accessToken: string,
  path: string,
  search: Record<string, string>,
  schema: z.ZodType<T>,
): Promise<T[]> {
  const items: T[] = []
  for (let page = 1; page <= 10; page += 1) {
    const read = await readGitlabJson(
      await gitlabGet(accessToken, path, {
        ...search,
        // Reporter reads the merge requests of a private project.
        min_access_level: "20",
        per_page: "100",
        page: String(page),
      }),
      z.array(schema),
      "list",
      8 * 1024 * 1024,
    )
    items.push(...read)
    if (read.length < 100) break
  }
  return items
}

/** The projects and groups that a source can select, by their full path. */
export async function listGitlabCatalog(
  accessToken: string,
): Promise<{ projects: string[]; groups: string[] }> {
  const [projects, groups] = await Promise.all([
    listPaths(
      accessToken,
      "/projects",
      {
        membership: "true",
        archived: "false",
        simple: "true",
        order_by: "last_activity_at",
      },
      z.object({ path_with_namespace: z.string() }),
    ),
    listPaths(accessToken, "/groups", {}, z.object({ full_path: z.string() })),
  ])
  return {
    projects: projects.map((project) => project.path_with_namespace),
    groups: groups.map((group) => group.full_path),
  }
}
