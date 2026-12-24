import { existsSync } from "node:fs"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"

import { afterAll, beforeAll, expect, it, vi } from "vitest"

// config/paths.js reads these variables when it loads.
const { root } = await vi.hoisted(async () => {
  const { mkdtempSync, realpathSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const root = realpathSync(mkdtempSync(join(tmpdir(), "scip-purge-")))
  vi.stubEnv("REPO_CACHE_DIR", join(root, "repo-cache"))
  vi.stubEnv("ZOEKT_INDEX_DIR", join(root, "zoekt-index"))
  return { root }
})

import { repositoryScopeDir } from "../../config/paths.js"
import { startS3Server } from "../../test/s3Server.js"
import { withRepositoryPurgeOperation } from "../indexing/indexConcurrency.js"
import { scipIndexPath } from "../repositories/paths.js"
import { purgeRepositoryFromDisk } from "../repositories/purge.js"
import { ensureScipIndex } from "./scipStore.js"
import { publishArtifact, shardStore } from "./shardStore.js"

// A repository purge while a graph read fetches the SCIP index of one of its
// checkouts. The store is the real S3 server of the tests; a middleware of
// the S3 client only holds the download of the index until the purge has
// started, and then sends it on.
const orgId = "org_scip_purge"
const repoId = "repo_scip_fetching"
const checkout = { orgId, repoId, checkoutKey: "default" }

let downloadStarted!: () => void
const started = new Promise<void>((resolve) => (downloadStarted = resolve))
let finishDownload!: () => void
const finished = new Promise<void>((resolve) => (finishDownload = resolve))

let server: Awaited<ReturnType<typeof startS3Server>>

beforeAll(async () => {
  server = await startS3Server()
  server.stubEnv("scip-purge")
  const published = join(root, "published")
  await mkdir(published)
  const file = join(
    published,
    basename(scipIndexPath(orgId, repoId, "default")),
  )
  await writeFile(file, "index")
  const store = shardStore()
  if (!store) throw new Error("shard store is not set")
  await publishArtifact(store, { ...checkout, kind: "scip" }, [file])
  store.client.middlewareStack.add(
    (next, context) => async (args) => {
      const key = (args.input as { Key?: string }).Key ?? ""
      if (context.commandName === "GetObjectCommand" && key.endsWith(".scip")) {
        downloadStarted()
        await finished
      }
      return next(args)
    },
    { step: "initialize", name: "holdScipDownload" },
  )
})

afterAll(async () => {
  shardStore()?.client.middlewareStack.remove("holdScipDownload")
  vi.unstubAllEnvs()
  await server?.stop()
  await rm(root, { recursive: true, force: true })
})

it("waits for a SCIP fetch of a checkout of the repository that runs, and then purges what it wrote", async () => {
  const read = ensureScipIndex(
    checkout,
    scipIndexPath(orgId, repoId, "default"),
    { timeoutMs: 60_000 },
  )
  await started
  let purged = false
  // The purge route runs the purge as the purge operation of the repository.
  const purge = withRepositoryPurgeOperation(repoId, () =>
    purgeRepositoryFromDisk({ orgId, repoId }),
  ).then(() => {
    purged = true
  })
  await new Promise((resolve) => setTimeout(resolve, 500))
  expect(purged).toBe(false)
  finishDownload()
  await Promise.all([read, purge])

  expect(existsSync(repositoryScopeDir(orgId, repoId))).toBe(false)
})
