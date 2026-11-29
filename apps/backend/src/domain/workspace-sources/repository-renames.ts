import { normalizeWorkspaceRepositoryUrl } from "../workspaces/slug.js"

/**
 * A GitHub repository rename that ctxpipe applied to a Workspace (CTX-1752):
 * GitHub confirmed it, and the rename job made a commit. The URLs are
 * normalized.
 */
export type RepositoryRename = { fromUrl: string; toUrl: string }

/**
 * The earlier normalized URLs of the repository at `gitUrl`, the latest
 * first: A, when A was renamed to B and B to `gitUrl`. `renames` is oldest
 * first.
 */
export function earlierRepositoryUrls(
  renames: readonly RepositoryRename[],
  gitUrl: string,
): string[] {
  let current = normalizeWorkspaceRepositoryUrl(gitUrl)
  const seen = new Set([current])
  const earlier: string[] = []
  for (;;) {
    let rename: RepositoryRename | undefined
    for (let index = renames.length - 1; index >= 0 && !rename; index--) {
      const candidate = renames[index]
      if (candidate?.toUrl === current && !seen.has(candidate.fromUrl))
        rename = candidate
    }
    if (!rename) return earlier
    seen.add(rename.fromUrl)
    earlier.push(rename.fromUrl)
    current = rename.fromUrl
  }
}

/**
 * True when a GitHub source that linked the one repository `linked` now
 * names the one repository `named` only because GitHub renamed it. Thus the
 * source keeps its link: no refusal, no unlink retraction, and no new pin.
 */
export function isGithubRename(
  renames: readonly RepositoryRename[],
  linked: readonly string[],
  named: readonly string[],
): boolean {
  const [from] = linked
  const [to] = named
  return (
    linked.length === 1 &&
    named.length === 1 &&
    from !== undefined &&
    to !== undefined &&
    earlierRepositoryUrls(renames, to).includes(
      normalizeWorkspaceRepositoryUrl(from),
    )
  )
}
