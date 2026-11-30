import { execFileSync } from "node:child_process"

import { serve } from "./shared.mjs"

await serve(import.meta.url, () => {
  for (const binary of ["zoekt-index", "zoekt-webserver"])
    try {
      execFileSync(binary, ["-h"], { stdio: "ignore", timeout: 10_000 })
    } catch {
      throw new Error(
        `${binary} is missing. Run scripts/zoekt/build.sh: it builds the pinned zoekt into .tools/bin, which factory check puts first on PATH.`,
      )
    }
})
