import { gitBlobSha } from "../../services/connectors/assets.js"
import {
  type GitFileChange,
  gitFileBytes,
} from "../../services/git/file-change.js"
import { hasMergeDamage } from "../../services/git/merge-tree.js"
import { listPackBlobs, nativeGit } from "../../services/git/pack.js"
import type { ConnectorMirrorSource } from "./connector-mirror-input.js"
import { parseSimpleFrontMatter } from "./layout.js"
import { documentTimes } from "./source-time.js"

/** The provider update time of a mirror file, as text that sorts, or null. */
function updatedAt(path: string, bytes: Buffer) {
  const parsed = parseSimpleFrontMatter(bytes.toString("utf8"))
  const { latest } = parsed.attributes
  // `documentTimes` cuts a Slack ts to milliseconds, and the digits after
  // them give the order of two replies. Each ts has the same length.
  if (path.startsWith("slack/") && typeof latest === "string") return latest
  return documentTimes({ path, ...parsed }).updatedAt
}

/**
 * Decide each path of a connector mirror write against the tip (ADR-031,
 * revisions 2026-12-22 and 2026-12-29; ADR-047). Each path keeps one whole
 * file: the tip or the incoming render. No model and no text merge changes
 * a provider file.
 *
 * `base` is the commit that the run read before it wrote; `tip` is the
 * commit that the write goes onto. Both must be in `directory`. When the
 * times do not give the order of two versions, the kind of the mirror
 * decides:
 *
 * - A GitHub pull request or issue mirror stops the whole write: nothing
 *   changes, and the caller fails the job with the returned reason.
 * - Each other mirror writes the incoming file or delete. Its files with no
 *   time are assets and tables that many writes change, so a stop would lose
 *   the other items of the write.
 */
export async function orderMirrorChange(input: {
  mirror: ConnectorMirrorSource
  directory: string
  root: string
  base: string
  tip: string
  files: readonly GitFileChange[]
  deletePaths: readonly string[]
}): Promise<
  { files: GitFileChange[]; deletePaths: string[] } | { stopped: string }
> {
  const { directory, root } = input
  const stops = "gitUrl" in input.mirror
  const blobsAt = async (sha: string) =>
    new Map(
      (await listPackBlobs(directory, { sha, root })).map((blob) => [
        blob.path,
        blob.sha,
      ]),
    )
  const tips = await blobsAt(input.tip)
  // When no other writer changed the default branch, they are one read.
  const bases = input.base === input.tip ? tips : await blobsAt(input.base)
  /** True when no other writer changed the file after this run read it. */
  const unchanged = (path: string) =>
    tips.has(path) && tips.get(path) === bases.get(path)
  /** Paths that another write changed after this run read them. */
  const concurrent: string[] = []
  /** Paths whose new render has no time to compare with the tip. */
  const untimed: string[] = []
  const files: GitFileChange[] = []
  for (const file of input.files) {
    const incoming = gitFileBytes(file)
    const tipSha = tips.get(file.path)
    if (!tipSha) {
      // Another writer removed the file after this run read it (a provider
      // deletion, a cleanup, an unlink, a rename, a person): it stays
      // removed. Else it is a new item.
      if (!bases.has(file.path)) files.push(file)
      continue
    }
    if (tipSha === gitBlobSha(incoming)) continue
    const tip = await nativeGit(directory, ["cat-file", "blob", tipSha])
    // A damaged file has no time.
    const tipTime = hasMergeDamage(tip.toString("utf8"))
      ? null
      : updatedAt(file.path, tip)
    const incomingTime = updatedAt(file.path, incoming)
    if (tipTime !== null && incomingTime !== null) {
      // The newer provider version wins. On the same version, the incoming
      // render (a restamp or a new renderer) replaces only a file that no
      // other writer changed; else the concurrent render on the tip stays.
      if (
        incomingTime > tipTime ||
        (incomingTime === tipTime && unchanged(file.path))
      )
        files.push(file)
      continue
    }
    if (!stops || (tipTime === null && unchanged(file.path))) files.push(file)
    else if (tipTime === null) concurrent.push(file.path)
    else untimed.push(file.path)
  }
  const deletePaths: string[] = []
  for (const path of input.deletePaths) {
    if (!tips.has(path)) continue
    // Another writer that changed the file since this run read it may hold a
    // newer version.
    if (!stops || unchanged(path)) deletePaths.push(path)
    else concurrent.push(path)
  }
  const reasons = [
    ...(concurrent.length
      ? [
          `another write changed ${concurrent.join(", ")} at the same time, and the order of the two versions is not known`,
        ]
      : []),
    ...(untimed.length
      ? [
          `the new GitHub render of ${untimed.join(", ")} has no update time, so it cannot replace the file on the default branch`,
        ]
      : []),
  ]
  if (reasons.length)
    return {
      stopped: `The GitHub mirror write stopped: ${reasons.join("; ")}. The default branch keeps its version. The next sync of the pull request or issue writes it again.`,
    }
  return { files, deletePaths }
}
