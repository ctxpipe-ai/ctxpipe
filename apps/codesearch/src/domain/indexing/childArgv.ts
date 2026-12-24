import { relative, sep } from "node:path"

import { brokerDataRoots } from "../../utils/brokerSpawn.js"

/**
 * The argv of a child of the broker for one repository, with no data path
 * and no org or repository id (ADR-079, decision 7): each process in the
 * container can read the argv of each other process. A path below a data
 * folder (`brokerDataRoots`: the checkouts, shards, job folders and caches)
 * becomes relative to `cwd`, for example `../default.go.scip`,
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
  return argv.map((part, index) => {
    const at = Math.min(
      ...brokerDataRoots()
        .map((root) => part.indexOf(`${root}${sep}`))
        .filter((found) => found >= 0),
    )
    let result = part
    if (Number.isFinite(at)) {
      const relativePath = relative(input.cwd, part.slice(at)) || "."
      result = `${part.slice(0, at)}${relativePath.startsWith(".") ? "" : `.${sep}`}${relativePath}`
    }
    if (result.includes(input.orgId) || result.includes(input.repoId))
      throw new Error(
        `Argument ${index} of ${argv[0]} holds the org or repository id (ADR-079, decision 7)`,
      )
    return result
  })
}
