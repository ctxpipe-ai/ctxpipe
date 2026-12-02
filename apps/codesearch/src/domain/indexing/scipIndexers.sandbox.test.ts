import { chmod, mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

import { afterAll, beforeAll, expect, it, vi } from "vitest"

import { removeJobTree } from "../../test/jobTrees.js"
import { processesOf } from "../../test/processes.js"
import { repoCheckoutPath } from "../repositories/paths.js"
import { JOB_UID_PARTS } from "../sandbox/jobUidPool.js"
import { runScipIndexer } from "./scipIndexers.js"

// The image lane runs test files in parallel, and the data volume lock lets
// one of them run jobs at a time: a test can wait for it.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

// config/paths.js reads REPO_CACHE_DIR when it loads: the scope folders of
// this test are in data folders in /data.
const { repoCache, indexerCache } = await vi.hoisted(async () => {
  const { testDataFolder } = await import("../../test/dataFolders.js")
  const repoCache = testDataFolder("repo-cache-setsid")
  const indexerCache = testDataFolder("indexer-cache-setsid")
  vi.stubEnv("REPO_CACHE_DIR", repoCache)
  vi.stubEnv("INDEXER_CACHE_DIR", indexerCache)
  return { repoCache, indexerCache }
})

beforeAll(() => {
  // The real checkout sandbox: the codesearch image, as root.
  if (process.getuid?.() !== 0)
    throw new Error("Run this test in the codesearch image, as root")
})
afterAll(async () => {
  await removeJobTree(repoCache)
  await removeJobTree(indexerCache)
})

// A job child that calls setsid leaves the process group of the job, so a
// signal to the group does not end it. The wrapper ends each process of the
// job uid before it returns, so the checkout lock and the job uid never go
// back with a live process of the job.
it("returns only after each process of the job uid has ended, also a setsid child that closed its pipes", async () => {
  const checkoutPath = repoCheckoutPath("org_setsid", "repo_setsid", "main")
  const bin = join(checkoutPath, ".bin")
  await mkdir(bin, { recursive: true })
  await writeFile(
    join(bin, "debian-lsp"),
    `#!/bin/sh
for output do :; done
setsid sh -c 'exec sleep 300' </dev/null >/dev/null 2>&1 &
printf index > "$output"
`,
  )
  await chmod(join(bin, "debian-lsp"), 0o755)

  await runScipIndexer({
    orgId: "org_setsid",
    repoId: "repo_setsid",
    indexerId: "debian",
    checkoutPath,
    shardPath: `${dirname(checkoutPath)}/main.debian.scip`,
    env: { PATH: `${bin}:/usr/local/bin:/usr/bin:/bin` },
  })

  expect(
    await readFile(`${dirname(checkoutPath)}/main.debian.scip`, "utf8"),
  ).toBe("index")
  const scipUid = JOB_UID_PARTS.scip.first
  expect(await processesOf(scipUid)).toEqual([])
})

// The job writes an output beside the checkout in its job folder, and the
// broker moves it back before the run returns. scip-ruby exits with 100 when
// it found errors in the code but wrote the full index: the moved index
// counts.
it("accepts exit 100 of scip-ruby when its index came back from the job folder", async () => {
  const checkoutPath = repoCheckoutPath("org_setsid", "repo_ruby", "main")
  const bin = join(checkoutPath, ".bin")
  await mkdir(bin, { recursive: true })
  await writeFile(
    join(bin, "scip-ruby"),
    `#!/bin/sh
for output do :; done
printf index > "$output"
exit 100
`,
  )
  await chmod(join(bin, "scip-ruby"), 0o755)
  const shardPath = `${dirname(checkoutPath)}/main.ruby.scip`

  await runScipIndexer({
    orgId: "org_setsid",
    repoId: "repo_ruby",
    indexerId: "ruby",
    checkoutPath,
    shardPath,
    env: { PATH: `${bin}:/usr/local/bin:/usr/bin:/bin` },
  })

  expect(await readFile(shardPath, "utf8")).toBe("index")
})
