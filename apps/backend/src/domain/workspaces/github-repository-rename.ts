import type { GitFileChange } from "../../services/git/file-change.js"
import {
  type GitPack,
  type GitRemoteRead,
  readGitFiles,
} from "../../services/git/pack.js"
import { parseYamlObject, splitFrontMatter } from "../ingestion/front-matter.js"
import { githubSourceScopeRepositories } from "../workspace-sources/providers/github.js"
import { parseSourceFile } from "../workspace-sources/source-file-text.js"
import { readSourcesTree } from "../workspace-sources/source-tree.js"
import { listGithubMirrorFiles } from "./github-mirror-paths.js"
import { updateKnowledgeMetadata } from "./knowledge-metadata.js"
import { normalizeWorkspaceRepositoryUrl } from "./slug.js"
import { documentTimes } from "./source-time.js"
import { githubRepoFullNameFromWorkspaceUrl } from "./write-status.js"

/** The YAML document of a front matter that `updateKnowledgeMetadata` edits. */
type FrontMatter = FrontMatterOf<typeof updateKnowledgeMetadata>
type FrontMatterOf<T> = T extends (
  raw: string,
  edit: (document: infer D) => void,
) => string
  ? D
  : never

/** A GitHub `owner/name` as GitHub gives it in `full_name`. */
export const GITHUB_FULL_NAME = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/

/**
 * The change of a GitHub repository rename or transfer in one Workspace
 * (CTX-1752; ADR-031 and ADR-050, revisions 2026-11-29), at the commit of
 * `pack`:
 *
 * 1. Each source file under `sources/github/` that names the repository
 *    `fromUrl` gets the new `repository` value. Its path, its connection, its
 *    other keys, and its body stay. A GitHub name is unique, so the old name
 *    is the same repository for each connection.
 * 2. When a source file changed, each pull request and issue mirror file of
 *    the old repository moves to the folder of the new name. The match of
 *    the old folder ignores case. A moved file gets the new `repository` and
 *    `url` in its front matter.
 * 3. When the new folder has a file with the same name already, the copy
 *    with the later `updatedAt` stays. On a tie, the copy in the new folder
 *    stays.
 *
 * When no source file names the old repository, the plan
 * changes nothing: a repeated or a late webhook is a no-op.
 */
export async function planGithubRepositoryRename(input: {
  pack: GitPack
  read: GitRemoteRead | null
  /** The URL of the repository before the rename. */
  fromUrl: string
  /** The `owner/name` of the repository after the rename. */
  toRepository: string
}): Promise<{ files: GitFileChange[]; deletePaths: string[] }> {
  const fromUrl = normalizeWorkspaceRepositoryUrl(input.fromUrl)
  const from = githubRepoFullNameFromWorkspaceUrl(fromUrl)
  const to = input.toRepository.toLowerCase()
  if (!from || !GITHUB_FULL_NAME.test(input.toRepository) || from === to)
    return { files: [], deletePaths: [] }

  const files: GitFileChange[] = []
  const { sourceFiles } = await readSourcesTree(input.pack, input.read)
  for (const file of sourceFiles) {
    if (!file.path.startsWith("sources/github/") || file.text === undefined)
      continue
    const parsed = parseSourceFile(file.path, file.text)
    if (!parsed.ok || parsed.source.provider !== "github") continue
    const [named] = githubSourceScopeRepositories(parsed.source.scope)
    if (
      !named ||
      normalizeWorkspaceRepositoryUrl(`https://github.com/${named.name}`) !==
        fromUrl
    )
      continue
    const content = withFrontMatter(file.text, (document) =>
      document.set("repository", input.toRepository),
    )
    if (content !== null) files.push({ path: file.path, content })
  }
  if (!files.length) return { files: [], deletePaths: [] }

  // Each target path of the new folder, with every copy that goes to it.
  const mirrors = (await listGithubMirrorFiles(input.pack, input.read)).filter(
    (file) => file.repository === from || file.repository === to,
  )
  const contents = new Map(
    (
      await readGitFiles(
        input.pack,
        (path) => mirrors.some((file) => file.path === path),
        undefined,
        input.read,
      )
    ).map((file) => [file.path, file.content]),
  )
  const targets = new Map<
    string,
    Array<{ path: string; moved: boolean; content: string }>
  >()
  for (const file of mirrors) {
    const content = contents.get(file.path)
    if (content === undefined)
      throw new Error("A mirror file to move is missing from the tree")
    const target = `github/${file.folder}/${to}/${file.name}`
    targets.set(target, [
      ...(targets.get(target) ?? []),
      { path: file.path, moved: file.repository === from, content },
    ])
  }

  const deletePaths: string[] = []
  for (const [target, copies] of targets) {
    if (!copies.some((copy) => copy.moved)) continue
    // The later `updatedAt` wins; on a tie, a copy of the new folder wins,
    // and then the copy at the lowercase path.
    const [winner] = [...copies].sort(
      (a, b) =>
        updatedAtOf(target, b.content) - updatedAtOf(target, a.content) ||
        Number(a.moved) - Number(b.moved) ||
        Number(b.path === target) - Number(a.path === target) ||
        a.path.localeCompare(b.path),
    )
    if (!winner) continue
    for (const copy of copies)
      if (copy.path !== target) deletePaths.push(copy.path)
    if (winner.moved || winner.path !== target)
      files.push({
        path: target,
        content: winner.moved
          ? (withFrontMatter(winner.content, (document) =>
              renameMirrorMetadata(document, from, input.toRepository),
            ) ?? winner.content)
          : winner.content,
      })
  }
  return { files, deletePaths: deletePaths.sort() }
}

/**
 * `text` with its front matter changed by `edit`: the other keys, the
 * comments, and the body stay as they are. Null when the front matter does
 * not parse.
 */
function withFrontMatter(
  text: string,
  edit: (document: FrontMatter) => void,
): string | null {
  try {
    return updateKnowledgeMetadata(text, edit)
  } catch {
    return null
  }
}

/**
 * The `updatedAt` of a mirror file in milliseconds, or 0 when it has none.
 * It is the time that agents see (`documentTimes`).
 */
function updatedAtOf(path: string, content: string): number {
  const front = splitFrontMatter(content)
  const attributes = front ? parseYamlObject(front.yaml) : null
  const updatedAt = attributes
    ? documentTimes({ path, attributes, body: front?.body ?? "" }).updatedAt
    : null
  const time = updatedAt ? Date.parse(updatedAt) : Number.NaN
  return Number.isNaN(time) ? 0 : time
}

/**
 * Give a mirror file of the old repository the new name in `repository` and
 * in `url`. Hydrate reads `repository` for the change edges of a pull
 * request, so a moved file targets the repository under its new name.
 */
function renameMirrorMetadata(
  document: FrontMatter,
  from: string,
  to: string,
): void {
  document.set("repository", to)
  const url = document.get("url")
  const oldPrefix = `https://github.com/${from}/`
  if (
    typeof url === "string" &&
    url.toLowerCase().startsWith(oldPrefix.toLowerCase())
  )
    document.set(
      "url",
      `https://github.com/${to}/${url.slice(oldPrefix.length)}`,
    )
}
