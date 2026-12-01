import { existsSync } from "node:fs"
import { join } from "node:path"

import { pins, quiet, required, serve } from "./shared.mjs"

await serve(import.meta.url, () => {
  const tree = required(
    "RELEASE_TREE",
    "Check out the previous release with its dependencies, as the CI job upgrade-from-previous-release does, and set RELEASE_TREE to it.",
  )
  if (!existsSync(join(tree, "apps/backend/node_modules")))
    throw new Error(
      `RELEASE_TREE ${tree} has no apps/backend/node_modules. Run pnpm install --frozen-lockfile --filter "@ctxpipe/backend..." in it.`,
    )
  const { ref } = pins.previousRelease
  const expected = quiet(
    "git",
    ["rev-parse", `${ref}^{commit}`],
    `Run: git fetch origin tag ${ref}`,
  )
  const found = quiet(
    "git",
    ["-C", tree, "rev-parse", "HEAD"],
    `RELEASE_TREE ${tree} is not a git checkout.`,
  )
  if (found !== expected)
    throw new Error(
      `RELEASE_TREE ${tree} is at ${found}, not ${ref} (${expected}). Run: git -C ${tree} checkout --detach ${ref}`,
    )
})
