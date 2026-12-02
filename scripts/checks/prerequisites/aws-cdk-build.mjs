import { serve, step } from "./shared.mjs"

await serve(import.meta.url, () =>
  step(
    "pnpm",
    ["--filter", "@ctxpipe/aws-cdk", "build"],
    "Fix the @ctxpipe/aws-cdk build.",
  ),
)
