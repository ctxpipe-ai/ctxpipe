import { createHash } from "node:crypto"

import type { Env } from "../../config/env.js"
import type { SourceAdapter } from "../../domain/workspace-sources/adapter.js"
import type { AzureDevOpsSourceScope } from "../../domain/workspace-sources/providers/azure-devops.js"
import {
  SOURCE_ITEM_MAX_TRIES,
  type SourceItem,
  staleSourcePaths,
  syncSourceItems,
} from "../../domain/workspace-sources/sync-items.js"
import type { AzureDevOpsCheckpoint } from "../../lib/connection-config.js"
import { mapWithConcurrency } from "../../lib/mapWithConcurrency.js"
import {
  getMicrosoftConnection,
  getMicrosoftConnectionConfig,
  type MicrosoftConnection,
  saveAzureDevOpsCheckpoints,
} from "../../models/microsoft-connector.js"
import { getLogger } from "../../observability/logger.js"
import {
  CONNECTOR_ASSET_MAX_BYTES,
  type ConnectorAssetBytePool,
  connectorAssetCommitFile,
  connectorAssetDownloadLimit,
  consumeConnectorAssetBytePool,
  consumeConnectorAssetCandidate,
  consumeConnectorAssetTransferBytes,
  createConnectorAssetBudget,
  createConnectorAssetBytePool,
  gitBlobSha,
} from "../connectors/assets.js"
import { ProviderAnswerTooLargeError } from "../connectors/bounded-json.js"
import { type GitFileChange, gitFileBytes } from "../git/file-change.js"
import {
  MicrosoftRevokedError,
  microsoftApp,
} from "../microsoft-entra/oauth.js"
import {
  type AzureDevOpsApi,
  AzureDevOpsApiError,
  type AzureDevOpsWorkItem,
  azureDevOpsApi,
  didWorkItemsLeave,
  downloadWorkItemAttachment,
  getAzureDevOpsProject,
  getWikiPageText,
  getWorkItems,
  listWikiPages,
  listWikis,
  listWorkItemComments,
  listWorkItemIds,
  WORK_ITEM_BATCH_SIZE,
} from "./client.js"
import {
  azureDevOpsContentRoot,
  contentLimitFile,
  wikiFiles,
  workItemAttachmentPath,
  workItemAttachments,
  workItemFile,
} from "./converter.js"

const RECONNECT_DETAIL =
  "Microsoft does not accept the ctxpipe access any more. Reconnect Azure DevOps on the Connectors page."

/**
 * The most text of the work items, and of the wikis, of one project in one
 * sync. It bounds the memory of the worker and the size of the repository.
 */
const CONTENT_MAX_BYTES = 64 * 1024 * 1024

type Item = SourceItem & {
  organization: string
  project: { id: string; name: string }
  content: "work-items" | "wiki"
}

const itemsOf = (scopes: readonly AzureDevOpsSourceScope[]): Item[] => [
  ...new Map(
    scopes.flatMap(({ organization, projects }) =>
      projects.flatMap(({ id, name, include }) =>
        include.map((content) => {
          const project = { id, name }
          const root = azureDevOpsContentRoot(organization, project, content)
          return [
            root,
            { key: `${content}:${id}`, root, organization, project, content },
          ] as const
        }),
      ),
    ),
  ).values(),
]

type ExistingFile = { path: string; sha: string | null; bytes?: number }
/** The files of one item in the repository, by path. */
type ExistingFiles = ReadonlyMap<string, ExistingFile>

/**
 * A hash of files. A file with no hash is not the same in each Workspace, so
 * the result is null.
 */
function filesHash(files: ReadonlyMap<string, string | null>): string | null {
  // The version of the text of a work item file. Raise it when the converter
  // changes, so that the next sync reads each work item again.
  const hash = createHash("sha256").update("1")
  for (const [path, sha] of [...files].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (!sha) return null
    hash.update(`\0${path}\0${sha}`)
  }
  return hash.digest("hex")
}

const textBytesOf = (files: readonly GitFileChange[]) =>
  files.reduce(
    (total, file) =>
      total +
      (file.encoding === "base64" ? 0 : Buffer.byteLength(file.content ?? "")),
    0,
  )

/** One work item with its comments and attachments. */
async function readWorkItem(input: {
  api: AzureDevOpsApi
  item: Item
  workItem: AzureDevOpsWorkItem
  existing: ExistingFiles
  pool: ConnectorAssetBytePool
}): Promise<{ files: GitFileChange[]; kept: string[]; isPartial: boolean }> {
  const { api, item, workItem, existing, pool } = input
  const { organization, project, root } = item
  const comments = workItem.fields["System.CommentCount"]
    ? await listWorkItemComments(api, organization, project.id, workItem.id)
    : []
  const attachments = workItemAttachments(workItem, comments)
  const copied = new Set<string>()
  const assets: GitFileChange[] = []
  const kept: string[] = []
  // True when a later sync can copy a file that this one did not.
  let isPartial = false
  const budget = createConnectorAssetBudget()
  for (const attachment of attachments) {
    const path = `${root}${workItemAttachmentPath(workItem.id, attachment)}`
    // An attachment never changes, so a copy is not read again.
    if (existing.get(path)?.sha) {
      copied.add(attachment.id)
      kept.push(path)
      continue
    }
    if (attachment.size > CONNECTOR_ASSET_MAX_BYTES) continue
    if (pool.remainingAssets <= 0 || attachment.size > pool.remainingBytes) {
      isPartial = true
      continue
    }
    if (!consumeConnectorAssetCandidate(budget)) {
      isPartial ||= budget.deadlineAt <= Date.now()
      break
    }
    const own = connectorAssetDownloadLimit(budget).maxBytes
    const maxBytes = Math.min(own, pool.remainingBytes)
    try {
      const bytes = await downloadWorkItemAttachment(
        api,
        organization,
        project.id,
        attachment.id,
        { maxBytes, deadlineAt: budget.deadlineAt },
      )
      consumeConnectorAssetTransferBytes(budget, bytes.byteLength)
      // Another work item of this batch can have taken the rest of the pool.
      if (!consumeConnectorAssetBytePool(pool, bytes.byteLength)) {
        isPartial = true
        continue
      }
      copied.add(attachment.id)
      assets.push(connectorAssetCommitFile(path, bytes))
    } catch (error) {
      if (error instanceof MicrosoftRevokedError) throw error
      if (error instanceof ProviderAnswerTooLargeError) {
        consumeConnectorAssetTransferBytes(budget, maxBytes)
        // A file above the limits of one work item stays too large.
        isPartial ||= maxBytes < own
        continue
      }
      // The next work items would wait as long for the limit.
      if (error instanceof AzureDevOpsApiError && error.isRateLimit) throw error
      isPartial ||= !(error instanceof AzureDevOpsApiError && error.isNoAccess)
    }
  }
  return {
    files: [
      workItemFile({
        organization,
        root,
        item: workItem,
        comments,
        attachments,
        copied,
      }),
      ...assets,
    ],
    kept,
    isPartial,
  }
}

/**
 * The work items of a project, from the newest to the text limit. Comments
 * cost one request for each work item, so a sync reads only the items that
 * changed after the last one. It reads all of them when the files in the
 * repository are not the files of that sync: for a new Workspace, after a
 * commit that failed, or after an edit by hand.
 */
async function readWorkItems(input: {
  api: AzureDevOpsApi
  item: Item
  /** The name of today, and not the one of the source. */
  projectName: string
  existing: ExistingFiles
  pool: ConnectorAssetBytePool
  checkpoint: AzureDevOpsCheckpoint | undefined
}): Promise<
  | { missing: string }
  | {
      files: GitFileChange[]
      preserve: string[]
      checkpoint: AzureDevOpsCheckpoint | null
    }
> {
  const { api, item, existing, pool } = input
  const { organization, project, root } = item
  const { ids, asOf } = await listWorkItemIds(api, organization, project.id)
  const pathsOf = new Map<number, string[]>()
  for (const path of existing.keys()) {
    const id = Number(
      /^(?:assets\/)?(\d+)(?:\.md$|\/)/.exec(path.slice(root.length))?.[1],
    )
    const paths = pathsOf.get(id)
    if (paths) paths.push(path)
    else pathsOf.set(id, [path])
  }
  // Azure DevOps gives the same empty list to a person who lost the access.
  if (
    !ids.length &&
    existing.size &&
    !(await didWorkItemsLeave(
      api,
      organization,
      { id: project.id, name: input.projectName },
      [...pathsOf.keys()].filter(Number.isInteger),
    ))
  )
    return {
      missing: `Azure DevOps gives no work items of the project ${project.name}. Give the connected account access to them, or remove them from the source.`,
    }
  const shas = new Map([...existing].map(([path, { sha }]) => [path, sha]))
  const last =
    input.checkpoint?.files === filesHash(shas) ? input.checkpoint : undefined
  const changed = new Set(
    last && [
      ...(
        await listWorkItemIds(api, organization, project.id, last.changedSince)
      ).ids,
      ...last.retryIds,
    ],
  )
  const storedBytes = (id: number) => existing.get(`${root}${id}.md`)?.bytes
  const isUnchanged = (id: number) => last && !changed.has(id)
  /** The size of the work item where the last sync stopped. */
  const cutBytes = (id: number) =>
    isUnchanged(id) && last?.cut?.id === id ? last.cut.bytes : 0

  const files: GitFileChange[] = []
  const preserve: string[] = []
  const retryIds: number[] = []
  let textBytes = 0
  let cut: AzureDevOpsCheckpoint["cut"]
  const newestFirst = [...ids].reverse()
  for (let start = 0; start < newestFirst.length && !cut;) {
    // The next work items, with at most one batch to read. It stops where the
    // known sizes alone pass the limit.
    const toRead: number[] = []
    let end = start
    for (
      let bytes = textBytes;
      end < newestFirst.length &&
      toRead.length < WORK_ITEM_BATCH_SIZE &&
      bytes <= CONTENT_MAX_BYTES;
      end += 1
    ) {
      const id = newestFirst[end] ?? 0
      const stored = isUnchanged(id) ? storedBytes(id) : undefined
      const isStillCut = bytes + cutBytes(id) > CONTENT_MAX_BYTES
      if (stored === undefined && !isStillCut) toRead.push(id)
      bytes += stored ?? cutBytes(id)
    }
    const workItems = toRead.length
      ? await getWorkItems(api, organization, project.id, toRead)
      : []
    const reads = new Map(
      await mapWithConcurrency(
        workItems,
        5,
        async (workItem) =>
          [
            workItem.id,
            await readWorkItem({ api, item, workItem, existing, pool }),
          ] as const,
      ),
    )
    for (const id of newestFirst.slice(start, end)) {
      const read = reads.get(id)
      const bytes = read
        ? textBytesOf(read.files)
        : (storedBytes(id) ?? cutBytes(id))
      if (textBytes + bytes > CONTENT_MAX_BYTES) {
        cut = { id, bytes }
        files.push(contentLimitFile(root, "work items"))
        getLogger().warn("azure_devops_project_text_limit", {
          step: "azure-devops.sources.limit",
        })
        break
      }
      textBytes += bytes
      files.push(...(read?.files ?? []))
      preserve.push(...(read?.kept ?? pathsOf.get(id) ?? []))
      // An item with no answer went away after the list, or the person cannot
      // read it. The next list decides.
      if (read ? read.isPartial : toRead.includes(id)) retryIds.push(id)
    }
    start = end
  }

  const after = new Map(shas)
  for (const path of staleSourcePaths([...existing.keys()], {
    files,
    preserve,
  }))
    after.delete(path)
  for (const file of files) after.set(file.path, gitBlobSha(gitFileBytes(file)))
  const hash = filesHash(after)
  return {
    files,
    preserve,
    checkpoint: hash
      ? { changedSince: asOf, files: hash, ...(cut && { cut }), retryIds }
      : null,
  }
}

/**
 * The wikis of a project. The list of pages has no time of a change, so each
 * sync reads each page.
 */
async function readWikis(
  api: AzureDevOpsApi,
  item: Item,
  projectName: string,
  existing: ExistingFiles,
): Promise<
  { missing: string } | { files: GitFileChange[]; preserve: string[] }
> {
  const { organization, project, root } = item
  const files: GitFileChange[] = []
  const preserve: string[] = []
  let textBytes = 0
  wikis: for (const wiki of await listWikis(api, organization, project.id)) {
    const pages = await listWikiPages(api, organization, project.id, wiki)
    const { pathOf, fileOf } = wikiFiles({
      organization,
      root,
      project: { name: projectName },
      wiki,
      pages,
    })
    for (let start = 0; start < pages.length; start += 50) {
      const batch = pages.slice(start, start + 50)
      const texts = await mapWithConcurrency(batch, 5, (page) =>
        getWikiPageText(api, organization, project.id, wiki, page.path),
      )
      for (const [index, page] of batch.entries()) {
        const text = texts[index]
        if (typeof text !== "string") {
          preserve.push(pathOf(page))
          continue
        }
        const file = fileOf(page, text)
        textBytes += Buffer.byteLength(file.content)
        if (textBytes > CONTENT_MAX_BYTES) {
          files.push(contentLimitFile(root, "wiki pages"))
          getLogger().warn("azure_devops_project_text_limit", {
            step: "azure-devops.sources.limit",
          })
          break wikis
        }
        files.push(file)
      }
    }
  }
  return !files.length && !preserve.length && existing.size
    ? {
        missing: `Azure DevOps gives no wiki pages of the project ${project.name}. Give the connected account access to them, or remove the wiki from the source.`,
      }
    : { files, preserve }
}

async function loadConnection(
  orgId: string,
  connectionId: string,
  env: Env,
): Promise<MicrosoftConnection> {
  const connection = await getMicrosoftConnection(
    { type: "azure-devops", orgId, connectionId },
    env,
  )
  if (!connection) throw new Error("The Azure DevOps connection does not exist")
  return connection
}

const noAccess = (organization: string, name: string) =>
  `The connected account cannot read the Azure DevOps project ${name} of ${organization}. Give it access, or remove the project from the source.`

/** The items of a scope that failed in too many sync cycles. */
const lostContent = (
  config: Pick<MicrosoftConnection, "sourceSync">,
  scope: AzureDevOpsSourceScope,
): string[] => [
  ...new Set(
    itemsOf([scope]).flatMap(({ key }) => {
      const failure = config.sourceSync?.failures[key]
      return failure && failure.tries >= SOURCE_ITEM_MAX_TRIES
        ? [failure.detail]
        : []
    }),
  ),
]

/**
 * The Azure DevOps adapter of the Workspace sources sync (ADR-089). It writes
 * the work items and the wiki pages of the selected projects under
 * `azure-devops/<organization>/<project>/`.
 */
export const azureDevOpsSourceAdapter: SourceAdapter<AzureDevOpsSourceScope> = {
  provider: "azure-devops",
  managedPaths: (scope) => itemsOf([scope]).map((item) => item.root),
  async fetch({
    orgId,
    connectionId,
    scopes,
    env,
    existing = [],
    countFailures,
  }) {
    const items = itemsOf(scopes)
    const connection = await loadConnection(orgId, connectionId, env)
    // A revoked connection keeps every file until a reconnect.
    if (connection.status === "revoked")
      return { files: [], keepPaths: items.map((item) => item.root) }
    const api = azureDevOpsApi(connection, env)
    const pool = createConnectorAssetBytePool()
    const checkpoints = { ...connection.checkpoints }
    const filesOf = new Map(
      items.map((item) => [
        item.root,
        new Map(
          existing
            .filter((file) => file.path.startsWith(item.root))
            .map((file): [string, ExistingFile] => [file.path, file]),
        ),
      ]),
    )
    // The work items and the wiki of a project share the read of its name.
    const projects = new Map<string, ReturnType<typeof getAzureDevOpsProject>>()
    // A request fails with a rate limit only after all its tries. The next
    // projects would wait as long, so they stay until the next sync.
    let isRateLimited = false
    let hasFailedRead = false
    const { unreachable: _unreachable, ...result } = await syncSourceItems({
      provider: "azure-devops",
      orgId,
      connectionId,
      items,
      skip: () => isRateLimited,
      sourceSync: connection.sourceSync,
      countFailures,
      existing,
      read: async (item) => {
        const { organization, project, root } = item
        const own = filesOf.get(root) ?? new Map<string, ExistingFile>()
        const missing = { missing: noAccess(organization, project.name) }
        try {
          const projectKey = `${organization}/${project.id}`
          const reading =
            projects.get(projectKey) ??
            getAzureDevOpsProject(api, organization, project.id)
          projects.set(projectKey, reading)
          const current = await reading
          if (!current) return missing
          if (item.content === "wiki")
            return await readWikis(api, item, current.name, own)
          const read = await readWorkItems({
            api,
            item,
            projectName: current.name,
            existing: own,
            pool,
            checkpoint: checkpoints[root],
          })
          if ("missing" in read) return read
          delete checkpoints[root]
          if (read.checkpoint) checkpoints[root] = read.checkpoint
          return read
        } catch (error) {
          // The person can open the project, but not this part of it.
          if (error instanceof AzureDevOpsApiError && error.isNoAccess)
            return missing
          hasFailedRead = true
          isRateLimited =
            error instanceof AzureDevOpsApiError && error.isRateLimit
          throw error
        }
      },
      isRevoked: (error) => error instanceof MicrosoftRevokedError,
      // `withMicrosoftToken` marked the row before it threw the error.
      markRevoked: async () => {},
    })
    const roots = new Set(items.map((item) => item.root))
    await saveAzureDevOpsCheckpoints(
      connection,
      Object.fromEntries(
        Object.entries(checkpoints).filter(([root]) => roots.has(root)),
      ),
    )
    // One lost project must not stop the sync of the others, so the source
    // stays `ok`, and `syncStatus` shows the problem.
    // A sync with a list that did not come to its end deletes nothing.
    return hasFailedRead ? { ...result, deletePaths: [] } : result
  },
  async checkAccess({ orgId, connectionId, scope, env }) {
    const connection = await loadConnection(orgId, connectionId, env)
    if (connection.status === "revoked") return RECONNECT_DETAIL
    // The source stays `ok`, so that it syncs when the settings are back.
    if (!microsoftApp(env))
      return {
        okDetail:
          "The operator of this ctxpipe deployment removed the Microsoft Entra settings, so Azure DevOps does not sync.",
      }
    const api = azureDevOpsApi(connection, env, { isInteractive: true })
    try {
      const problems = await mapWithConcurrency(
        scope.projects,
        5,
        async ({ id, name }) =>
          (await getAzureDevOpsProject(api, scope.organization, id))
            ? []
            : [noAccess(scope.organization, name)],
      )
      const lost = problems.flat()
      if (!lost.length) return null
      const detail = lost.join(" ")
      return lost.length < scope.projects.length ? { okDetail: detail } : detail
    } catch (error) {
      if (error instanceof MicrosoftRevokedError) return RECONNECT_DETAIL
      // During an outage, a failure that the sync recorded still shows.
      const detail = lostContent(connection, scope).join(" ")
      return detail ? { okDetail: detail } : null
    }
  },
  async syncStatus({ orgId, connectionId, scope }) {
    const config = await getMicrosoftConnectionConfig({
      type: "azure-devops",
      orgId,
      connectionId,
    })
    if (!config) return null
    const detail =
      config.status === "revoked"
        ? RECONNECT_DETAIL
        : lostContent(config, scope).join(" ")
    return detail ? { status: "out_of_access" as const, detail } : null
  },
}
