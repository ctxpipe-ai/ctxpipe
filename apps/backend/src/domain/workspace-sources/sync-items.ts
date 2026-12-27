import { formatUnknownError } from "../../db/transientDbRetry.js"
import {
  countSourceFailure,
  type SourceSyncState,
} from "../../lib/connection-config.js"
import {
  type ItemSyncConnectionType,
  saveConnectionSourceSync,
} from "../../models/connection-source-sync.js"
import { getLogger } from "../../observability/logger.js"
import {
  connectorPathMatchesPreservation,
  withoutUnchanged,
} from "../../services/connectors/assets.js"
import type { GitFileChange } from "../../services/git/file-change.js"
import type { SourceFetchResult } from "./adapter.js"

/**
 * An item that is gone or out of reach in this many sync cycles goes out of
 * access. Before that, the Workspace keeps its last copy.
 */
export const SOURCE_ITEM_MAX_TRIES = 3

/** One selected item of a source, for example a pipeline or a service. */
export type SourceItem = {
  /** The key of its failure count, `<kind>:<id>`. */
  key: string
  /** The path prefix of its files. */
  root: string
}

/** Why items of a source failed in too many sync cycles, each reason once. */
export const lostSourceItems = (
  sourceSync: SourceSyncState | undefined,
  items: readonly SourceItem[],
): string[] => [
  ...new Set(
    items.flatMap(({ key }) => {
      const failure = sourceSync?.failures[key]
      return failure && failure.tries >= SOURCE_ITEM_MAX_TRIES
        ? [failure.detail]
        : []
    }),
  ),
]

type SourceItemFiles = {
  files: GitFileChange[]
  /** Paths and prefixes that stay, for example an asset that did not download. */
  preserve?: string[]
}

/** The paths of an item that `read` does not write and does not preserve. */
export function staleSourcePaths(
  paths: readonly string[],
  read: SourceItemFiles,
): string[] {
  // A large item can keep thousands of paths, so an exact path needs no scan.
  const desired = new Set([
    ...read.files.map((file) => file.path),
    ...(read.preserve ?? []),
  ])
  return paths.filter(
    (path) =>
      !desired.has(path) &&
      !read.preserve?.some((preserve) =>
        connectorPathMatchesPreservation(path, preserve),
      ),
  )
}

/**
 * The full sync of a connection whose sources select items. It reads each item
 * on its own, so one failure skips only that item. An item that cannot be read
 * keeps its files. The result is a patch: the changed files, and the files that
 * left their item.
 */
export async function syncSourceItems<I extends SourceItem>(input: {
  provider: ItemSyncConnectionType
  orgId: string
  connectionId: string
  /** Each item that the sources select. The counts of other items go away. */
  items: readonly I[]
  /** The items that this sync does not read. They keep files and counts. */
  skip?: (item: I) => boolean
  sourceSync: SourceSyncState | undefined
  countFailures: boolean
  existing: ReadonlyArray<{ path: string; sha: string | null }> | undefined
  /** The files of one item, or why the provider does not give the item. */
  read: (item: I) => Promise<SourceItemFiles | { missing: string }>
  /** True when the provider does not accept the credentials any more. */
  isRevoked: (error: unknown) => boolean
  markRevoked: () => Promise<unknown>
}): Promise<SourceFetchResult> {
  const { provider, orgId, connectionId, existing = [] } = input
  const existingPaths = existing.map((file) => file.path)
  const failures = { ...input.sourceSync?.failures }
  const files: GitFileChange[] = []
  const deletePaths: string[] = []
  const keepPaths: string[] = []
  const unreachable: NonNullable<SourceFetchResult["unreachable"]> = []
  const now = new Date()
  let revoked = false
  for (const item of input.items) {
    if (revoked || input.skip?.(item)) {
      keepPaths.push(item.root)
      continue
    }
    try {
      const read = await input.read(item)
      if ("missing" in read) {
        keepPaths.push(item.root)
        const counted = countSourceFailure({
          count: input.countFailures,
          failures,
          key: item.key,
          now,
          detail: (tries) => `${read.missing} (${tries} failed syncs)`,
        })
        if (counted && counted.tries >= SOURCE_ITEM_MAX_TRIES)
          unreachable.push({
            path: item.root,
            status: "out_of_access",
            detail: counted.detail,
          })
        continue
      }
      delete failures[item.key]
      files.push(...read.files)
      deletePaths.push(
        ...staleSourcePaths(
          existingPaths.filter((path) => path.startsWith(item.root)),
          read,
        ),
      )
    } catch (error) {
      keepPaths.push(item.root)
      if (input.isRevoked(error)) {
        revoked = true
        await input.markRevoked()
        continue
      }
      // A provider outage: keep the last copy, and do not count it.
      getLogger().warn("Source item capture failed", {
        step: `${provider}.sources.capture`,
        connectionId,
        item: item.key,
        error: formatUnknownError(error),
      })
    }
  }
  const selected = new Set(input.items.map((item) => item.key))
  await saveConnectionSourceSync({
    type: provider,
    orgId,
    connectionId,
    sourceSync: {
      failures: Object.fromEntries(
        Object.entries(failures).filter(([key]) => selected.has(key)),
      ),
    },
  })
  return {
    files: withoutUnchanged(files, existing),
    deletePaths,
    keepPaths,
    unreachable,
  }
}
