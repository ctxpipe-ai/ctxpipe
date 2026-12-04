import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { http, HttpResponse } from "msw"
import { setupServer } from "msw/node"
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest"

import { zoektStoreDirFromIndexDir } from "../../config/paths.js"
import {
  isRepoPinned,
  pinRepos,
  purgeZoektShardsOfRepository,
  resetPinManagerForTests,
} from "./pinManager.js"
import { zoektRepositoryName, zoektShardFilePrefix } from "./shardPrefix.js"

// A repository purge while the first S3 fetch of one of its checkouts runs:
// that checkout has no pin, cold shard or manifest copy yet.
const orgId = "org_purge"
const repoId = "repo_fetching"
const zoektName = zoektRepositoryName({
  orgId,
  repoId,
  checkoutKey: `rev:${"b".repeat(40)}`,
})
const shard = `${zoektShardFilePrefix(zoektName)}v16.00000.zoekt`
const body = Buffer.from("shard")
const manifest = {
  gen: "gen-1",
  files: [
    {
      name: shard,
      size: body.length,
      sha256: createHash("sha256").update(body).digest("hex"),
    },
  ],
}

let downloadStarted!: () => void
const started = new Promise<void>((resolve) => (downloadStarted = resolve))
let finishDownload!: () => void
const finished = new Promise<void>((resolve) => (finishDownload = resolve))

const s3 = setupServer(
  http.get("http://s3.test/bucket/*", async ({ request }) => {
    const key = decodeURIComponent(new URL(request.url).pathname)
    if (key.endsWith("/zoekt/manifest.json")) return HttpResponse.json(manifest)
    if (key.endsWith(`/zoekt/gen-1/${shard}`)) {
      downloadStarted()
      await finished
      return new HttpResponse(body)
    }
    return new HttpResponse(null, { status: 404 })
  }),
)

let root: string

beforeAll(async () => {
  vi.stubEnv("CODESEARCH_SHARD_STORE", "s3://bucket")
  vi.stubEnv("AWS_ENDPOINT_URL_S3", "http://s3.test")
  vi.stubEnv("AWS_REGION", "us-east-1")
  vi.stubEnv("AWS_ACCESS_KEY_ID", "test")
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "test")
  s3.listen({ onUnhandledFrame: "error" })
  resetPinManagerForTests()
  root = await mkdtemp(join(tmpdir(), "pin-purge-"))
})

afterEach(() => resetPinManagerForTests())

afterAll(async () => {
  s3.close()
  vi.unstubAllEnvs()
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
