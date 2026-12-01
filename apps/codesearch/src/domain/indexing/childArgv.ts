import { join, relative, sep } from "node:path"

import { REPO_CACHE_DIR } from "../../config/paths.js"

/**
 * The argv of a child of the broker for one repository, with no org or
 * repository id (ADR-079, decision 7): each process in the container can
 * read the argv of each other process. A path in the folder of the
 * repository (`<REPO_CACHE_DIR>/<org>/<repo>`: its checkouts, shards and job
 * folders) becomes relative to `cwd`, for example `../default.go.scip` or
 * `../../jobs/<uuid>/tmp/x`, also after a `--flag=` prefix. The child must
 * start in `cwd`. Throws when an element still holds the org id or the
 * repository id, so a new argv cannot give them to other processes.
 */
export function childArgv(
  argv: readonly string[],
  input: { cwd: string; orgId: string; repoId: string },
): string[] {
  const scope = join(REPO_CACHE_DIR, input.orgId, input.repoId)
  return argv.map((part, index) => {
    const at = part.indexOf(scope)
    const path = at < 0 ? "" : part.slice(at)
    const result =
      path === scope || path.startsWith(`${scope}${sep}`)
        ? `${part.slice(0, at)}${relative(input.cwd, path) || "."}`
        : part
    if (result.includes(input.orgId) || result.includes(input.repoId))
      throw new Error(
        `Argument ${index} of ${argv[0]} holds the org or repository id (ADR-079, decision 7)`,
      )
    return result
  })
}
