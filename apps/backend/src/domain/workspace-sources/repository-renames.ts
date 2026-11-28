import { normalizeWorkspaceRepositoryUrl } from "../workspaces/slug.js"

/** A GitHub repository rename that a verified webhook reported (CTX-1752). */
export type RepositoryRename = { fromUrl: string; toUrl: string }

/**
 * The earlier normalized URLs of the repository at `gitUrl`, the latest
 * first: A, when A was renamed to B and B to `gitUrl`.
 */
export function earlierRepositoryUrls(
  renames: readonly RepositoryRename[],
  gitUrl: string,
): string[] {
  let current = normalizeWorkspaceRepositoryUrl(gitUrl)
  const seen = new Set([current])
  const earlier: string[] = []
  for (;;) {
    const rename = renames.findLast(
      (candidate) =>
        candidate.toUrl === current && !seen.has(candidate.fromUrl),
    )
    if (!rename) return earlier
    seen.add(rename.fromUrl)
    earlier.push(rename.fromUrl)
    current = rename.fromUrl
  }
}
