import { defineConfig } from "vitest/config"

// The live canaries call a real host CLI and its model, so these files do not
// end in `.test.ts` and the PR suite never runs them. The host check
// `build:codex-judge-canary` runs them (scripts/checks/projects.mjs).
export default defineConfig({
  test: { include: ["test/**/*.canary.ts"] },
})
