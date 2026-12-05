import { access, chmod, mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base"
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node"
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest"

import {
  indexerScopeDir,
  repositoryIndexerCacheDir,
  repositoryJobsDir,
} from "../../config/paths.js"
import * as observability from "../../observability/logger.js"
import { processesOf } from "../../test/processes.js"
import { encodeScipIndex } from "../graph/scipProto.js"
import { repoCheckoutPath } from "../repositories/paths.js"
import {
  runInCheckoutSandbox,
  type SandboxJob,
  useSandboxRunner,
} from "../sandbox/checkoutSandbox.js"
import { JOB_UID_PARTS } from "../sandbox/jobUidPool.js"
import { removeJobTrees } from "../sandbox/ownership.js"
import { CODEBASE_DIDNT_FIT_AVAILABLE_MEMORY } from "./memoryFitError.js"
import { runScipIndexer, SCIP_JOB_TIMEOUT_MS } from "./scipIndexers.js"

// The image lane runs test files in parallel, and the data volume lock lets
// one of them run jobs at a time: a test can wait for it.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

// config/paths.js reads REPO_CACHE_DIR when it loads: the scope folders of
// this test are in a data folder in /data. The indexer caches are in the
// sibling `indexer-cache` of it, which the test files share.
const { repoCache } = await vi.hoisted(async () => {
  const { testDataFolder } = await import("../../test/dataFolders.js")
  const repoCache = testDataFolder("repo-cache-sandbox")
  vi.stubEnv("REPO_CACHE_DIR", repoCache)
  return { repoCache }
})

const exporter = new InMemorySpanExporter()
const provider = new NodeTracerProvider({
  spanProcessors: [new SimpleSpanProcessor(exporter)],
})

beforeAll(() => {
  // The real checkout sandbox: the codesearch image, as root.
  if (process.getuid?.() !== 0)
    throw new Error("Run this test in the codesearch image, as root")
  provider.register()
})
afterEach(() => exporter.reset())
afterAll(async () => {
  await provider.shutdown()
  await removeJobTrees([repoCache])
  // The indexer caches of these repositories, in the shared indexer cache.
  for (const repoId of [
    "repo_setsid",
    "repo_ruby",
    "repo_sandboxjob",
    "repo_sandboxgo",
    "repo_memory",
    "repo_overmemory",
    "repo_timeout",
    "repo_timeout_debian",
    "repo_timeout_ts",
  ])
    await removeJobTrees([indexerScopeDir("org_sandbox", repoId)])
})

/**
 * A checkout of `repoId` with the indexer script `name` in its `.bin`, and
 * the PATH for it.
 */
async function checkoutWith(repoId: string, name: string, script: string) {
  const checkoutPath = repoCheckoutPath("org_sandbox", repoId, "main")
  const bin = join(checkoutPath, ".bin")
  await mkdir(bin, { recursive: true })
  await writeFile(join(bin, name), `#!/bin/sh\n${script}`)
  await chmod(join(bin, name), 0o755)
  return {
    checkoutPath,
    env: { PATH: `${bin}:/usr/local/bin:/usr/bin:/bin` },
  }
}

// A job child that calls setsid leaves the process group of the job, so a
// signal to the group does not end it. The wrapper ends each process of the
// job uid before it returns, so the checkout lock and the job uid never go
// back with a live process of the job.
it("returns only after each process of the job uid has ended, also a setsid child that closed its pipes", async () => {
  const { checkoutPath, env } = await checkoutWith(
    "repo_setsid",
    "debian-lsp",
    `for output do :; done
setsid sh -c 'exec sleep 300' </dev/null >/dev/null 2>&1 &
printf index > "$output"
`,
  )

  await runScipIndexer({
    orgId: "org_sandbox",
    repoId: "repo_setsid",
    indexerId: "debian",
    checkoutPath,
    shardPath: `${dirname(checkoutPath)}/main.debian.scip`,
    env,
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
  const { checkoutPath, env } = await checkoutWith(
    "repo_ruby",
    "scip-ruby",
    `for output do :; done
printf index > "$output"
exit 100
`,
  )
  const shardPath = `${dirname(checkoutPath)}/main.ruby.scip`

  await runScipIndexer({
    orgId: "org_sandbox",
    repoId: "repo_ruby",
    indexerId: "ruby",
    checkoutPath,
    shardPath,
    env,
  })

  expect(await readFile(shardPath, "utf8")).toBe("index")
})

// What the job gets and sees. Its grants are exactly its checkout, its cache
// and its job folder to write, and nothing more to read. Its arguments hold
// no tenant id; the fake indexer is in the checkout, so its own path does.
// Its env turns off the network of the package managers. It writes its
// checkout, its cache and its job folder. It cannot write beside its
// checkout, where the shard goes.
it("runs each indexer as a job that writes only its checkout, its cache and its job folder", async () => {
  const { checkoutPath, env } = await checkoutWith(
    "repo_sandboxjob",
    "debian-lsp",
    `for output do :; done
{ echo "argv: $*"; env; } > "$output"
echo checkout > written
mkdir -p "$HOME" && echo cache > "$HOME/written" && echo "wrote cache" >> "$output"
echo job > "$(dirname "$output")/written" && echo "wrote job folder" >> "$output"
echo beside > ../beside 2>/dev/null && echo "wrote beside" >> "$output"
exit 0
`,
  )
  const shardPath = `${dirname(checkoutPath)}/main.debian.scip`
  const grants: Array<Pick<SandboxJob, "orgId" | "cwd" | "read" | "write">> = []
  useSandboxRunner((job) => {
    grants.push({
      orgId: job.orgId,
      cwd: job.cwd,
      read: job.read,
      write: job.write,
    })
    return runInCheckoutSandbox(job)
  })
  try {
    await runScipIndexer({
      orgId: "org_sandbox",
      repoId: "repo_sandboxjob",
      indexerId: "debian",
      checkoutPath,
      shardPath,
      env,
    })
  } finally {
    useSandboxRunner(runInCheckoutSandbox)
  }

  expect(grants).toEqual([
    {
      orgId: "org_sandbox",
      cwd: checkoutPath,
      read: [],
      write: [
        checkoutPath,
        repositoryIndexerCacheDir("org_sandbox", "repo_sandboxjob"),
        expect.stringMatching(
          new RegExp(
            `^${repositoryJobsDir("org_sandbox", "repo_sandboxjob")}/[0-9a-f-]+$`,
          ),
        ),
      ],
    },
  ])
  const seen = await readFile(shardPath, "utf8")
  const argv = seen.split("\n")[0] ?? ""
  expect({
    jobOutput: /\.\.\/\.\.\/jobs\/[^/]+\/0-main\.debian\.scip$/.test(argv),
    tenantIds: /org_sandbox|repo_sandboxjob/.test(argv),
    goproxy: seen.includes("GOPROXY=off"),
    cargo: seen.includes("CARGO_NET_OFFLINE=true"),
    cacheWritten: seen.includes("wrote cache"),
    jobFolderWritten: seen.includes("wrote job folder"),
    besideWritten: seen.includes("wrote beside"),
    checkoutWritten: await readFile(join(checkoutPath, "written"), "utf8"),
  }).toEqual({
    jobOutput: true,
    tenantIds: false,
    goproxy: true,
    cargo: true,
    cacheWritten: true,
    jobFolderWritten: true,
    besideWritten: false,
    checkoutWritten: "checkout\n",
  })
})

// A Go module runs from its folder, and its job can write the whole checkout.
it("runs a Go module from its folder with the whole checkout to write", async () => {
  const { checkoutPath, env } = await checkoutWith(
    "repo_sandboxgo",
    "scip-go",
    `while [ "$#" -gt 0 ]; do [ "$1" = --output ] && output=$2; shift; done
pwd > ../cwd
cp ../.index "$output"
`,
  )
  await mkdir(join(checkoutPath, "svc"))
  await writeFile(
    join(checkoutPath, "svc", "go.mod"),
    "module example.com/svc\n\ngo 1.22\n",
  )
  await writeFile(join(checkoutPath, "svc", "main.go"), "package main\n")
  await writeFile(
    join(checkoutPath, ".index"),
    encodeScipIndex({ documents: [{ relativePath: "main.go" }] }),
  )

  await runScipIndexer({
    orgId: "org_sandbox",
    repoId: "repo_sandboxgo",
    indexerId: "go",
    checkoutPath,
    shardPath: `${dirname(checkoutPath)}/main.go.scip`,
    env,
  })

  expect(await readFile(join(checkoutPath, "cwd"), "utf8")).toBe(
    `${join(checkoutPath, "svc")}\n`,
  )
})

// The sandbox samples the memory of the job uid; the span records the peak.
it("records the peak memory of each indexer job on a span", async () => {
  const { checkoutPath, env } = await checkoutWith(
    "repo_memory",
    "debian-lsp",
    `for output do :; done
python3 -c 'import time; b = bytearray(96 * 1024 * 1024); time.sleep(1)'
printf index > "$output"
`,
  )

  await runScipIndexer({
    orgId: "org_sandbox",
    repoId: "repo_memory",
    indexerId: "debian",
    checkoutPath,
    shardPath: `${dirname(checkoutPath)}/main.debian.scip`,
    env,
  })

  const span = exporter
    .getFinishedSpans()
    .find((s) => s.name === "scip.indexer.process")
  expect(span?.attributes["process.exit.code"]).toBe(0)
  expect(Number(span?.attributes["scip.process.max_rss_mb"])).toBeGreaterThan(
    80,
  )
})

// The sandbox stops a job above its memory limit. In production the limit is
// a share of the memory of the container, and this container has no limit:
// the test sets the limit of the job on the real sandbox.
it("fails with the memory-fit error when the sandbox stops the job above its memory limit", async () => {
  const { checkoutPath, env } = await checkoutWith(
    "repo_overmemory",
    "debian-lsp",
    `python3 -c 'import time; b = bytearray(256 * 1024 * 1024); time.sleep(30)'
`,
  )
  const shardPath = `${dirname(checkoutPath)}/main.debian.scip`
  useSandboxRunner((job) => runInCheckoutSandbox({ ...job, rssLimitMb: 64 }))

  try {
    await expect(
      runScipIndexer({
        orgId: "org_sandbox",
        repoId: "repo_overmemory",
        indexerId: "debian",
        checkoutPath,
        shardPath,
        env,
      }),
    ).rejects.toThrow(CODEBASE_DIDNT_FIT_AVAILABLE_MEMORY)
  } finally {
    useSandboxRunner(runInCheckoutSandbox)
  }
  expect(
    await access(shardPath).then(
      () => true,
      () => false,
    ),
  ).toBe(false)
})

// A job past its wall-clock limit ends through the wrapper, and the run goes
// on. In production the limit of Go is 2 minutes; the test sets a short
// limit on the real sandbox.
it("ends a Go job past its limit as a timeout skip, and keeps the Go build cache that the job wrote", async () => {
  const { checkoutPath, env } = await checkoutWith(
    "repo_timeout",
    "scip-go",
    `for output do :; done
if [ -e "$GOCACHE/warm" ]; then printf index > "$output"; exit 0; fi
mkdir -p "$GOCACHE" && printf built > "$GOCACHE/warm"
sleep 60
`,
  )
  await writeFile(join(checkoutPath, "go.mod"), "module example.com/slow\n")
  const shardPath = `${dirname(checkoutPath)}/main.go.scip`
  const limits: Array<number | undefined> = []
  useSandboxRunner((job) => {
    limits.push(job.timeoutMs)
    return runInCheckoutSandbox({ ...job, timeoutMs: 1000 })
  })
  const info = vi.spyOn(observability.log, "info")
  try {
    const started = Date.now()
    // The root has no index: the phase gives an issue (SKIP_GAPS).
    await expect(
      runScipIndexer({
        orgId: "org_sandbox",
        repoId: "repo_timeout",
        indexerId: "go",
        checkoutPath,
        shardPath,
        env,
      }),
    ).resolves.toEqual({
      issue: expect.stringContaining(
        "The indexer did not end in its time limit",
      ),
    })
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({
        step: "codesearch.index.scip.skipped",
        indexerId: "go",
        reason: "timeout",
      }),
    )
    expect(Date.now() - started).toBeLessThan(30_000)
    expect(limits).toEqual([SCIP_JOB_TIMEOUT_MS.go])
    const span = exporter
      .getFinishedSpans()
      .find((s) => s.name === "scip.indexer.process")
    expect(span?.attributes["scip.process.outcome"]).toBe("timeout")
    expect(
      exporter.getFinishedSpans().find((s) => s.name === "scip.go.root")
        ?.attributes["scip.outcome"],
    ).toBe("skipped")
    // The cache of the repository keeps what the ended job built: the next
    // run starts from it.
    expect(
      await readFile(
        join(
          repositoryIndexerCacheDir("org_sandbox", "repo_timeout"),
          "go-build",
          "warm",
        ),
        "utf8",
      ),
    ).toBe("built")
    exporter.reset()
    await runScipIndexer({
      orgId: "org_sandbox",
      repoId: "repo_timeout",
      indexerId: "go",
      checkoutPath,
      shardPath,
      env,
    })
    expect(
      exporter.getFinishedSpans().find((s) => s.name === "scip.indexer.process")
        ?.attributes["scip.process.outcome"],
    ).toBe("ok")
  } finally {
    info.mockRestore()
    useSandboxRunner(runInCheckoutSandbox)
  }
})

// A job that runs once for the checkout (debian, python, ruby, php), and a
// TypeScript project, past the limit: a timeout skip with an empty shard and
// an issue, not a failed phase.
it.each([
  {
    repoId: "repo_timeout_debian",
    indexerId: "debian" as const,
    tool: "debian-lsp",
    files: {},
    issue:
      "Code intelligence (debian) is missing. The indexer did not end in its time limit.",
  },
  {
    repoId: "repo_timeout_ts",
    indexerId: "typescript" as const,
    tool: "scip-tsrs",
    files: { "tsconfig.json": "{}", "a.ts": "export const a = 1\n" },
    issue:
      "TypeScript code intelligence is incomplete: 1 of 1 projects could not be indexed (.). The indexer did not end in its time limit for 1 of them",
  },
])(
  "ends a $indexerId job past its limit as a timeout skip with an issue",
  async ({ repoId, indexerId, tool, files, issue }) => {
    const { checkoutPath, env } = await checkoutWith(repoId, tool, "sleep 60\n")
    for (const [name, text] of Object.entries(files))
      await writeFile(join(checkoutPath, name), text)
    const shardPath = `${dirname(checkoutPath)}/main.${indexerId}.scip`
    useSandboxRunner((job) => runInCheckoutSandbox({ ...job, timeoutMs: 1000 }))
    const info = vi.spyOn(observability.log, "info")
    try {
      const started = Date.now()
      await expect(
        runScipIndexer({
          orgId: "org_sandbox",
          repoId,
          indexerId,
          checkoutPath,
          shardPath,
          env,
        }),
      ).resolves.toEqual({ issue })
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({
          step: "codesearch.index.scip.skipped",
          indexerId,
          reason: "timeout",
        }),
      )
      expect(Date.now() - started).toBeLessThan(30_000)
      expect([...(await readFile(shardPath))]).toEqual([0x0a, 0x00])
      expect(
        exporter
          .getFinishedSpans()
          .find((s) => s.name === "scip.indexer.process")?.attributes[
          "scip.process.outcome"
        ],
      ).toBe("timeout")
    } finally {
      info.mockRestore()
      useSandboxRunner(runInCheckoutSandbox)
    }
  },
)
