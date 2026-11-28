import YAML from "yaml"

import type { GitFileChange } from "../../services/git/file-change.js"
import {
  type GitPack,
  type GitRemoteRead,
  readGitFiles,
} from "../../services/git/pack.js"
import { splitFrontMatter } from "../ingestion/front-matter.js"
import { githubSourceScopeRepositories } from "../workspace-sources/providers/github.js"
import {
  parseSourceFile,
  withSourceFrontMatterValue,
} from "../workspace-sources/source-file-text.js"
import { readSourcesTree } from "../workspace-sources/source-tree.js"
import { listGithubMirrorFiles } from "./github-mirror-paths.js"
import { normalizeWorkspaceRepositoryUrl } from "./slug.js"
import { githubRepoFullNameFromWorkspaceUrl } from "./write-status.js"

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
    const content = withSourceFrontMatterValue(
      file.text,
      "repository",
      input.toRepository,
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
        updatedAtOf(b.content) - updatedAtOf(a.content) ||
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
          ? renamedMirror(winner.content, from, input.toRepository)
          : winner.content,
      })
  }
  return { files, deletePaths: deletePaths.sort() }
}

/** The `updatedAt` of a mirror file in milliseconds, or 0 when it has none. */
function updatedAtOf(content: string): number {
  const front = splitFrontMatter(content)
  if (!front) return 0
  try {
    const value = (YAML.parse(front.yaml) as { updatedAt?: unknown } | null)
      ?.updatedAt
    const time = typeof value === "string" ? Date.parse(value) : Number.NaN
    return Number.isNaN(time) ? 0 : time
  } catch {
    return 0
  }
}

/**
 * A mirror file of the old repository with the new name in `repository` and
 * in `url`. Hydrate reads `repository` for the change edges of a pull
 * request, so a moved file targets the repository under its new name.
 */
function renamedMirror(content: string, from: string, to: string): string {
  const front = splitFrontMatter(content)
  if (!front) return content
  const document = YAML.parseDocument(front.yaml)
  if (document.errors.length) return content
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
  return `---\n${document.toString()}---\n${front.body}`
}
