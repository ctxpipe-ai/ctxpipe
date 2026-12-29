import { z } from "zod"

import { assertNotInOrgDbContext } from "../../db/client.js"
import { BITBUCKET_ORIGIN } from "../../domain/workspace-sources/providers/git.js"
import { readBoundedJson } from "../connectors/bounded-json.js"

/** The user name that git sends with each kind of token (ADR-095). */
export const BITBUCKET_GIT_USERNAME = "x-token-auth"

/** Bitbucket does not accept the access token any more (401). */
export class BitbucketUnauthorizedError extends Error {
  constructor() {
    super("Bitbucket does not accept the access token")
    this.name = "BitbucketUnauthorizedError"
  }
}

/** The hour of the token, or the part of it for ctxpipe, has no request left. */
export class BitbucketRateLimitError extends Error {
  constructor() {
    super("The hourly limit of Bitbucket requests is used up")
    this.name = "BitbucketRateLimitError"
  }
}

/**
 * One GET on the API. Bitbucket accepts each kind of token as a Bearer token,
 * also an API token, which then needs no email address:
 * https://support.atlassian.com/bitbucket-cloud/docs/using-api-tokens/
 * ("Using Bearer authentication"). Bitbucket gives no time to wait with a 429, so the
 * client does not wait: the sync stops and goes on in a later run.
 */
export async function bitbucketGet(
  accessToken: string,
  path: string,
  search: ReadonlyArray<readonly [string, string]> = [],
): Promise<Response> {
  assertNotInOrgDbContext()
  const url = new URL(`https://api.bitbucket.org/2.0${path}`)
  url.search = new URLSearchParams(
    search.map(([name, value]) => [name, value]),
  ).toString()
  // Follow no redirect: the token stays on the API host of Bitbucket.
  const response = await fetch(url, {
    headers: {
      accept: "application/json",
      authorization: `Bearer ${accessToken}`,
    },
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
  })
  if (response.status === 401) throw new BitbucketUnauthorizedError()
  if (response.status === 429) throw new BitbucketRateLimitError()
  return response
}

/** True when the token does not reach the item: it is gone, moved or private. */
export function isBitbucketNotFound(response: Response): boolean {
  return (
    [403, 404, 410].includes(response.status) ||
    (response.status >= 300 && response.status < 400)
  )
}

export async function readBitbucketJson<T>(
  response: Response,
  schema: z.ZodType<T>,
  what: string,
): Promise<T> {
  if (!response.ok) {
    response.body?.cancel().catch(() => {})
    throw new Error(`Bitbucket ${what} failed (${response.status})`)
  }
  return schema.parse(await readBoundedJson(response, 32 * 1024 * 1024))
}

/** The status and the headers only. */
async function probe(
  accessToken: string,
  path: string,
  search: ReadonlyArray<readonly [string, string]>,
) {
  const response = await bitbucketGet(accessToken, path, search)
  response.body?.cancel().catch(() => {})
  return response
}

/** Take one API request of the connection. False when the hour has none left. */
type TakeRequest = () => Promise<boolean>

const branchesPath = (repository: string) =>
  `/repositories/${repository}/refs/branches`

/**
 * Check that the token reads the code and the pull requests of `repository`,
 * and that it has no scope that writes. The check needs no list and no account
 * scope, so it works for the token of one repository too. Gives the reason to
 * show the admin, or null.
 */
export async function verifyBitbucketToken(
  accessToken: string,
  repository: string,
  take: TakeRequest,
): Promise<string | null> {
  const search = [
    ["pagelen", "1"],
    ["fields", "size"],
  ] as const
  let code: Response
  let pullRequests: Response
  try {
    if (!(await take())) throw new BitbucketRateLimitError()
    code = await probe(accessToken, branchesPath(repository), search)
    if (!(await take())) throw new BitbucketRateLimitError()
    pullRequests = await probe(
      accessToken,
      `/repositories/${repository}/pullrequests`,
      search,
    )
  } catch (error) {
    if (error instanceof BitbucketUnauthorizedError)
      return "Bitbucket does not accept this access token. Check that you copied all of it, and that it is not expired or revoked."
    if (error instanceof BitbucketRateLimitError)
      return "Bitbucket has no request left for ctxpipe in this hour. Try again later."
    throw error
  }
  // The docs of Bitbucket do not describe this header. Without it, ctxpipe
  // cannot see the scopes. Only the two that ctxpipe needs are good, in the
  // names of an access token and of an API token:
  // https://developer.atlassian.com/cloud/bitbucket/rest/intro/
  const extra = [
    ...new Set(
      [code, pullRequests].flatMap(({ headers }) =>
        (headers.get("x-oauth-scopes") ?? "").split(/[\s,]+/).filter(Boolean),
      ),
    ),
  ].filter(
    (scope) =>
      !/^(repository|pullrequest|read:(repository|pullrequest):bitbucket)$/.test(
        scope,
      ),
  )
  if (extra.length)
    return `Remove these scopes from the token: ${extra.join(", ")}. ctxpipe only reads.`
  if (code.status === 403)
    return "The token cannot read the code. Give it the scope to read repositories."
  if (pullRequests.status === 403)
    return "The token cannot read the pull requests. Give it the scope to read pull requests."
  if (isBitbucketNotFound(code) || isBitbucketNotFound(pullRequests))
    return `The token cannot read ${repository} on Bitbucket. Check the name, and that the token has access to it.`
  if (!code.ok || !pullRequests.ok)
    throw new Error(
      `Bitbucket token check failed (${code.status}, ${pullRequests.status})`,
    )
  return null
}

/**
 * True when the token can clone `repository`. Git over HTTPS has its own limit
 * of 60,000 requests an hour. It gives a 401 for a wrong token and for a
 * repository out of reach alike.
 */
export async function bitbucketGitReads(
  accessToken: string,
  repository: string,
): Promise<boolean> {
  assertNotInOrgDbContext()
  const git = await fetch(
    `${BITBUCKET_ORIGIN}/${repository}.git/info/refs?service=git-upload-pack`,
    {
      headers: {
        authorization: `Basic ${Buffer.from(`${BITBUCKET_GIT_USERNAME}:${accessToken}`).toString("base64")}`,
        // Version 2 answers with its features only, not with each branch.
        "git-protocol": "version=2",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    },
  )
  git.body?.cancel().catch(() => {})
  if (git.ok) return true
  if (git.status >= 500 || git.status === 429)
    throw new Error(`Bitbucket git check failed (${git.status})`)
  return false
}

/** Throws {@link BitbucketUnauthorizedError} when the token ended. */
export async function checkBitbucketToken(
  accessToken: string,
  repository: string,
  take: TakeRequest,
): Promise<void> {
  if (!(await take())) throw new BitbucketRateLimitError()
  const response = await probe(accessToken, branchesPath(repository), [
    ["pagelen", "1"],
    ["fields", "size"],
  ])
  if (!response.ok && !isBitbucketNotFound(response))
    throw new Error(`Bitbucket token check failed (${response.status})`)
}

/**
 * True when the token can clone `repository`. When git refuses, one API request
 * tells if the repository is out of reach or the token ended.
 */
export async function bitbucketTokenReadsCode(
  accessToken: string,
  repository: string,
  take: TakeRequest,
): Promise<boolean> {
  if (await bitbucketGitReads(accessToken, repository)) return true
  await checkBitbucketToken(accessToken, repository, take)
  return false
}

/**
 * The repositories of the workspace of `repository` that the token reads, at
 * most 1,000, the last changed first. A token of one repository may get no
 * list, so `repository` is always in it.
 */
export async function listBitbucketRepositories(
  accessToken: string,
  repository: string,
  take: TakeRequest,
): Promise<string[]> {
  const names = new Set([repository])
  const [workspace] = repository.split("/")
  for (let page = 1; page <= 10; page += 1) {
    if (!(await take())) throw new BitbucketRateLimitError()
    const response = await bitbucketGet(
      accessToken,
      `/repositories/${workspace}`,
      [
        ["pagelen", "100"],
        ["sort", "-updated_on"],
        ["fields", "next,values.full_name"],
        ["page", String(page)],
      ],
    )
    if (isBitbucketNotFound(response)) break
    const read = await readBitbucketJson(
      response,
      z.object({
        next: z.string().optional(),
        values: z.array(z.object({ full_name: z.string() })).default([]),
      }),
      "repository list",
    )
    for (const { full_name } of read.values) names.add(full_name.toLowerCase())
    if (!read.next) break
  }
  return [...names]
}
