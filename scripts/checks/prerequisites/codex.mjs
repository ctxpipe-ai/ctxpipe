import { quiet, serve } from "./shared.mjs"

// The Codex judge canary calls the real `codex` and its model with the login
// of the host. CI has no Codex login, so the check runs only on a host.
await serve(import.meta.url, () => {
  if (process.env.CI)
    throw new Error(
      "The Codex judge canary runs only on a host with a Codex login, never in CI.",
    )
  quiet(
    "codex",
    ["login", "status"],
    "Install the Codex CLI and log in (codex login), or set CODEX_HOME to a folder with a login.",
  )
})
