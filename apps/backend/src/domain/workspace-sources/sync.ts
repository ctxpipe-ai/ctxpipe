import type { Env } from "../../config/env.js"
import {
  lastGoodTarget,
  type SourceTarget,
} from "../../models/workspace-source-state.js"
import {
  listConnectionSourceRows,
  listWorkspaceSourceRows,
  setWorkspaceSourceStatus,
} from "../../models/workspace-sources.js"
import { log } from "../../observability/logger.js"
import type { GitFileChange } from "../../services/git/file-change.js"
import { repositoryFilePathSchema } from "../../services/git/file-change.js"
import { normalizeWorkspaceRepositoryUrl } from "../workspaces/slug.js"
import type {
  MirrorProvider,
  SourceAdapter,
  SourceFetchResult,
} from "./adapter.js"
import {
  refusedSliceFile,
  refuseMirrorPath,
  unsafeMirrorPath,
} from "./mirror-path.js"
import { checkSourcePath } from "./source-file.js"
import type { SourceProvider } from "./sources-file.js"
import { stampSources } from "./stamp-sources.js"
import {
  WORKSPACE_NOT_COVERED,
  workspaceCoverage,
} from "./workspace-approval.js"

/**
 * One commit for one Workspace in one sync cycle. Files under
 * `ownedPrefixes` that are not in `files` are deleted, except files under
 * `keepPrefixes`, which another source still owns.
 */
/** A removed source target of a provider with a connection. */
type ConnectedSourceTarget = SourceTarget & { connectionId: string }

export type WorkspaceSliceWrite = {
  orgId: string
  workspaceId: string
  provider: MirrorProvider
  connectionId: string
  files: GitFileChange[]
  ownedPrefixes: string[]
  keepPrefixes: string[]
  /**
   * A patch: delete only these paths and keep each other file. Without it,
   * the owned paths get exactly `files`.
   */
  deletePaths?: string[]
  /** The managed paths at the Workspace head before the provider read. */
  pathsBefore?: readonly string[]
  /**
   * The Workspace revision of the source rows that planned this write. The
   * writer drops the write when the sources file changed after it.
   */
  sourcesRevision: string
  /**
   * A cleanup: the targets of the removed sources. The writer drops the
   * write only when the sources file has one of them again, because no later
   * projection plans a dropped cleanup again.
   */
  removed?: ConnectedSourceTarget[]
}

export type SliceWriter = (write: WorkspaceSliceWrite) => Promise<void>

function underAny(path: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => path.startsWith(prefix))
}

/**
 * One blob of a Workspace head, as the adapter wrote it. `sha` is the blob
 * id of the text without the `sources` list (ADR-050). `restamped` is the
 * text with the right list, when the file has a wrong or missing list.
 */
export type ExistingBlob = {
  path: string
  sha: string
  restamped?: string
}

/** One sync holds this many bytes of changed files, and then stops. */
export const SOURCE_SYNC_MAX_BYTES = 64 * 1024 * 1024

/**
 * The managed paths of one source row and its source path, which the sync
 * stamps into each Markdown file there. Null for a row whose key is not a
 * source path (the YAML dual read): its files get no stamp. The owners of one
 * sync share `stamps`, the bytes of its new stamps. At the byte limit, the
 * other files keep their old stamp until a later sync.
 */
export type StampOwner = {
  prefixes: readonly string[]
  sourcePath: string | null
  stamps?: { held: number; stopped?: boolean }
}

/** The source path that the sync stamps into the file at `path`, or null. */
export function stampOwnerOf(
  owners: readonly StampOwner[],
  path: string,
): string | null {
  return (
    owners.find((owner) => owner.sourcePath && underAny(path, owner.prefixes))
      ?.sourcePath ?? null
  )
}

function overlaps(a: string, b: string): boolean {
  return a.startsWith(b) || b.startsWith(a)
}

function assertManagedPaths(adapter: SourceAdapter, prefixes: string[]) {
  for (const prefix of prefixes) {
    const unsafe =
      unsafeMirrorPath(prefix, true) ??
      (prefix.startsWith(`${adapter.provider}/`)
        ? null
        : `is not under ${adapter.provider}/`)
    if (unsafe)
      refuseMirrorPath({
        provider: adapter.provider,
        path: prefix,
        reason: unsafe,
      })
  }
}

/**
 * Refuse the whole fetch result when one path is not safe, before any
 * write. Each file and each deleted path must stay under a managed path of
 * this sync. A kept or unreachable path must stay under the provider root.
 * Provider data (ids, titles) makes these paths, so a bad provider answer
 * must not write or delete a file outside the connector's paths.
 */
function assertFetchedPaths(
  adapter: SourceAdapter,
  result: SourceFetchResult,
  managed: readonly string[],
) {
  const refuse = (path: string, reason: string) =>
    refuseMirrorPath({ provider: adapter.provider, path, reason })
  const files = "files" in result ? result.files : result.filesByScope.flat()
  // A deleted path exists in the tree, so it needs only a valid repository
  // path. A written path also needs a safe mirror path.
  for (const [path, unsafe] of [
    ...files.flatMap((file) =>
      file ? [[file.path, unsafeMirrorPath(file.path)] as const] : [],
    ),
    ...(result.deletePaths ?? []).map(
      (path) =>
        [
          path,
          repositoryFilePathSchema.safeParse(path).success
            ? null
            : "is not a repository file path",
        ] as const,
    ),
  ]) {
    if (unsafe) refuse(path, unsafe)
    if (!underAny(path, managed))
      refuse(path, "is not under a managed path of this sync")
  }
  for (const path of [
    ...(result.keepPaths ?? []),
    ...(result.unreachable ?? []).map((lost) => lost.path),
  ]) {
    const unsafe = unsafeMirrorPath(path, path.endsWith("/"))
    if (unsafe) refuse(path, unsafe)
    if (!path.startsWith(`${adapter.provider}/`))
      refuse(path, `is not under ${adapter.provider}/`)
  }
}

export type ConnectionSourcesSync = {
  fetchedScopes: number
  workspaces: string[]
  /** See `continueLater` of {@link SourceFetchResult}. */
  continueLater?: boolean
  /** GitHub did not confirm its access for a Workspace, so the sync left it out. */
  unconfirmed?: boolean
}

/**
 * Sync one connection: fetch the union of its `ok` source scopes one time,
 * then write each Workspace's slice in one commit. It leaves out a Workspace
 * whose repository the GitHub App of the org does not cover. The writer binds
 * each write to the sources at the revision of the rows (`sourcesRevision`).
 * With `event`, only the sources whose scope matches the event sync (webhook
 * fan-out).
 */
export async function syncConnectionSources(input: {
  orgId: string
  connectionId: string
  env: Env
  adapter: SourceAdapter
  write: SliceWriter
  event?: unknown
  /**
   * A "Sync now" sync. Its failures do not count toward the bounded tries,
   * so that repeated clicks cannot mark a root out of reach.
   */
  manual?: boolean
  /** The blobs of one Workspace now, so that the adapter can skip unchanged files. */
  readExisting?: (
    workspaceId: string,
    owners: readonly StampOwner[],
  ) => Promise<ReadonlyArray<ExistingBlob>>
}): Promise<ConnectionSourcesSync> {
  const { adapter } = input
  const listed = (
    await listConnectionSourceRows({
      orgId: input.orgId,
      connectionId: input.connectionId,
      status: "ok",
    })
  )
    .filter(({ source }) => source.provider === adapter.provider)
    .filter(
      ({ source }) =>
        input.event === undefined ||
        (adapter.matchesEvent?.({ event: input.event, scope: source.scope }) ??
          true),
    )
  const { rows, ...left } = await coveredRows(input, listed)
  if (!rows.length) return { fetchedScopes: 0, workspaces: [], ...left }

  // Check every managed path before the provider fetch.
  const byWorkspace = new Map<
    string,
    {
      prefixes: Set<string>
      scopeKeys: Set<string>
      revision: string
      owners: StampOwner[]
    }
  >()
  const stamps: NonNullable<StampOwner["stamps"]> = { held: 0 }
  for (const row of rows) {
    const prefixes = adapter.managedPaths(row.scope)
    assertManagedPaths(adapter, prefixes)
    const entry = byWorkspace.get(row.workspaceId) ?? {
      prefixes: new Set<string>(),
      scopeKeys: new Set<string>(),
      revision: row.revision,
      owners: [],
    }
    entry.owners.push({
      prefixes,
      sourcePath: checkSourcePath(row.sourceKey).ok ? row.sourceKey : null,
      stamps,
    })
    for (const prefix of prefixes) entry.prefixes.add(prefix)
    entry.scopeKeys.add(JSON.stringify(row.scope))
    byWorkspace.set(row.workspaceId, entry)
  }

  const scopesByKey = new Map(
    rows.map((row) => [JSON.stringify(row.scope), row.scope]),
  )
  const scopes = [...scopesByKey.values()]
  const existing = input.readExisting
    ? await readExistingManaged(byWorkspace, input.readExisting)
    : undefined
  const fetchInput = {
    orgId: input.orgId,
    connectionId: input.connectionId,
    scopes,
    env: input.env,
    event: input.event,
    countFailures: !input.manual,
    existing: existing?.files,
    heldBytes: stamps.held,
  }
  const fetched = await adapter.fetch(fetchInput)
  const result: SourceFetchResult = Array.isArray(fetched)
    ? { files: fetched }
    : fetched
  assertFetchedPaths(adapter, result, [
    ...new Set(rows.flatMap((row) => adapter.managedPaths(row.scope))),
  ])
  // With `filesByScope`, a Workspace gets only the files of its own scopes,
  // and a failed scope (null) skips the write of each Workspace that has it.
  const byKey = new Map(
    "filesByScope" in result
      ? [...scopesByKey.keys()].map((key, index) => [
          key,
          result.filesByScope[index],
        ])
      : [],
  )
  const filesOf = (scopeKeys: Set<string>): GitFileChange[] | null => {
    if ("files" in result) return result.files
    const lists = [...scopeKeys].map((key) => byKey.get(key))
    if (lists.some((list) => !list)) return null
    return [
      ...new Map(
        lists.flatMap((list) => list ?? []).map((file) => [file.path, file]),
      ).values(),
    ]
  }
  const unreachable = result.unreachable ?? []
  for (const lost of unreachable)
    for (const row of rows)
      if (adapter.managedPaths(row.scope).includes(lost.path))
        await setWorkspaceSourceStatus({
          orgId: input.orgId,
          id: row.id,
          status: lost.status,
          statusDetail: lost.detail,
        })
  const kept = [
    ...(result.keepPaths ?? []),
    ...unreachable.map((lost) => lost.path),
  ]
  const syncing = new Set(rows.map((row) => row.id))
  const written: string[] = []
  for (const [workspaceId, entry] of byWorkspace) {
    const all = filesOf(entry.scopeKeys)
    if (!all) continue
    const ownedPrefixes = [...entry.prefixes].sort()
    const keepPrefixes = [
      ...new Set([
        ...kept.filter((path) => underAny(path, ownedPrefixes)),
        ...(
          await heldPrefixes(input.orgId, workspaceId, adapter, syncing)
        ).filter((prefix) =>
          ownedPrefixes.some((owned) => overlaps(prefix, owned)),
        ),
      ]),
    ].sort()
    const fetchedFiles = all
      .filter((file) => underAny(file.path, ownedPrefixes))
      .map((file) => stampFile(file, stampOwnerOf(entry.owners, file.path)))
    const deletePaths = result.deletePaths?.filter(
      (path) => underAny(path, ownedPrefixes) && !underAny(path, keepPrefixes),
    )
    // A file that the adapter did not write again and that stays gets only
    // its new stamp, from Git: a capture-only provider (Slack) or a source
    // rename does not fetch it again.
    const fetched = new Set(fetchedFiles.map((file) => file.path))
    const stays = (path: string) =>
      deletePaths ? !deletePaths.includes(path) : underAny(path, keepPrefixes)
    const files = [
      ...fetchedFiles,
      ...(existing?.restamps.get(workspaceId) ?? []).filter((file) => {
        if (fetched.has(file.path) || !stays(file.path)) return false
        // A file in the tree can have a name that the write seam refuses
        // (a ".notes.md" of a user). It keeps its old stamp, and the sync
        // goes on.
        const refused = refusedSliceFile(file.path, ownedPrefixes)
        if (refused)
          log.warn({
            step: "workspace_sources.skipped_restamp",
            message: "A restamp skipped a path that the write seam refuses",
            provider: adapter.provider,
            path: file.path,
            reason: refused,
          })
        return !refused
      }),
    ]
    const allKept = ownedPrefixes.every((prefix) =>
      keepPrefixes.includes(prefix),
    )
    if (allKept && !files.length) continue
    if (deletePaths && !files.length && !deletePaths.length) continue
    await input.write({
      orgId: input.orgId,
      workspaceId,
      provider: adapter.provider,
      connectionId: input.connectionId,
      files,
      ownedPrefixes,
      keepPrefixes,
      ...(deletePaths ? { deletePaths } : {}),
      pathsBefore: existing?.paths.get(workspaceId),
      sourcesRevision: entry.revision,
    })
    written.push(workspaceId)
  }
  return {
    fetchedScopes: scopes.length,
    workspaces: written,
    ...(result.continueLater || stamps.stopped ? { continueLater: true } : {}),
    ...left,
  }
}

/**
 * The rows of the covered Workspaces. It asks GitHub one time for each
 * repository. After a relink, the rows come from the earlier repository until
 * the next hydrate, which starts a sync of its own. They do not count, also
 * when that hydrate is active and did not project its sources yet (no revision).
 */
async function coveredRows(
  input: { orgId: string; env: Env },
  listed: Awaited<ReturnType<typeof listConnectionSourceRows>>,
) {
  const answers = new Map<
    string,
    Awaited<ReturnType<typeof workspaceCoverage>>
  >()
  const rows: (typeof listed)[number]["source"][] = []
  let unconfirmed = false
  for (const { source, ...workspace } of listed) {
    const { workspaceRepositoryUrl: url, githubConnectionId } = workspace
    const { activeUrl } = workspace
    if (
      !source.revision ||
      (activeUrl &&
        normalizeWorkspaceRepositoryUrl(activeUrl) !==
          normalizeWorkspaceRepositoryUrl(url))
    )
      continue
    const key = `${githubConnectionId} ${url}`
    let coverage = answers.get(key)
    if (!coverage) {
      coverage = await workspaceCoverage({
        orgId: input.orgId,
        env: input.env,
        url,
        connectionId: githubConnectionId,
      })
      answers.set(key, coverage)
      if (coverage === "foreign")
        log.warn({
          step: "workspace_sources.not_covered",
          message: WORKSPACE_NOT_COVERED,
          workspaceId: source.workspaceId,
        })
    }
    if (coverage === "covers") rows.push(source)
    unconfirmed ||= coverage === "unknown"
  }
  return { rows, ...(unconfirmed ? { unconfirmed } : {}) }
}

/**
 * Add the `sources` front matter (ADR-050) to a Markdown file of a mirror.
 * A file with no front matter, or with no source path, stays as it is.
 */
function stampFile(file: GitFileChange, sourcePath: string | null) {
  if (!sourcePath || !file.path.endsWith(".md") || file.encoding === "base64")
    return file
  return { ...file, content: stampSources(file.content, [sourcePath]) }
}

/**
 * The managed paths of the last good targets of the sources of one
 * Workspace that are not `ok` (held, invalid, or out of reach) and not in
 * this sync. A sync must not delete their files: only a cleanup of a removed
 * source does.
 */
async function heldPrefixes(
  orgId: string,
  workspaceId: string,
  adapter: SourceAdapter,
  syncing: ReadonlySet<string>,
): Promise<string[]> {
  const prefixes = (await listWorkspaceSourceRows({ orgId, workspaceId }))
    .filter((row) => row.status !== "ok" && !syncing.has(row.id))
    .map(lastGoodTarget)
    .filter((target) => target?.provider === adapter.provider)
    .flatMap((target) => (target ? adapter.managedPaths(target.scope) : []))
  assertManagedPaths(adapter, prefixes)
  return prefixes
}

/**
 * The managed files of the Workspaces. A path has its sha only when each
 * Workspace that owns the path has the same blob there. Also the paths of
 * each Workspace, and its files that need a new `sources` stamp.
 */
async function readExistingManaged(
  byWorkspace: ReadonlyMap<
    string,
    { prefixes: Set<string>; owners: readonly StampOwner[] }
  >,
  read: (
    workspaceId: string,
    owners: readonly StampOwner[],
  ) => Promise<ReadonlyArray<ExistingBlob>>,
): Promise<{
  files: Array<{ path: string; sha: string | null }>
  paths: Map<string, string[]>
  restamps: Map<string, GitFileChange[]>
}> {
  const paths = new Map<string, string[]>()
  const restamps = new Map<string, GitFileChange[]>()
  const shas = new Map<string, string | null>()
  const seen = new Map<string, number>()
  const trees: string[][] = []
  for (const [workspaceId, entry] of byWorkspace) {
    const prefixes = [...entry.prefixes]
    trees.push(prefixes)
    const owned: string[] = []
    const restamped: GitFileChange[] = []
    for (const blob of await read(workspaceId, entry.owners)) {
      if (!underAny(blob.path, prefixes)) continue
      owned.push(blob.path)
      seen.set(blob.path, (seen.get(blob.path) ?? 0) + 1)
      const before = shas.get(blob.path)
      shas.set(
        blob.path,
        before === undefined || before === blob.sha ? blob.sha : null,
      )
      if (blob.restamped !== undefined)
        restamped.push({ path: blob.path, content: blob.restamped })
    }
    paths.set(workspaceId, owned)
    restamps.set(workspaceId, restamped)
  }
  const files = [...shas].map(([path, sha]) => ({
    path,
    sha:
      seen.get(path) ===
      trees.filter((prefixes) => underAny(path, prefixes)).length
        ? sha
        : null,
  }))
  return { files, paths, restamps }
}

/**
 * Delete the managed files of removed or narrowed sources in one commit for
 * each provider. Paths that the last good target of a remaining source of the
 * Workspace owns stay, also when that source is not `ok`.
 */
export async function cleanupRemovedSources(input: {
  orgId: string
  workspaceId: string
  /** The Workspace revision whose projection removed the sources. */
  revision: string
  removed: ReadonlyArray<{
    provider: string | null
    connectionId: string | null
    scope: Record<string, unknown>
  }>
  adapters: Partial<Record<SourceProvider, SourceAdapter>>
  write: SliceWriter
}): Promise<WorkspaceSliceWrite[]> {
  // A remaining source keeps the files of its last good target, also when
  // its connection is gone or its entry is invalid for now.
  const remaining = (
    await listWorkspaceSourceRows({
      orgId: input.orgId,
      workspaceId: input.workspaceId,
    })
  )
    .map(lastGoodTarget)
    .filter((target) => target !== null)
  const writes: WorkspaceSliceWrite[] = []
  const byProvider = new Map<
    MirrorProvider,
    {
      connectionId: string
      prefixes: Set<string>
      keep: Set<string>
      removed: ConnectedSourceTarget[]
    }
  >()
  for (const source of input.removed) {
    const adapter = source.provider
      ? input.adapters[source.provider as SourceProvider]
      : undefined
    if (!adapter || adapter.keepFilesOnRemove || !source.connectionId) continue
    const kept = remaining
      .filter((row) => row.provider === adapter.provider)
      .flatMap((row) => adapter.managedPaths(row.scope))
    assertManagedPaths(adapter, kept)
    const removedPaths = adapter.managedPaths(source.scope)
    assertManagedPaths(adapter, removedPaths)
    // A path inside a kept path stays; a wider path keeps the kept files.
    const stale = removedPaths.filter((prefix) => !underAny(prefix, kept))
    if (!stale.length) continue
    const entry = byProvider.get(adapter.provider) ?? {
      connectionId: source.connectionId,
      prefixes: new Set<string>(),
      keep: new Set<string>(),
      removed: [],
    }
    entry.removed.push({
      provider: adapter.provider,
      connectionId: source.connectionId,
      scope: source.scope,
    })
    for (const prefix of stale) {
      entry.prefixes.add(prefix)
      for (const keep of kept) if (overlaps(prefix, keep)) entry.keep.add(keep)
    }
    byProvider.set(adapter.provider, entry)
  }
  for (const [provider, entry] of byProvider) {
    const write: WorkspaceSliceWrite = {
      orgId: input.orgId,
      workspaceId: input.workspaceId,
      provider,
      connectionId: entry.connectionId,
      files: [],
      ownedPrefixes: [...entry.prefixes].sort(),
      keepPrefixes: [...entry.keep].sort(),
      sourcesRevision: input.revision,
      removed: entry.removed,
    }
    await input.write(write)
    writes.push(write)
  }
  return writes
}
