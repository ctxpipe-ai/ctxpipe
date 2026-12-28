import { z } from "zod"

import { assertNotInOrgDbContext } from "../../db/client.js"
import { BITBUCKET_ORIGIN } from "../../domain/workspace-sources/providers/git.js"
import { readBoundedJson } from "../connectors/bounded-json.js"

const BITBUCKET_API = "https://api.bitbucket.org/2.0"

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
 * One GET on the API. Bitbucket gives no time to wait with a 429, so the
 * client does not wait: the sync stops and goes on in a later run.
 */
export async function bitbucketGet(
  accessToken: string,
  path: string,
  search: ReadonlyArray<readonly [string, string]> = [],
): Promise<Response> {
  assertNotInOrgDbContext()
  const url = new URL(`${BITBUCKET_API}${path}`)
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
): Promise<string | null> {
  const search = [
    ["pagelen", "1"],
    ["fields", "size"],
  ] as const
  let code: Response
  let pullRequests: Response
  try {
    code = await probe(accessToken, branchesPath(repository), search)
    pullRequests = await probe(
      accessToken,
      `/repositories/${repository}/pullrequests`,
      search,
    )
  } catch (error) {
    if (error instanceof BitbucketUnauthorizedError)
      return "Bitbucket does not accept this access token. Check that you copied all of it, and that it is not expired or revoked."
    if (error instanceof BitbucketRateLimitError)
      return "This access token has no request left in this hour. Try again later."
    throw error
  }
  // Bitbucket sends this header, but its docs do not describe it. Without it,
  // ctxpipe cannot see the scopes.
  const writes = (code.headers.get("x-oauth-scopes") ?? "")
    .split(/[\s,]+/)
    .filter((scope) =>
      /^(?:write|admin|delete):|:(?:write|admin|delete)$/.test(scope),
    )
  if (writes.length)
    return `Remove these scopes from the token: ${writes.join(", ")}. ctxpipe only reads.`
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
 * of 60,000 requests an hour, so the function asks the git endpoint first. It
 * gives a 401 for a wrong token and for a repository out of reach alike, and
 * then the API tells which one it is.
 */
export async function bitbucketTokenReadsCode(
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
  const response = await probe(accessToken, branchesPath(repository), [
    ["pagelen", "1"],
    ["fields", "size"],
  ])
  if (isBitbucketNotFound(response)) return false
  throw new Error(
    `Bitbucket repository check failed (git ${git.status}, API ${response.status})`,
  )
}

/**
 * The repositories of the workspace of `repository` that the token reads, at
 * most 1,000, the last changed first. A token of one repository may get no
 * list, so `repository` is always in it.
 */
export async function listBitbucketRepositories(
  accessToken: string,
  repository: string,
): Promise<string[]> {
  const names = new Set([repository])
  const [workspace] = repository.split("/")
  for (let page = 1; page <= 10; page += 1) {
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
