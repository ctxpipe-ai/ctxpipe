import { declared, quiet, serve } from "./shared.mjs"

await serve(import.meta.url, () => {
  const expected = declared(
    "apps/backend/src/domain/workspaces/workspace-chat-opencode-cli.ts",
    /WORKSPACE_CHAT_OPENCODE_CLI = "opencode-ai@([^"]+)"/,
  )
  const found = quiet(
    "opencode",
    ["--version"],
    "Run pnpm install: the root devDependency opencode-ai puts opencode in node_modules/.bin, which factory check and pnpm put first on PATH.",
  )
  if (found !== expected)
    throw new Error(
      `OpenCode must be ${expected}; found ${found}. Run pnpm install, and run the check with node_modules/.bin first on PATH (factory check and pnpm do).`,
    )
})
