import type { WorkspaceSliceWrite } from "./sync.js"

/**
 * Write every slice file and delete the stale files under the owned paths.
 * Files under `keepPrefixes` stay. A file that another writer removed during
 * the provider read stays removed. The connector mirror write skips files
 * whose content did not change.
 */
export function diffSlice(
  write: Pick<
    WorkspaceSliceWrite,
    "files" | "ownedPrefixes" | "keepPrefixes" | "deletePaths" | "pathsBefore"
  >,
  paths: readonly string[],
): { files: WorkspaceSliceWrite["files"]; deletePaths: string[] } {
  const wanted = new Set(write.files.map((file) => file.path))
  const under = (path: string, prefixes: readonly string[]) =>
    prefixes.some((prefix) => path.startsWith(prefix))
  const present = new Set(paths)
  const before = new Set(write.pathsBefore)
  const files = write.files.filter(
    (file) => present.has(file.path) || !before.has(file.path),
  )
  if (write.deletePaths) {
    return {
      files,
      deletePaths: write.deletePaths.filter((path) => present.has(path)),
    }
  }
  return {
    files,
    deletePaths: paths.filter(
      (path) =>
        !wanted.has(path) &&
        under(path, write.ownedPrefixes) &&
        !under(path, write.keepPrefixes),
    ),
  }
}
