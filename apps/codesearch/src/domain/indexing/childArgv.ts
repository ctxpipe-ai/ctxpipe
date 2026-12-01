import { join, relative, sep } from "node:path"

import { REPO_CACHE_DIR } from "../../config/paths.js"

/**
 * The argv of a child of the broker for one repository, with no org or
 * repository id (ADR-079, decision 7): each process in the container can
 * read the argv of each other process. A path in the folder of the
 * repository (`<REPO_CACHE_DIR>/<org>/<repo>`: its checkouts, shards and job
 * folders) becomes relative to `cwd`, for example `../default.go.scip`,
 * `../../jobs/<uuid>/tmp/x` or `./cmd/api`, also after a `--flag=` prefix.
 * A relative path starts with `.`, so a folder name that starts with `-`
 * never reads as an option. The child must start in `cwd`. Throws when an
 * element still holds the org id or the repository id, so a new argv cannot
 * give them to other processes.
 */
export function childArgv(
  argv: readonly string[],
  input: { cwd: string; orgId: string; repoId: string },
): string[] {
  const scope = join(REPO_CACHE_DIR, input.orgId, input.repoId)
  return argv.map((part, index) => {
    const at = part.indexOf(scope)
    const path = at < 0 ? "" : part.slice(at)
    let result = part
    if (path === scope || path.startsWith(`${scope}${sep}`)) {
      const relativePath = relative(input.cwd, path) || "."
      result = `${part.slice(0, at)}${relativePath.startsWith(".") ? "" : `.${sep}`}${relativePath}`
    }
    if (result.includes(input.orgId) || result.includes(input.repoId))
      throw new Error(
        `Argument ${index} of ${argv[0]} holds the org or repository id (ADR-079, decision 7)`,
      )
    return result
  })
}
