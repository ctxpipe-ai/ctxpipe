// Native subprocess fixture: the production codesearch app, its own pool, and HTTP listener.
import { writeFile } from "node:fs/promises"

import { initLogger } from "evlog"

import { createApp } from "../../../codesearch/src/app/app.js"
import { useSandboxRunner } from "../../../codesearch/src/domain/sandbox/checkoutSandbox.js"
import { runDirect } from "../../../codesearch/src/test/directSandbox.js"

// Silent, not disabled: with logging disabled, evlog's Hono middleware sets no
// request logger, and a codesearch route that calls getLogger() answers 500.
// The fixture and codesearch load the same evlog module when the lockfile
// resolves them to one copy, so this setting reaches the codesearch app.
initLogger({ silent: true })
const readyFile = process.argv[2]
if (!readyFile) throw new Error("A ready-file path is required")
const authSecret = process.env.AUTH_SECRET
if (!authSecret)
  throw new Error("AUTH_SECRET is required for the native service")
// This codesearch is not root, so it cannot start the checkout sandbox. The
// backend contracts test the HTTP contract; the codesearch image lane proves
// the sandbox.
useSandboxRunner(runDirect)
const app = createApp({
  DATABASE_URL: process.env.DATABASE_URL,
  AUTH_SECRET: authSecret,
  PORT: 0,
  NODE_ENV: "test",
})
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch })
await writeFile(readyFile, JSON.stringify({ port: server.port }))
process.once("SIGTERM", () => {
  server.stop(true)
  process.exit(0)
})
