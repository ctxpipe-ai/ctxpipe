import {
  BITBUCKET_ORIGIN,
  GITLAB_ORIGIN,
} from "../../domain/workspace-sources/providers/git.js"
import {
  listInstalledBitbucketConnections,
  markBitbucketConnectionRevoked,
  takeBitbucketRequest,
} from "../../models/bitbucket-connector.js"
import {
  listInstalledGitlabConnections,
  markGitlabConnectionRevoked,
} from "../../models/gitlab-connector.js"
import {
  BITBUCKET_GIT_USERNAME,
  BitbucketUnauthorizedError,
  bitbucketTokenReadsCode,
} from "../bitbucket/client.js"
import {
  GitlabUnauthorizedError,
  gitlabTokenReadsCode,
} from "../gitlab/client.js"

/** A host whose private repositories a connection of an organization reads. */
export type PlainGitHost = {
  /** The user name that git sends with an access token of the host. */
  username: string
  /** The connections whose token the host still accepts, the oldest first. */
  connections(
    orgId: string,
  ): Promise<Array<{ id: string; accessTokenEnc: string }>>
  /** True when the token of the connection can clone the repository at `path`. */
  readsCode(
    accessToken: string,
    path: string,
    connection: { orgId: string; connectionId: string },
  ): Promise<boolean>
  /** True when the host does not accept the token any more. */
  isUnauthorized(error: unknown): boolean
  markRevoked(input: {
    orgId: string
    connectionId: string
    accessTokenEnc: string
  }): Promise<void>
}

const HOSTS = new Map<string, PlainGitHost>([
  [
    GITLAB_ORIGIN,
    {
      // GitLab accepts each user name that is not empty.
      username: "oauth2",
      connections: listInstalledGitlabConnections,
      readsCode: gitlabTokenReadsCode,
      isUnauthorized: (error) => error instanceof GitlabUnauthorizedError,
      markRevoked: markGitlabConnectionRevoked,
    },
  ],
  [
    BITBUCKET_ORIGIN,
    {
      username: BITBUCKET_GIT_USERNAME,
      connections: listInstalledBitbucketConnections,
      readsCode: (accessToken, path, connection) =>
        bitbucketTokenReadsCode(accessToken, path, () =>
          takeBitbucketRequest(connection),
        ),
      isUnauthorized: (error) => error instanceof BitbucketUnauthorizedError,
      markRevoked: markBitbucketConnectionRevoked,
    },
  ],
])

/**
 * The host of a repository URL with its exact scheme and port, or undefined.
 * A URL with a user name or a password has no host: ctxpipe reads none.
 */
export function plainGitHostOf(url: string): PlainGitHost | undefined {
  if (!URL.canParse(url)) return undefined
  const { origin, username, password } = new URL(url)
  return username || password ? undefined : HOSTS.get(origin)
}
