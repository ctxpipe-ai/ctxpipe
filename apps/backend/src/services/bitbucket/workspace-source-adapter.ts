import type { Env } from "../../config/env.js"
import type { SourceAdapter } from "../../domain/workspace-sources/adapter.js"
import type { BitbucketSourceScope } from "../../domain/workspace-sources/providers/bitbucket.js"
import {
  type SourceItem,
  syncSourceItems,
} from "../../domain/workspace-sources/sync-items.js"
import {
  type BitbucketConnection,
  getBitbucketConnection,
  getBitbucketConnectionConfig,
  markBitbucketConnectionRevoked,
  saveBitbucketReads,
  takeBitbucketRequest,
} from "../../models/bitbucket-connector.js"
import {
  BitbucketUnauthorizedError,
  bitbucketGitReads,
  checkBitbucketToken,
} from "./client.js"
import { bitbucketPullRequestsRoot } from "./converter.js"
import {
  type BitbucketRead,
  readBitbucketPullRequests,
} from "./pull-requests.js"
import {
  bitbucketEventChanges,
  mergeBitbucketSourceEvents,
} from "./source-event.js"

const RECONNECT_DETAIL =
  "Bitbucket does not accept the access token of this connection any more. Reconnect Bitbucket on the Connectors page."

const missingDetail = (repository: string) =>
  `ctxpipe cannot read the pull requests of the Bitbucket repository ${repository}. Check its name, and that the access token can read its pull requests.`

type Item = SourceItem & { repository: string }

function items(scopes: readonly BitbucketSourceScope[]): Item[] {
  const names = scopes.flatMap(({ repositories }) =>
    repositories.map((name) => name.toLowerCase()),
  )
  return [...new Set(names)].map((repository) => ({
    repository,
    key: `repository:${repository}`,
    root: bitbucketPullRequestsRoot(repository),
  }))
}

async function loadConnection(
  orgId: string,
  connectionId: string,
  env: Env,
): Promise<BitbucketConnection> {
  const connection = await getBitbucketConnection(orgId, connectionId, env)
  if (!connection) throw new Error("The Bitbucket connection does not exist")
  return connection
}

/**
 * The Bitbucket adapter of the Workspace sources sync (ADR-095). A full sync
 * reads the new and the changed pull requests of all repositories, the last
 * changed first. A webhook event reads only the changed ones. Both stop when
 * the hour of the connection has no request left. Then they keep each file,
 * and ask for one more sync in an hour.
 */
export const bitbucketSourceAdapter: SourceAdapter<BitbucketSourceScope> = {
  provider: "bitbucket",
  needsCoveredWorkspace: true,
  managedPaths: (scope) => items([scope]).map((item) => item.root),
  async fetch({
    orgId,
    connectionId,
    scopes,
    env,
    event,
    existing = [],
    countFailures,
  }) {
    const all = items(scopes)
    const connection = await loadConnection(orgId, connectionId, env)
    // A revoked connection keeps every file until a reconnect.
    if (connection.status === "revoked")
      return { files: [], keepPaths: all.map((item) => item.root) }

    const changes = bitbucketEventChanges(event)
    const ids = changes && new Map<string, number[]>()
    for (const { repository, id } of changes ?? [])
      ids?.set(repository, [...(ids.get(repository) ?? []), id])
    const selected = all.filter(({ repository }) => !ids || ids.has(repository))
    // The source is not complete until `onWritten` saves the new position: a
    // crash or a dropped write leaves this mark for the next full sync.
    const marked = Object.fromEntries(
      selected.flatMap(({ repository }) => {
        const state = connection.reads[repository]
        return state ? [[repository, { ...state, stopped: true }]] : []
      }),
    )
    if (Object.keys(marked).length)
      await saveBitbucketReads({ orgId, connectionId, reads: marked })
    let read: BitbucketRead | undefined
    let failure: unknown
    try {
      read = await readBitbucketPullRequests({
        accessToken: connection.accessToken,
        repositories: selected.map(({ repository }) => repository),
        ids,
        existing,
        states: connection.reads,
        take: () => takeBitbucketRequest({ orgId, connectionId }),
      })
    } catch (error) {
      failure = error
    }
    const result = await syncSourceItems({
      provider: "bitbucket",
      orgId,
      connectionId,
      items: all,
      partial: changes !== undefined,
      skip: (item) => !selected.includes(item),
      sourceSync: connection.sourceSync,
      countFailures,
      existing,
      read: async (item) => {
        const found = read?.repositories.get(item.repository)
        if (!found) throw failure
        if ("missing" in found)
          return { missing: missingDetail(item.repository) }
        // No sync deletes a pull request: each file that it did not read stays.
        return { files: found.files, preserve: [item.root] }
      },
      isRevoked: (error) => error instanceof BitbucketUnauthorizedError,
      markRevoked: () =>
        markBitbucketConnectionRevoked({
          orgId,
          connectionId,
          accessTokenEnc: connection.accessTokenEnc,
        }),
    })
    const reads = read?.states ?? {}
    return {
      ...result,
      ...(read?.stopped ? { continueLater: true } : {}),
      ...(Object.keys(reads).length
        ? {
            onWritten: () => saveBitbucketReads({ orgId, connectionId, reads }),
          }
        : {}),
    }
  },
  /** Git has its own limit. One request of the API tells if the token works. */
  async checkAccess({ orgId, connectionId, scope, env }) {
    const connection = await loadConnection(orgId, connectionId, env)
    if (connection.status === "revoked") return RECONNECT_DETAIL
    const { accessToken, accessTokenEnc } = connection
    const unreadable: string[] = []
    for (const { repository } of items([scope]))
      if (!(await bitbucketGitReads(accessToken, repository)))
        unreadable.push(repository)
    const [first] = unreadable
    try {
      if (first)
        await checkBitbucketToken(accessToken, first, () =>
          takeBitbucketRequest({ orgId, connectionId }),
        )
    } catch (error) {
      // Git refused the repository, and this holds also when the API does not
      // tell why, for example at the request limit.
      if (error instanceof BitbucketUnauthorizedError) {
        await markBitbucketConnectionRevoked({
          orgId,
          connectionId,
          accessTokenEnc,
        })
        return RECONNECT_DETAIL
      }
    }
    return unreadable.length ? unreadable.map(missingDetail).join(" ") : null
  },
  matchesEvent: ({ event, scope }) => {
    const changes = bitbucketEventChanges(event)
    return (
      !changes ||
      scope.repositories.some((name) =>
        changes.some(({ repository }) => repository === name.toLowerCase()),
      )
    )
  },
  mergeEvents: mergeBitbucketSourceEvents,
  async syncStatus({ orgId, connectionId, scope }) {
    const config = await getBitbucketConnectionConfig(orgId, connectionId)
    if (!config) return null
    if (config.status === "revoked")
      return { status: "out_of_access", detail: RECONNECT_DETAIL }
    const names = items([scope]).map(({ repository }) => repository)
    const states = names.flatMap((name) => config.reads[name] ?? [])
    const waiting = names.length - states.length
    const sum = (count: (state: (typeof states)[number]) => number) =>
      states.reduce((total, state) => total + count(state), 0)
    const total = sum((state) => state.total)
    const left = sum((state) => state.left)
    const speed = "at the speed that the request limit of Bitbucket allows."
    if (waiting || left > 0)
      return {
        status: "ok",
        detail: [
          `The first import is not complete: ${total - left} of ${total} pull requests are read.`,
          ...(waiting
            ? [
                `${waiting} ${waiting === 1 ? "repository waits" : "repositories wait"}.`,
              ]
            : []),
          `The rest follows, the newest first, ${speed}`,
        ].join(" "),
      }
    return states.some(({ stopped, retry }) => stopped || retry.length)
      ? {
          status: "ok",
          detail: `Some changed pull requests are not read yet. They follow ${speed}`,
        }
      : null
  },
}
