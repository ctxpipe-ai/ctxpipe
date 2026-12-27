import { createHash } from "node:crypto"

export type ExistingSourceFile = {
  path: string
  sha: string | null
  bytes?: number
}
/** The files of one item in the repository, by path. */
export type ExistingSourceFiles = ReadonlyMap<string, ExistingSourceFile>

/**
 * A hash of the files of one item. A sync that reads only the changes keeps it
 * and compares it with the repository, so that a commit that failed or an edit
 * by hand starts a full read. A file with no hash is not the same in each
 * Workspace, so the result is null.
 *
 * `version` is the version of the text that the converter writes.
 */
export function sourceFilesHash(
  version: string,
  files: ReadonlyMap<string, string | null>,
): string | null {
  const hash = createHash("sha256").update(version)
  for (const [path, sha] of [...files].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (!sha) return null
    hash.update(`\0${path}\0${sha}`)
  }
  return hash.digest("hex")
}
