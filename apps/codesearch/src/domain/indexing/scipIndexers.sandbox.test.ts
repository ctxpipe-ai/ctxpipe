import {
  chmod,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises"
import { dirname, join } from "node:path"

import { afterAll, beforeAll, expect, it, vi } from "vitest"

import { processesOf } from "../../test/processes.js"
import { repoCheckoutPath } from "../repositories/paths.js"
import { JOB_UID_PARTS } from "../sandbox/jobUidPool.js"
import { runScipIndexer } from "./scipIndexers.js"

// config/paths.js reads REPO_CACHE_DIR when it loads: the scope folders and
// the volume lock of this test are in a temp root.
const { cacheRoot } = await vi.hoisted(async () => {
  const { chmodSync, mkdtempSync } = await import("node:fs")
  const { join } = await import("node:path")
  const root = mkdtempSync("/tmp/scip-sandbox-")
  // A job uid passes through the root to its checkout, as through /data.
  chmodSync(root, 0o711)
  vi.stubEnv("REPO_CACHE_DIR", join(root, "repo-cache"))
  vi.stubEnv("INDEXER_CACHE_DIR", join(root, "indexer-cache"))
  return { cacheRoot: root }
})

beforeAll(() => {
  // The real checkout sandbox: the codesearch image, as root.
  if (process.getuid?.() !== 0)
    throw new Error("Run this test in the codesearch image, as root")
})
afterAll(() => rm(cacheRoot, { recursive: true, force: true }))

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
