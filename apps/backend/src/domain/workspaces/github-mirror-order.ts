import {
  type GitFileChange,
  gitFileBytes,
} from "../../services/git/file-change.js"
import { nativeGit } from "../../services/git/pack.js"
import { parseSimpleFrontMatter } from "./layout.js"
import { documentTimes } from "./source-time.js"

/** The provider `updatedAt` of a mirror file, as an ISO time, or null. */
function updatedAt(path: string, bytes: Buffer) {
  const parsed = parseSimpleFrontMatter(bytes.toString("utf8"))
  return parsed.malformed ? null : documentTimes({ path, ...parsed }).updatedAt
}

/**
 * The conflict label of a semantic merge that had no model answer
 * (`markGitConflict`). A GitHub render copies authored text as it is, so only
 * this label, not any marker, shows a damaged file.
 */
const MERGE_MARKER = /^>{7} ctxpipe write/m

/**
 * Decide each path of a GitHub pull request or issue mirror write against
 * the tip (ADR-031, revision 2026-12-22; ADR-047). Each path keeps one whole
 * file: the tip or the incoming render. No model and no text merge changes
 * a provider file.
 *
 * `base` is the commit that the run read before it asked GitHub; `tip` is
 * the commit that the write goes onto. Both must be in `directory`. A path
 * whose order is not known stops the whole write: nothing changes, and the
 * caller fails the job with the returned reason.
 */
export async function orderGithubMirrorChange(input: {
  directory: string
  root: string
  base: string
  tip: string
  files: readonly GitFileChange[]
  deletePaths: readonly string[]
}): Promise<
  { files: GitFileChange[]; deletePaths: string[] } | { stopped: string }
> {
  const read = async (sha: string, path: string) => {
    const full = input.root ? `${input.root}/${path}` : path
    const entry = await nativeGit(input.directory, [
      "ls-tree",
      "-z",
      sha,
      "--",
      full,
    ])
    if (!/^100(?:644|755) blob /.test(entry.toString())) return null
    return nativeGit(input.directory, ["show", `${sha}:${full}`])
  }
  // The file at the base and on the tip. When no other writer changed the
  // default branch, they are one read.
  const sides = async (path: string) => {
    const tip = await read(input.tip, path)
    const base = input.base === input.tip ? tip : await read(input.base, path)
    const unchanged = base === null ? tip === null : !!tip?.equals(base)
    return { tip, base, unchanged }
  }
  /** Paths that another write changed after this run read them. */
  const concurrent: string[] = []
  /** Paths whose new render has no time to compare with the tip. */
  const untimed: string[] = []
  const files: GitFileChange[] = []
  for (const file of input.files) {
    const incoming = gitFileBytes(file)
    const { tip, base, unchanged } = await sides(file.path)
    if (tip?.equals(incoming)) continue
    if (!tip) {
      // Another writer removed the file after this run read it (a provider
      // deletion, a cleanup, an unlink, a rename, a person): it stays
      // removed. Else it is a new item.
      if (!base) files.push(file)
      continue
    }
    const tipTime = MERGE_MARKER.test(tip.toString("utf8"))
      ? null
      : updatedAt(file.path, tip)
    if (tipTime === null) {
      // A damaged file or a file with no time: the incoming file replaces
      // it when no other writer changed it.
      if (unchanged) files.push(file)
      else concurrent.push(file.path)
      continue
    }
    const incomingTime = updatedAt(file.path, incoming)
    if (incomingTime === null) {
      // A render with no time never replaces a file that has one.
      untimed.push(file.path)
      continue
    }
    // The newer provider version wins. On the same version, the incoming
    // render (a restamp or a new renderer) replaces only a file that no
    // other writer changed; else the concurrent render on the tip stays.
    if (incomingTime > tipTime || (incomingTime === tipTime && unchanged))
      files.push(file)
  }
  const deletePaths: string[] = []
  for (const path of input.deletePaths) {
    const { tip, unchanged } = await sides(path)
    if (!tip) continue
    // A delete is based on what this run read: another writer that changed
    // the file since then may hold a newer version.
    if (unchanged) deletePaths.push(path)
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
