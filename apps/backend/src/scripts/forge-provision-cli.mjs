#!/usr/bin/env node
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { cwd } from "node:process"
import { fileURLToPath } from "node:url"

const dry = process.env.FORGE_PROVISION_DRY_RUN === "1"
if (dry) {
  process.stdout.write("forge provision dry run\n")
  process.exit(0)
}

const token = process.env.FORGE_API_TOKEN
const site = process.env.FORGE_SITE
// The product name that `forge install -p` takes: Confluence or Jira.
const product = process.env.FORGE_PRODUCT
const email = process.env.FORGE_EMAIL?.trim()
const name = process.env.FORGE_APP_NAME ?? "ctxpipe-forge"
const existing = process.env.EXISTING_APP_ID?.trim()
// The connection has an install only when the install event saved its id.
const installed = process.env.EXISTING_INSTALLATION_ID?.trim()
// "deploy" registers (when new) and deploys. "install" installs on the site.
// The worker saves the registered app id between the two phases.
const phase = process.argv[2]
const developerSpaceIdFromArgv = process.argv[3]?.trim()
if (phase !== "deploy" && phase !== "install") {
  process.stderr.write('Pass the phase "deploy" or "install"\n')
  process.exit(1)
}
if (!token || !site || !product || !email) {
  process.stderr.write(
    "Missing FORGE_API_TOKEN, FORGE_SITE, FORGE_PRODUCT, or FORGE_EMAIL (Atlassian account email for the token)\n",
  )
  process.exit(1)
}

const stdio = "inherit"
// Forge stores settings under $HOME; some worker users have unset HOME — still need writable config dir.
const env = {
  ...process.env,
  FORGE_API_TOKEN: token,
  FORGE_EMAIL: email,
  HOME: cwd(),
}

/** Script lives at apps/backend/src/scripts → backend root two levels up. */
const BACKEND_PKG_ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
)

/** Explicit path avoids PATH shims that break when HOME is overridden (Volta forge stub + isolated HOME cwd). Workers without a workspace install rely on global `forge` on PATH. */
function resolveForgeExecutable() {
  const linked = join(BACKEND_PKG_ROOT, "node_modules", ".bin", "forge")
  if (existsSync(linked)) return linked
  return "forge"
}

function forge(args) {
  execFileSync(resolveForgeExecutable(), args, { stdio, env, cwd: cwd() })
}

try {
  // Containers / OpenWorkflow workers are non‑TTY; Forge otherwise prompts for usage analytics consent
  // and throws "Prompts can not be meaningfully rendered in non-TTY environments".
  forge(["settings", "set", "usage-analytics", "false"])
  if (phase === "install") {
    const installArgs = [
      "install",
      "-e",
      "production",
      "-s",
      site,
      "-p",
      product,
      "--non-interactive",
      "--verbose",
    ]
    // Provisioning is an explicit operator action; existing installs must accept
    // manifest scope additions or attachment capture remains silently unusable.
    // An app ID alone does not show an install: a failed install keeps the ID.
    if (installed) installArgs.push("--upgrade", "--confirm-scopes")
    forge(installArgs)
    process.stdout.write(`OK ${cwd()}\n`)
    process.exit(0)
  }
  if (!existing) {
    const registerArgs = ["register", name]
    if (developerSpaceIdFromArgv) {
      registerArgs.push("-s", developerSpaceIdFromArgv, "-y")
    }
    registerArgs.push("--verbose")
    forge(registerArgs)
  }
  forge([
    "deploy",
    "-e",
    "production",
    "--non-interactive",
    "--approve",
    "MAJOR_VERSION_RULE",
    "--verbose",
  ])
  process.stdout.write(`OK ${cwd()}\n`)
} catch (e) {
  process.stderr.write(e instanceof Error ? e.message : String(e))
  process.exit(1)
}
