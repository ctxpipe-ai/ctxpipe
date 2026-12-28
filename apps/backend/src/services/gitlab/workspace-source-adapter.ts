import type { Env } from "../../config/env.js"
import type { SourceAdapter } from "../../domain/workspace-sources/adapter.js"
import type { GitlabSourceScope } from "../../domain/workspace-sources/providers/gitlab.js"
import {
  type SourceItem,
  syncSourceItems,
} from "../../domain/workspace-sources/sync-items.js"
import {
  type GitlabConnection,
  getGitlabConnection,
  getGitlabConnectionConfig,
  markGitlabConnectionRevoked,
} from "../../models/gitlab-connector.js"
import type { GitFileChange } from "../git/file-change.js"
import { GitlabUnauthorizedError } from "./client.js"
import {
  gitlabEpicFile,
  gitlabEpicsRoot,
  gitlabIssueFile,
  gitlabIssuesRoot,
  gitlabMergeRequestFile,
  gitlabMergeRequestsRoot,
} from "./converter.js"
import {
  listGitlabEpics,
  listGitlabIssues,
  listGitlabMergeRequests,
  listUnreadableGitlabPaths,
} from "./mirror-client.js"
import {
  type GitlabItemChange,
  gitlabEventChanges,
  mergeGitlabSourceEvents,
} from "./source-event.js"

const RECONNECT_DETAIL =
  "GitLab does not accept the access token of this connection any more. Reconnect GitLab on the Connectors page."

/** `path` is the full path of the project, or of the group of the epics. */
type Item = SourceItem & {
  kind: GitlabItemChange["kind"] | "epic"
  path: string
}

/** The merge requests and the issues of a project are two items. */
function items(scopes: readonly GitlabSourceScope[]): Item[] {
  const unique = (paths: string[]) => [
    ...new Set(paths.map((path) => path.toLowerCase())),
  ]
  return [
    ...unique(scopes.flatMap((scope) => scope.projects ?? [])).flatMap(
      (path): Item[] => [
        {
          kind: "mergeRequest",
          path,
          key: `mergeRequests:${path}`,
          root: gitlabMergeRequestsRoot(path),
        },
        {
          kind: "issue",
          path,
          key: `issues:${path}`,
          root: gitlabIssuesRoot(path),
        },
      ],
    ),
    ...unique(scopes.flatMap((scope) => scope.groups ?? [])).map(
      (path): Item => ({
        kind: "epic",
        path,
        key: `epics:${path}`,
        root: gitlabEpicsRoot(path),
      }),
    ),
  ]
}

/** The files of one item of the scope, or `not_found`. */
async function readItem(
  accessToken: string,
  { kind, path }: Item,
  iids: string[] | undefined,
): Promise<GitFileChange[] | "not_found"> {
  if (kind === "mergeRequest") {
    const read = await listGitlabMergeRequests({
      accessToken,
      project: path,
      iids,
    })
    return read === "not_found"
      ? read
      : read.map((item) => gitlabMergeRequestFile(path, item))
  }
  if (kind === "issue") {
    const read = await listGitlabIssues({ accessToken, project: path, iids })
    return read === "not_found"
      ? read
      : read.map((item) => gitlabIssueFile(path, item))
  }
  const read = await listGitlabEpics({ accessToken, group: path })
  return read === "not_found"
    ? read
    : read.map((item) => gitlabEpicFile(path, item))
}

const missingDetail = ({ kind, path }: Pick<Item, "kind" | "path">) =>
  kind === "epic"
    ? `ctxpipe cannot read the GitLab group ${path}. Check its path, and give the access token the Reporter role in it.`
    : `ctxpipe cannot read the ${kind === "issue" ? "issues" : "merge requests"} of the GitLab project ${path}. Check its path, and give the access token the Reporter role in it.`

async function loadConnection(
  orgId: string,
  connectionId: string,
  env: Env,
): Promise<GitlabConnection> {
  const connection = await getGitlabConnection(orgId, connectionId, env)
  if (!connection) throw new Error("The GitLab connection does not exist")
  return connection
}

/**
 * The GitLab adapter of the Workspace sources sync (ADR-085). A full sync
 * reads the newest merged merge requests and issues of each project, and the
 * newest epics of each group. A webhook event reads only the changed items:
 * an item that GitLab does not give any more, for example an issue that
 * became confidential, loses its file.
 */
export const gitlabSourceAdapter: SourceAdapter<GitlabSourceScope> = {
  provider: "gitlab",
  managedPaths: (scope) => items([scope]).map((item) => item.root),
  async fetch({
    orgId,
    connectionId,
    scopes,
    env,
    event,
    existing,
    countFailures,
  }) {
    const all = items(scopes)
    const connection = await loadConnection(orgId, connectionId, env)
    // A revoked connection keeps every file until a reconnect.
    if (connection.status === "revoked")
      return { files: [], keepPaths: all.map((item) => item.root) }

    const changes = gitlabEventChanges(event)
    const changedIids = (item: Item) =>
      changes
        ?.filter(
          ({ kind, project }) => kind === item.kind && project === item.path,
        )
        .map(({ iid }) => iid)
    return syncSourceItems({
      provider: "gitlab",
      orgId,
      connectionId,
      items: all,
      partial: changes !== undefined,
      skip: (item) => changedIids(item)?.length === 0,
      sourceSync: connection.sourceSync,
      countFailures,
      existing,
      read: async (item) => {
        const iids = changedIids(item)
        const files = await readItem(connection.accessToken, item, iids)
        if (files === "not_found") return { missing: missingDetail(item) }
        if (!iids) return { files }
        const changed = new Set(iids.map((iid) => `${item.root}${iid}.md`))
        return {
          files,
          preserve: (existing ?? [])
            .map(({ path }) => path)
            .filter((path) => path.startsWith(item.root) && !changed.has(path)),
        }
      },
      isRevoked: (error) => error instanceof GitlabUnauthorizedError,
      markRevoked: () =>
        markGitlabConnectionRevoked({
          orgId,
          connectionId,
          accessTokenEnc: connection.accessTokenEnc,
        }),
    })
  },
  /** One request answers for each project and group of the scope. */
  async checkAccess({ orgId, connectionId, scope, env }) {
    const connection = await loadConnection(orgId, connectionId, env)
    if (connection.status === "revoked") return RECONNECT_DETAIL
    try {
      const unreadable = await listUnreadableGitlabPaths(
        connection.accessToken,
        scope,
      )
      return unreadable.length
        ? unreadable
            .map(
              (path) =>
                `ctxpipe cannot read ${path} on GitLab. Check the path, and give the access token the Reporter role in it.`,
            )
            .join("; ")
        : null
    } catch (error) {
      if (error instanceof GitlabUnauthorizedError) {
        await markGitlabConnectionRevoked({
          orgId,
          connectionId,
          accessTokenEnc: connection.accessTokenEnc,
        })
        return RECONNECT_DETAIL
      }
      throw error
    }
  },
  matchesEvent: ({ event, scope }) => {
    const changes = gitlabEventChanges(event)
    return (
      !changes ||
      (scope.projects ?? []).some((path) =>
        changes.some(({ project }) => project === path.toLowerCase()),
      )
    )
  },
  mergeEvents: mergeGitlabSourceEvents,
  async syncStatus({ orgId, connectionId }) {
    return (await getGitlabConnectionConfig(orgId, connectionId))?.status ===
      "revoked"
      ? { status: "out_of_access" as const, detail: RECONNECT_DETAIL }
      : null
  },
}
