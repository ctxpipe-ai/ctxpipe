import { isDeepStrictEqual } from "node:util"

import { type Alias, type Node, type parseDocument, visit } from "yaml"

import type { GitFileChange } from "../../services/git/file-change.js"
import {
  type GitPack,
  type GitRemoteRead,
  readGitFiles,
} from "../../services/git/pack.js"
import { parseYamlObject, splitFrontMatter } from "../ingestion/front-matter.js"
import {
  githubRepositoryNameSchema,
  githubRepositoryUrls,
} from "../workspace-sources/providers/github.js"
import { parseSourceFile } from "../workspace-sources/source-file-text.js"
import { readSourcesTree } from "../workspace-sources/source-tree.js"
import { listGithubMirrorFiles } from "./github-mirror-paths.js"
import {
  materializeMetadataAlias,
  updateKnowledgeMetadata,
} from "./knowledge-metadata.js"
import { normalizeWorkspaceRepositoryUrl } from "./slug.js"
import { documentTimes } from "./source-time.js"
import { githubRepoFullNameFromWorkspaceUrl } from "./write-status.js"

/** The YAML document of a front matter that `updateKnowledgeMetadata` edits. */
type FrontMatter = ReturnType<typeof parseDocument>

/**
 * The change of a GitHub repository rename or transfer in one Workspace
 * (CTX-1752; ADR-031 and ADR-050, revisions 2026-11-29), at the commit of
 * `pack`:
 *
 * 1. Each source file under `sources/github/` that names one of `fromUrls`
 *    gets the new `repository` value. Its path, its connection, its
 *    other keys, and its body stay. A GitHub name is unique, so the old name
 *    is the same repository for each connection.
 * 2. When a source file changed, or a source names the new name already,
 *    each pull request and issue mirror file of an old name moves to the
 *    folder of the new name. The match of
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
  /**
   * The URLs of the repository before the rename: the old name of the
   * webhook, and the names before it whose rename did not land yet.
   */
  fromUrls: readonly string[]
  /** The `owner/name` of the repository after the rename. */
  toRepository: string
}): Promise<{ files: GitFileChange[]; deletePaths: string[] }> {
  const to = input.toRepository.toLowerCase()
  const toUrl = normalizeWorkspaceRepositoryUrl(`https://github.com/${to}`)
  const fromUrls = new Set(
    input.fromUrls
      .map(normalizeWorkspaceRepositoryUrl)
      .filter((url) => url !== toUrl),
  )
  const froms = new Set(
    [...fromUrls].flatMap(
      (url) => githubRepoFullNameFromWorkspaceUrl(url) ?? [],
    ),
  )
  if (
    !froms.size ||
    !githubRepositoryNameSchema.safeParse(input.toRepository).success
  )
    return { files: [], deletePaths: [] }

  const files: GitFileChange[] = []
  // A source names the current name already: an earlier job renamed it.
  let renamedBefore = false
  const { sourceFiles } = await readSourcesTree(input.pack, input.read)
  for (const file of sourceFiles) {
    if (!file.path.startsWith("sources/github/") || file.text === undefined)
      continue
    const parsed = parseSourceFile(file.path, file.text)
    if (!parsed.ok || parsed.source.provider !== "github") continue
    const [named, ...more] = githubRepositoryUrls(parsed.source)
    if (named === toUrl && !more.length) renamedBefore = true
    if (!named || more.length || !fromUrls.has(named)) continue
    const content = withFrontMatter(file.text, (document) => {
      // An alias of the old value (for example `ref: *name`) keeps that
      // value: it becomes a copy before the change.
      const old = document.get("repository", true)
      const copies = new Map<Alias, Node>()
      visit(document, {
        Alias: (_key, alias) => {
          if (alias.resolve(document) === old)
            copies.set(alias, materializeMetadataAlias(document, alias))
        },
      })
      visit(document, { Alias: (_key, alias) => copies.get(alias) })
      document.set("repository", input.toRepository)
    })
    // Only `repository` may change: check it on the parsed result.
    const after = content === null ? null : parseSourceFile(file.path, content)
    if (
      after?.ok &&
      isDeepStrictEqual(
        { ...after.source, scope: { ...after.source.scope, repository: null } },
        {
          ...parsed.source,
          scope: { ...parsed.source.scope, repository: null },
        },
      ) &&
      after.source.scope.repository === input.toRepository
    )
      files.push({ path: file.path, content: content ?? "" })
  }
  // The mirrors of an old name move only when a source follows the rename.
  if (!files.length && !renamedBefore) return { files: [], deletePaths: [] }

  // Each target path of the new folder, with every copy that goes to it.
  const mirrors = (await listGithubMirrorFiles(input.pack, input.read)).filter(
    (file) => froms.has(file.repository) || file.repository === to,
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
      { path: file.path, moved: file.repository !== to, content },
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
    if (!winner) throw new Error("A mirror target has no copy")
    for (const copy of copies)
      if (copy.path !== target) deletePaths.push(copy.path)
    if (winner.moved || winner.path !== target)
      files.push({
        path: target,
        content: winner.moved
          ? (withFrontMatter(winner.content, (document) =>
              renameMirrorMetadata(document, input.toRepository),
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
 * Give a mirror file of an old name the new name in `repository` and in
 * `url`. Hydrate reads `repository` for the change edges of a pull
 * request, so a moved file targets the repository under its new name.
 */
function renameMirrorMetadata(document: FrontMatter, to: string): void {
  document.set("repository", to)
  const url = document.get("url")
  // `https://github.com/<owner>/<repo>/<pull or issues>/<number>`
  const match =
    typeof url === "string"
      ? /^https:\/\/github\.com\/[^/]+\/[^/]+\/(.+)$/i.exec(url)
      : null
  if (match) document.set("url", `https://github.com/${to}/${match[1]}`)
}
