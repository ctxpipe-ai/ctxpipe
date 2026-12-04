import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, expect, it, vi } from "vitest"

import { zoektStoreDirFromIndexDir } from "../../config/paths.js"
import { startS3Server } from "../../test/s3Server.js"
import { publishArtifact, shardStore } from "../store/shardStore.js"
import {
  isRepoPinned,
  pinRepos,
  purgeZoektShardsOfRepository,
  resetPinManagerForTests,
} from "./pinManager.js"
import { zoektRepositoryName, zoektShardFilePrefix } from "./shardPrefix.js"

// A repository purge while the first S3 fetch of one of its checkouts runs:
// that checkout has no pin, cold shard or manifest copy yet. The store is the
// real S3 server of the tests; a middleware of the S3 client only holds the
// shard download until the purge has started, and then sends it on.
const orgId = "org_purge"
const repoId = "repo_fetching"
const checkoutKey = `rev:${"b".repeat(40)}`
const zoektName = zoektRepositoryName({ orgId, repoId, checkoutKey })
const shard = `${zoektShardFilePrefix(zoektName)}v16.00000.zoekt`

let downloadStarted!: () => void
const started = new Promise<void>((resolve) => (downloadStarted = resolve))
let finishDownload!: () => void
const finished = new Promise<void>((resolve) => (finishDownload = resolve))

let server: Awaited<ReturnType<typeof startS3Server>>
let root: string

beforeAll(async () => {
  server = await startS3Server()
  server.stubEnv("purge")
  resetPinManagerForTests()
  root = await mkdtemp(join(tmpdir(), "pin-purge-"))
  const published = join(root, "published")
  await mkdir(published)
  await writeFile(join(published, shard), "shard")
  const store = shardStore()
  if (!store) throw new Error("shard store is not set")
  await publishArtifact(store, { orgId, repoId, checkoutKey, kind: "zoekt" }, [
    join(published, shard),
  ])
  store.client.middlewareStack.add(
    (next, context) => async (args) => {
      const key = (args.input as { Key?: string }).Key ?? ""
      if (
        context.commandName === "GetObjectCommand" &&
        key.endsWith(".zoekt")
      ) {
        downloadStarted()
        await finished
      }
      return next(args)
    },
    { step: "initialize", name: "holdShardDownload" },
  )
})

afterAll(async () => {
  shardStore()?.client.middlewareStack.remove("holdShardDownload")
  resetPinManagerForTests()
  vi.unstubAllEnvs()
  await server?.stop()
  await rm(root, { recursive: true, force: true })
})

it("waits for a fetch of a checkout of the repository that runs, and then purges what it wrote", async () => {
  const coldDir = join(root, "zoekt-index")
  const hotDir = join(root, "zoekt-hot")
  for (const dir of [coldDir, hotDir]) await mkdir(dir, { recursive: true })

  const pin = pinRepos([{ zoektRepoId: 61, zoektName }], { coldDir, hotDir })
  await started
  const purge = purgeZoektShardsOfRepository(
    { orgId, repoId },
    { coldDir, hotDir },
  )
  finishDownload()
  await Promise.all([pin, purge])

  expect((await readdir(coldDir)).filter((name) => name !== ".build")).toEqual([
    ".store",
  ])
  expect(await readdir(zoektStoreDirFromIndexDir(coldDir))).toEqual([])
  expect(await readdir(hotDir)).toEqual([])
  expect(isRepoPinned(61)).toBe(false)
})
