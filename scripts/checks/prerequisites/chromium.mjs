import { join } from "node:path"

import { root, serve, step } from "./shared.mjs"

await serve(import.meta.url, () =>
  step(
    "pnpm",
    ["exec", "playwright", "install", "chromium"],
    "Install the Playwright Chromium.",
    join(root, "apps/ui"),
  ),
)
