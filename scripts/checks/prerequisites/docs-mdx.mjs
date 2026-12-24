import { serve, step } from "./shared.mjs"

await serve(import.meta.url, () =>
  step(
    "pnpm",
    ["--filter", "@ctxpipe/docs", "exec", "fumadocs-mdx"],
    "Fix the docs content.",
  ),
)
