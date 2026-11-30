import { serve, step } from "./shared.mjs"

await serve(import.meta.url, () =>
  step(
    process.execPath,
    ["packages/aws-cdk/scripts/stamp-image-tag.mjs"],
    "Fix the image tag stamp.",
  ),
)
