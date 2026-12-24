import { quiet, serve } from "./shared.mjs"

await serve(import.meta.url, () =>
  quiet(
    "ast-grep",
    ["--version"],
    "Run pnpm install: the root devDependency @ast-grep/cli puts ast-grep in node_modules/.bin, which factory check and pnpm put first on PATH.",
  ),
)
