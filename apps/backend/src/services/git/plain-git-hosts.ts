import { GITLAB_ORIGIN } from "../../domain/workspace-sources/providers/git.js"
import {
  listInstalledGitlabConnections,
  markGitlabConnectionRevoked,
} from "../../models/gitlab-connector.js"
import {
  GitlabUnauthorizedError,
  gitlabTokenReadsCode,
} from "../gitlab/client.js"

/** A host whose private repositories a connection of an organization reads. */
type PlainGitHost = {
  /** The user name that git sends with an access token of the host. */
  username: string
  /** The connections whose token the host still accepts, the oldest first. */
  connections(
    orgId: string,
  ): Promise<Array<{ id: string; accessTokenEnc: string }>>
  /** True when the token can clone the repository at `path`. */
  readsCode(accessToken: string, path: string): Promise<boolean>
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
])

/** The host of a repository URL with its exact scheme and port, or undefined. */
export function plainGitHostOf(url: string): PlainGitHost | undefined {
  return URL.canParse(url) ? HOSTS.get(new URL(url).origin) : undefined
}
