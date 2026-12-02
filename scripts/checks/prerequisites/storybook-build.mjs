import { existsSync } from "node:fs"
import { join } from "node:path"

import { root, serve, step } from "./shared.mjs"

// CI downloads the build of its Storybook job and sets
// SKIP_STORYBOOK_BUILD=1, as for scripts/ci/storybook-plays.mjs.
await serve(import.meta.url, () => {
  if (process.env.SKIP_STORYBOOK_BUILD !== "1")
    step(
      "pnpm",
      ["--filter", "@ctxpipe/ui", "build-storybook"],
      "Fix the Storybook build.",
    )
  if (!existsSync(join(root, "apps/ui/storybook-static/index.json")))
    throw new Error(
      "apps/ui/storybook-static/index.json is missing. Unset SKIP_STORYBOOK_BUILD to build Storybook.",
    )
})
