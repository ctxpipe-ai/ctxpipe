import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, relative, resolve } from "node:path"

import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base"
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node"
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import * as observability from "../../observability/logger.js"
import { runDirect } from "../../test/directSandbox.js"
import { decodeScipIndex, encodeScipIndex } from "../graph/scipProto.js"
import { repoCheckoutPath } from "../repositories/paths.js"
import { useSandboxRunner } from "../sandbox/checkoutSandbox.js"
import type { ScipIndexerId } from "./detectLanguages.js"
import {
  runScipIndexer,
  SCIP_INDEXER_ARGV,
  SCIP_INDEXER_OUTPUT_FLAG,
  type ScipFailure,
  scipFailureOf,
  scipFailureText,
  type ScipRunRecord,
  scipIssueText,
  slotCpuShare,
  withScipRunRecord,
} from "./scipIndexers.js"

// The indexers of these tests run directly, not in the checkout sandbox:
// the sandbox needs root in the codesearch image (scipIndexers.sandbox.test.ts).
useSandboxRunner(runDirect)

// config/paths.js reads REPO_CACHE_DIR when it loads: the checkouts, job
// folders and caches of these tests are in a temp root.
const { cacheRoot } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const root = mkdtempSync(join(tmpdir(), "scip-indexers-cache-"))
  vi.stubEnv("REPO_CACHE_DIR", join(root, "repo-cache"))
  return { cacheRoot: root }
})
afterAll(async () => {
  await rm(cacheRoot, { recursive: true, force: true })
})

function fakeSubprocess(
  exited: Promise<number>,
  stdout?: string,
): ReturnType<typeof Bun.spawn> {
  return {
    exited,
    stdout: stdout === undefined ? null : new Response(stdout).body,
    stderr: null,
  } as unknown as ReturnType<typeof Bun.spawn>
}

/**
 * Shard path an indexer writes: after `--output` or `--report-scip`, else the
 * last argument.
 */
function outputOf(argv: string[]): string {
  const flag = argv.findIndex((arg) => /^--(output|report-scip)$/.test(arg))
  return (flag >= 0 ? argv[flag + 1] : argv.at(-1)) as string
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
}

// The issue of a C or C++ checkout with no compilation database.
const CLANG_GAP =
  "C and C++ code intelligence is missing. The repository has no compile_commands.json file at its root, which scip-clang needs."

// The process spans record the Node heap and the RSS limit of each indexer.
const exporter = new InMemorySpanExporter()
const provider = new NodeTracerProvider({
  spanProcessors: [new SimpleSpanProcessor(exporter)],
})
beforeAll(() => provider.register())
afterAll(() => provider.shutdown())

afterEach(() => {
  vi.unstubAllGlobals()
  exporter.reset()
})

describe("SCIP_INDEXER_ARGV", () => {
  it.each<[Exclude<ScipIndexerId, "python" | "dotnet">, readonly string[]]>([
    ["go", ["scip-go", "index"]],
    ["typescript", ["scip-tsrs", "index"]],
    ["java", ["scip-java", "index"]],
    ["rust", ["rust-analyzer", "scip"]],
    ["clang", ["scip-clang", "--compdb-path=compile_commands.json"]],
    ["ruby", ["scip-ruby", "--no-config", "."]],
    ["dart", ["scip_dart"]],
    ["php", ["scip-php"]],
    ["debian", ["debian-lsp", "scip", "--offline", "."]],
  ])("maps %s to its official CLI", (indexerId, expectedArgv) => {
    expect(SCIP_INDEXER_ARGV[indexerId]).toEqual(expectedArgv)
  })

  it("contains every detected indexer family except Python, and C#, which skips in the sandbox", () => {
    expect(Object.keys(SCIP_INDEXER_ARGV)).toEqual([
      "go",
      "typescript",
      "java",
      "rust",
      "clang",
      "ruby",
      "dart",
      "php",
      "debian",
    ])
  })

  it("uses each indexer's supported direct-output flag", () => {
    expect(SCIP_INDEXER_OUTPUT_FLAG).toEqual({
      go: "--output",
      typescript: "--output",
      java: "--output",
      rust: "--output",
      clang: "--index-output-path",
      ruby: "--index-file",
      dart: "--output",
      php: null,
      debian: "-o",
    })
  })
})

describe("slotCpuShare", () => {
  it.each([
    // A container that sees the 32 CPUs of its host, with a limit of 2.
    { cpuMax: "200000 100000", cpus: 32, slots: 2, threads: 1 },
    { cpuMax: "400000 100000", cpus: 32, slots: 2, threads: 2 },
    // No limit, or no cgroup v2 file: the CPUs that the process sees.
    { cpuMax: "max 100000", cpus: 8, slots: 2, threads: 4 },
    { cpuMax: undefined, cpus: 2, slots: 2, threads: 1 },
    // A limit above the CPUs, and a share below one CPU.
    { cpuMax: "1600000 100000", cpus: 4, slots: 1, threads: 4 },
    { cpuMax: "50000 100000", cpus: 4, slots: 2, threads: 1 },
  ])(
    "gives $threads threads for cpu.max $cpuMax, $cpus CPUs and $slots slots",
    ({ cpuMax, cpus, slots, threads }) => {
      expect(slotCpuShare({ cpuMax, cpus, slots })).toBe(threads)
    },
  )
})

describe("runScipIndexer", () => {
  it("writes each direct-output run to its own shard", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    const debianShard = join(directory, "shards", "debian.scip")
    const typescriptShard = join(directory, "shards", "typescript.scip")
    await mkdir(checkoutPath)
    writeFileSync(join(checkoutPath, "tsconfig.json"), "{}")

    const spawn = vi.fn((argv: string[]) => {
      writeFileSync(outputOf(argv), `index-${spawn.mock.calls.length - 1}`)
      return fakeSubprocess(Promise.resolve(0))
    })
    vi.stubGlobal("Bun", { spawn })

    try {
      await Promise.all([
        runScipIndexer({
          orgId: "org_test",
          repoId: "repo_test",
          indexerId: "debian",
          checkoutPath,
          shardPath: debianShard,
        }),
        runScipIndexer({
          orgId: "org_test",
          repoId: "repo_test",
          indexerId: "typescript",
          checkoutPath,
          shardPath: typescriptShard,
        }),
      ])

      expect(spawn.mock.calls[0]?.[0]).toEqual([
        "debian-lsp",
        "scip",
        "--offline",
        ".",
        "-o",
        resolve(debianShard),
      ])
      expect(spawn.mock.calls[1]?.[0]).toEqual([
        "scip-tsrs",
        "index",
        "--output",
        expect.stringMatching(/\.typescript\.scip\..+\.tmp$/),
        join(checkoutPath, "tsconfig.json"),
      ])
      expect(existsSync(join(checkoutPath, "index.scip"))).toBe(false)
      expect(readFileSync(debianShard, "utf8")).toBe("index-0")
      expect(readFileSync(typescriptShard, "utf8")).toBe("index-1")
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it.each([
    // [container GiB, process slots, heap MB, RSS limit MB]: the memory of
    // one SCIP indexer is 80% of the container, less the service (1024) and
    // one zoekt-index (640) in each other slot. The heap is that memory less
    // the indexer outside its heap (256), from 512 MB to 8192 MB.
    [4, 1, 1996, 2252],
    [6, 2, 2995, 3251],
    [8, 2, 4633, 4889],
    [8, 4, 3353, 3609],
    [12, 2, 7910, 8166],
    [32, 2, 8192, 24550],
    [2, 1, 512, 614],
  ])(
    "gives a %s GiB container with %s slots: Node heap %s MB, scip-tsrs RSS limit %s MB",
    async (containerGiB, slots, heapMb, rssLimitMb) => {
      const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
      const checkoutPath = join(directory, "checkout")
      const svelteCheckoutPath = join(directory, "svelte-checkout")
      writeFiles(checkoutPath, { "tsconfig.json": "{}" })
      writeFiles(svelteCheckoutPath, {
        "tsconfig.json": "{}",
        "src/App.svelte": "<h1>Hi</h1>",
      })
      vi.stubEnv("CODESEARCH_INDEXER_CONCURRENCY", String(slots))
      vi.spyOn(process, "constrainedMemory").mockReturnValue(
        containerGiB * 1024 ** 3,
      )
      const spawn = vi.fn((argv: string[], _options?: object) => {
        writeFileSync(outputOf(argv), "index")
        return fakeSubprocess(Promise.resolve(0))
      })
      vi.stubGlobal("Bun", { spawn })

      try {
        for (const [indexerId, path] of [
          ["typescript", checkoutPath],
          ["typescript", svelteCheckoutPath],
        ] as const) {
          await runScipIndexer({
            orgId: "org_test",
            repoId: "repo_test",
            indexerId,
            checkoutPath: path,
            shardPath: join(directory, "shards", `${indexerId}.scip`),
          })
        }
        expect(
          spawn.mock.calls.map(([argv, options]) => [
            argv[0],
            (options as { env: Record<string, string> }).env.NODE_OPTIONS,
          ]),
        ).toEqual([
          ["scip-tsrs", undefined],
          ["scip-typescript", `--max-old-space-size=${heapMb}`],
        ])
        // scip-tsrs has no heap flag, so it gets the RSS limit.
        expect(
          exporter
            .getFinishedSpans()
            .filter((span) => span.name === "scip.indexer.process")
            .map((span) => [
              span.attributes["scip.process.heap_mb"],
              span.attributes["scip.process.rss_limit_mb"],
            ]),
        ).toEqual([
          [undefined, rssLimitMb],
          [heapMb, undefined],
        ])
      } finally {
        vi.restoreAllMocks()
        vi.unstubAllEnvs()
        await rm(directory, { recursive: true, force: true })
      }
    },
  )

  it("runs scip-typescript only for the projects that have .svelte files", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    const shardPath = join(directory, "shards", "typescript.scip")
    writeFiles(checkoutPath, {
      "pnpm-workspace.yaml": "packages: ['packages/*']",
      "tsconfig.json": "{}",
      "packages/api/tsconfig.json": "{}",
      "packages/api/src/server.ts": "export const port = 1",
      "packages/web/tsconfig.json": "{}",
      "packages/web/src/routes/Page.svelte": "<h1>Hi</h1>",
      // A Svelte file below node_modules is not a file of the project.
      "packages/api/node_modules/ui/Button.svelte": "<button />",
    })
    const spawn = vi.fn((argv: string[], _options?: object) => {
      writeFileSync(
        outputOf(argv),
        encodeScipIndex({
          documents: [
            { relativePath: relative(checkoutPath, argv.at(-1) as string) },
          ],
        }),
      )
      return fakeSubprocess(Promise.resolve(0))
    })
    vi.stubGlobal("Bun", { spawn })

    try {
      await expect(
        runScipIndexer({
          orgId: "org_test",
          repoId: "repo_test",
          indexerId: "typescript",
          checkoutPath,
          shardPath,
        }),
      ).resolves.toEqual({})
      // The root project runs scip-tsrs: its only Svelte file is in the
      // nested project packages/web.
      expect(
        spawn.mock.calls.map(([argv]) => [
          argv[0],
          relative(checkoutPath, argv.at(-1) as string),
        ]),
      ).toEqual([
        ["scip-tsrs", "packages/api/tsconfig.json"],
        ["scip-typescript", "packages/web/tsconfig.json"],
        ["scip-tsrs", "tsconfig.ctxpipe-scip.json"],
      ])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("runs pyrefly with the run config of codesearch, one thread per slot and no Node heap", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    // As in production, the checkout and the job folder are in the folder of
    // the repository, so the argv gives the config relative to the checkout.
    const checkoutPath = repoCheckoutPath(
      "org_test",
      "repo_test",
      // A key has no `-` (checkoutFolderName).
      basename(directory).replaceAll("-", "_"),
    )
    const shardPath = join(directory, "shards", "python.scip")
    await mkdir(checkoutPath, { recursive: true })
    vi.stubEnv("CODESEARCH_INDEXER_CONCURRENCY", "2")
    vi.spyOn(process, "constrainedMemory").mockReturnValue(6 * 1024 ** 3)
    // The run config is in the temp directory of the run, which is removed
    // when the run ends, so the fake reads it while it runs.
    let config = ""
    const spawn = vi.fn((argv: string[], options: { cwd: string }) => {
      config = readFileSync(
        resolve(options.cwd, argv[argv.indexOf("--config") + 1] as string),
        "utf8",
      )
      writeFileSync(outputOf(argv), "index")
      return fakeSubprocess(Promise.resolve(0))
    })
    vi.stubGlobal("Bun", { spawn })

    try {
      await runScipIndexer({
        orgId: "org_test",
        repoId: "repo_test",
        indexerId: "python",
        checkoutPath,
        shardPath,
      })
      const [argv, options] = spawn.mock.calls[0] as [
        string[],
        { cwd: string; env: Record<string, string> },
      ]
      expect(argv).toEqual([
        "pyrefly",
        "check",
        "--config",
        expect.stringMatching(/^\.\.\/\.\.\/jobs\/[^/]+\/tmp\/pyrefly\.toml$/),
        "--report-scip",
        resolve(shardPath),
        "--skip-interpreter-query",
        "--python-version",
        "3.11",
        "--threads",
        expect.stringMatching(/^[1-9]\d*$/),
        "--output-format",
        "omit-errors",
        "--progress-bar",
        "no",
      ])
      expect(options.cwd).toBe(checkoutPath)
      expect(options.env.NODE_OPTIONS).toBeUndefined()
      const real = realpathSync(checkoutPath)
      expect(config).toBe(
        [
          `project-includes = ["${real}"]`,
          `project-excludes = ["${real}/**/node_modules","${real}/**/__pycache__","${real}/**/venv/**","${real}/**/.[!/.]*"]`,
          "disable-project-excludes-heuristics = true",
          `search-path = ["${real}"]`,
          "site-package-path = []",
          "disable-search-path-heuristics = true",
          'preset = "off"',
          "",
        ].join("\n"),
      )
      expect(readFileSync(shardPath, "utf8")).toBe("index")
    } finally {
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
      await rm(checkoutPath, { recursive: true, force: true })
      await rm(directory, { recursive: true, force: true })
    }
  })

  // pyrefly follows a symlink of the repository (ADR-078, decision 3). A
  // file link and a folder link that leave the checkout (here into the
  // checkout of another scope) make the Python run skip cleanly: no indexer
  // starts, and the shard is empty. A link inside the checkout is fine. The
  // other indexers run in the checkout sandbox (ADR-079): they still start.
  it.each(["python", "debian"] as ScipIndexerId[])(
    "skips only the Python run when a symlink leaves the checkout: %s",
    async (indexerId) => {
      const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
      const checkoutPath = join(directory, "org_a", "checkout")
      const shardPath = join(directory, "shards", `${indexerId}.scip`)
      writeFiles(directory, {
        "org_b/checkout/secret.py": "SECRET = 1\n",
        "org_b/checkout/lib/util.py": "x = 1\n",
        "org_a/checkout/app/main.py": "x = 1\n",
        "org_a/checkout/compile_commands.json": "[]",
        // The shard of an earlier run.
        [`shards/${indexerId}.scip`]: "stale",
      })
      symlinkSync(
        join(directory, "org_b/checkout/secret.py"),
        join(checkoutPath, "app/link.py"),
      )
      symlinkSync(
        join(directory, "org_b/checkout/lib"),
        join(checkoutPath, "app/lib"),
      )
      symlinkSync("../main.py", join(checkoutPath, "app/inside.py"))
      const info = vi
        .spyOn(observability.log, "info")
        .mockImplementation(() => undefined)
      const spawn = vi.fn((argv: string[]) => {
        writeFileSync(outputOf(argv), "index")
        return fakeSubprocess(Promise.resolve(0))
      })
      vi.stubGlobal("Bun", { spawn })

      try {
        await expect(
          runScipIndexer({
            orgId: "org_test",
            repoId: "repo_test",
            indexerId,
            checkoutPath,
            shardPath,
          }),
        ).resolves.toEqual(
          indexerId === "python" ? { skipped: "symlink_outside_checkout" } : {},
        )
        if (indexerId !== "python") {
          expect(spawn).toHaveBeenCalledTimes(1)
          return
        }
        expect(spawn).not.toHaveBeenCalled()
        expect(decodeScipIndex(readFileSync(shardPath))).toEqual({
          documents: [],
          externalSymbols: [],
        })
        expect(info).toHaveBeenCalledWith(
          expect.objectContaining({
            step: "codesearch.index.scip.skipped",
            indexerId,
            reason: "symlink_outside_checkout",
            error: expect.stringContaining("app/lib, app/link.py"),
          }),
        )
      } finally {
        vi.restoreAllMocks()
        await rm(directory, { recursive: true, force: true })
      }
    },
  )

  // The scan and the run of an indexer hold the checkout lock together: a
  // job of an earlier run on the checkout that adds a link that leaves it
  // ends before the next scan, so the next Python run sees the link and
  // skips.
  it("skips the next Python run on a checkout when the job of an earlier run added a symlink that leaves it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "org_a", "checkout")
    const firstShard = join(directory, "shards", "first.scip")
    const nextShard = join(directory, "shards", "next.scip")
    writeFiles(directory, {
      "org_b/checkout/secret.py": "SECRET = 1\n",
      "org_a/checkout/app/main.py": "x = 1\n",
    })
    const spawn = vi.fn((argv: string[]) =>
      fakeSubprocess(
        new Promise<number>((done) => {
          setTimeout(() => {
            symlinkSync(
              join(directory, "org_b/checkout/secret.py"),
              join(checkoutPath, "app/link.py"),
            )
            writeFileSync(outputOf(argv), "index")
            done(0)
          }, 50)
        }),
      ),
    )
    vi.stubGlobal("Bun", { spawn })

    try {
      await Promise.all([
        runScipIndexer({
          orgId: "org_test",
          repoId: "repo_test",
          indexerId: "debian",
          checkoutPath,
          shardPath: firstShard,
        }),
        runScipIndexer({
          orgId: "org_test",
          repoId: "repo_test",
          indexerId: "python",
          checkoutPath,
          shardPath: nextShard,
        }),
      ])

      expect(spawn).toHaveBeenCalledTimes(1)
      expect(decodeScipIndex(readFileSync(nextShard))).toEqual({
        documents: [],
        externalSymbols: [],
      })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("runs Python after the TypeScript run of the same checkout, not between its projects", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = repoCheckoutPath(
      "org_test",
      "repo_test",
      // A key has no `-` (checkoutFolderName).
      basename(directory).replaceAll("-", "_"),
    )
    // Two TypeScript projects: their workspace links stay between the runs.
    writeFiles(checkoutPath, {
      "tsconfig.json": "{}",
      "src/a.ts": "",
      "pkg/tsconfig.json": "{}",
      "pkg/b.ts": "",
    })
    let releaseFirst: () => void = () => undefined
    const firstExited = new Promise<number>((resolve) => {
      releaseFirst = () => resolve(0)
    })
    const spawn = vi.fn((argv: string[]) => {
      writeFileSync(
        outputOf(argv),
        encodeScipIndex({ documents: [{ relativePath: argv[0] as string }] }),
      )
      return fakeSubprocess(
        spawn.mock.calls.length === 1 ? firstExited : Promise.resolve(0),
      )
    })
    vi.stubGlobal("Bun", { spawn })

    try {
      const typescript = runScipIndexer({
        orgId: "org_test",
        repoId: "repo_test",
        indexerId: "typescript",
        checkoutPath,
        shardPath: join(directory, "shards", "typescript.scip"),
      })
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1))
      const python = runScipIndexer({
        orgId: "org_test",
        repoId: "repo_test",
        indexerId: "python",
        checkoutPath,
        shardPath: join(directory, "shards", "python.scip"),
      })
      // The Python run waits for the checkout, not only for the SCIP slot.
      await new Promise((resolve) => setTimeout(resolve, 50))
      releaseFirst()
      await Promise.all([typescript, python])
      expect(spawn.mock.calls.map(([argv]) => argv[0])).toEqual([
        "scip-tsrs",
        "scip-tsrs",
        "pyrefly",
      ])
    } finally {
      await rm(checkoutPath, { recursive: true, force: true })
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("serializes default-output indexers per checkout and publishes after exit", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    const generatedPath = join(checkoutPath, "index.scip")
    const firstShard = join(directory, "shards", "php-1.scip")
    const secondShard = join(directory, "shards", "php-2.scip")
    // scip-php runs only with the vendor folder of the checkout.
    writeFiles(checkoutPath, {
      "vendor/autoload.php": "<?php\n",
      "vendor/composer/installed.php":
        "<?php return array('root' => array('reference' => 'abc'));\n",
    })
    writeFileSync(generatedPath, "stale")

    const exits: Array<() => void> = []
    const spawn = vi.fn((argv: string[]) => {
      expect(argv).toEqual(["scip-php"])
      expect(existsSync(generatedPath)).toBe(false)
      writeFileSync(generatedPath, `index-${exits.length}`)
      let resolveExit: () => void = () => undefined
      const exited = new Promise<number>((resolve) => {
        resolveExit = () => resolve(0)
      })
      exits.push(resolveExit)
      return fakeSubprocess(exited)
    })
    vi.stubGlobal("Bun", { spawn })

    try {
      const first = runScipIndexer({
        orgId: "org_test",
        repoId: "repo_test",
        indexerId: "php",
        checkoutPath,
        shardPath: firstShard,
      })
      const second = runScipIndexer({
        orgId: "org_test",
        repoId: "repo_test",
        indexerId: "php",
        checkoutPath,
        shardPath: secondShard,
      })

      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1))
      expect(existsSync(firstShard)).toBe(false)
      exits[0]?.()
      await first

      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2))
      expect(existsSync(secondShard)).toBe(false)
      exits[1]?.()
      await second

      expect(readFileSync(firstShard, "utf8")).toBe("index-0")
      expect(readFileSync(secondShard, "utf8")).toBe("index-1")
      expect(existsSync(generatedPath)).toBe(false)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("maps SIGKILL exit 137 to the memory-fit error", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    const shardPath = join(directory, "shards", "debian.scip")
    await mkdir(checkoutPath)

    vi.stubGlobal("Bun", {
      spawn: vi.fn(() => fakeSubprocess(Promise.resolve(137))),
    })

    try {
      await expect(
        runScipIndexer({
          orgId: "org_test",
          repoId: "repo_test",
          indexerId: "debian",
          checkoutPath,
          shardPath,
        }),
      ).rejects.toThrow("Codebase didn't fit available memory")
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  // scip-ruby 0.4.7 crashes on some valid Ruby code (a bad_alloc while it
  // formats a type error, or a segmentation fault): the gap is visible, and
  // the SCIP alert does not count it as a failure.
  it.each([
    ["SIGSEGV", 139],
    ["SIGABRT", 134],
  ])(
    "skips scip-ruby that ends on %s with an empty shard and a gap",
    async (_, exitCode) => {
      const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
      const checkoutPath = join(directory, "checkout")
      const shardPath = join(directory, "shards", "ruby.scip")
      writeFiles(checkoutPath, { "app.rb": "class App\nend\n" })
      vi.stubGlobal("Bun", {
        spawn: vi.fn(() => fakeSubprocess(Promise.resolve(exitCode))),
      })
      const record: ScipRunRecord = {}

      try {
        const result = await withScipRunRecord(record, () =>
          runScipIndexer({
            orgId: "org_test",
            repoId: "repo_test",
            indexerId: "ruby",
            checkoutPath,
            shardPath,
          }),
        )

        const text =
          "Ruby code intelligence is missing. scip-ruby stopped with a crash on the code of the repository."
        expect(result).toEqual({ issue: text, skipped: "indexer_crashed" })
        expect(record).toEqual({
          issue: { kind: "missing", gap: "indexer_crashed" },
          skips: { indexer_crashed: 1 },
        })
        expect(
          scipIssueText("ruby", { kind: "missing", gap: "indexer_crashed" }),
        ).toBe(text)
        expect(readFileSync(shardPath).length).toBeGreaterThan(0)
        expect(decodeScipIndex(readFileSync(shardPath)).documents).toEqual([])
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    },
  )

  it.each([
    ["a crash of another indexer", "debian", 139, "failed with exit code 139"],
    [
      "a SIGKILL of scip-ruby",
      "ruby",
      137,
      "Codebase didn't fit available memory",
    ],
  ] as const)("keeps %s a failure", async (_, indexerId, exitCode, message) => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    writeFiles(checkoutPath, { "app.rb": "class App\nend\n" })
    vi.stubGlobal("Bun", {
      spawn: vi.fn(() => fakeSubprocess(Promise.resolve(exitCode))),
    })

    try {
      await expect(
        runScipIndexer({
          orgId: "org_test",
          repoId: "repo_test",
          indexerId,
          checkoutPath,
          shardPath: join(directory, "shards", `${indexerId}.scip`),
        }),
      ).rejects.toThrow(message)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it.each([
    ["ruby with no shard", "ruby", false],
    ["another indexer", "debian", true],
  ] as const)(
    "rejects exit code 100 from %s",
    async (_, indexerId, writesShard) => {
      const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
      const checkoutPath = join(directory, "checkout")
      const shardPath = join(directory, "shards", `${indexerId}.scip`)
      await mkdir(checkoutPath)

      vi.stubGlobal("Bun", {
        spawn: vi.fn((argv: string[]) => {
          if (writesShard) writeFileSync(argv.at(-1) as string, "index")
          return fakeSubprocess(Promise.resolve(100))
        }),
      })

      try {
        await expect(
          runScipIndexer({
            orgId: "org_test",
            repoId: "repo_test",
            indexerId,
            checkoutPath,
            shardPath,
          }),
        ).rejects.toThrow("failed with exit code 100")
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    },
  )

  it("rejects and removes an empty final shard", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    const shardPath = join(directory, "shards", "debian.scip")
    await mkdir(checkoutPath)

    vi.stubGlobal("Bun", {
      spawn: vi.fn((argv: string[]) => {
        writeFileSync(argv.at(-1) as string, "")
        return fakeSubprocess(Promise.resolve(0))
      }),
    })

    try {
      await expect(
        runScipIndexer({
          orgId: "org_test",
          repoId: "repo_test",
          indexerId: "debian",
          checkoutPath,
          shardPath,
        }),
      ).rejects.toThrow("produced an empty shard")
      expect(existsSync(shardPath)).toBe(false)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("rejects a final shard that is not a regular file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    const shardPath = join(directory, "shards", "debian.scip")
    await mkdir(checkoutPath)

    vi.stubGlobal("Bun", {
      spawn: vi.fn((argv: string[]) => {
        mkdirSync(argv.at(-1) as string)
        return fakeSubprocess(Promise.resolve(0))
      }),
    })

    try {
      await expect(
        runScipIndexer({
          orgId: "org_test",
          repoId: "repo_test",
          indexerId: "debian",
          checkoutPath,
          shardPath,
        }),
      ).rejects.toThrow("it is not a regular file")
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("indexes every monorepo project deepest first and reports the ones that failed", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    const shardPath = join(directory, "shards", "typescript.scip")
    writeFiles(checkoutPath, {
      "pnpm-workspace.yaml": "packages: ['packages/*']",
      "tsconfig.json": '{ "exclude": ["dist"] }',
      "packages/config/package.json": '{"name":"@acme/config"}',
      "packages/config/tsconfig.json": "{}",
      "packages/app/tsconfig.json": "{}",
      "packages/app/test/tsconfig.json": "{}",
      "packages/broken/tsconfig.json": "{}",
      "packages/empty/tsconfig.json": "{}",
    })

    const documents: Record<string, string[]> = {
      "packages/app/test/tsconfig.json": ["packages/app/test/a.test.ts"],
      "packages/app/tsconfig.ctxpipe-scip.json": [
        "packages/app/main.ts",
        "packages/config/base.ts",
      ],
      "packages/config/tsconfig.json": ["packages/config/base.ts"],
      "tsconfig.ctxpipe-scip.json": ["scripts/release.ts"],
    }
    let rootConfig: unknown
    const spawn = vi.fn((argv: string[], _options?: object) => {
      expect(
        lstatSync(
          join(checkoutPath, "node_modules", "@acme", "config"),
        ).isSymbolicLink(),
      ).toBe(true)
      const config = relative(checkoutPath, argv.at(-1) as string)
      if (config === "tsconfig.ctxpipe-scip.json") {
        rootConfig = JSON.parse(readFileSync(argv.at(-1) as string, "utf8"))
      }
      if (config === "packages/empty/tsconfig.json") {
        return fakeSubprocess(Promise.resolve(1), "error: no files got indexed")
      }
      const paths = documents[config]
      if (!paths) return fakeSubprocess(Promise.resolve(1))
      writeFileSync(
        outputOf(argv),
        encodeScipIndex({
          documents: paths.map((relativePath) => ({ relativePath })),
        }),
      )
      return fakeSubprocess(Promise.resolve(0))
    })
    vi.stubGlobal("Bun", { spawn })

    try {
      const result = await runScipIndexer({
        orgId: "org_test",
        repoId: "repo_test",
        indexerId: "typescript",
        checkoutPath,
        shardPath,
      })

      expect(
        spawn.mock.calls.map(([argv]) =>
          relative(checkoutPath, argv.at(-1) as string),
        ),
      ).toEqual([
        "packages/app/test/tsconfig.json",
        "packages/app/tsconfig.ctxpipe-scip.json",
        "packages/broken/tsconfig.json",
        "packages/config/tsconfig.json",
        "packages/empty/tsconfig.json",
        "tsconfig.ctxpipe-scip.json",
      ])
      expect(rootConfig).toEqual({
        extends: "./tsconfig.json",
        exclude: [
          "dist",
          "packages/app",
          "packages/broken",
          "packages/config",
          "packages/empty",
          "packages/app/test",
        ],
      })
      // scip-tsrs is not a Node program: it gets no Node heap.
      expect(spawn.mock.calls[0]?.[0]?.[0]).toBe("scip-tsrs")
      expect(spawn.mock.calls[0]?.[1]).not.toHaveProperty("env.NODE_OPTIONS")
      expect(result).toEqual({
        issue:
          "TypeScript code intelligence is incomplete: 1 of 6 projects could not be indexed (packages/broken)",
      })
      expect(
        decodeScipIndex(readFileSync(shardPath)).documents?.map(
          (document) => (document as { relativePath: string }).relativePath,
        ),
      ).toEqual([
        "packages/app/test/a.test.ts",
        "packages/app/main.ts",
        "packages/config/base.ts",
        "scripts/release.ts",
      ])
      for (const leftover of [
        "node_modules",
        "package.json",
        "tsconfig.ctxpipe-scip.json",
        "packages/app/tsconfig.ctxpipe-scip.json",
      ]) {
        expect(existsSync(join(checkoutPath, leftover))).toBe(false)
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("retries a project whose extends base is not installed without it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    const shardPath = join(directory, "shards", "typescript.scip")
    writeFiles(checkoutPath, {
      "tsconfig.json":
        '{ "extends": "@tsconfig/node16/tsconfig.json", "include": ["src"] }',
    })
    let standalone: unknown
    const spawn = vi.fn((argv: string[], _options?: object) => {
      const config = argv.at(-1) as string
      if (config.endsWith("/tsconfig.json")) {
        return fakeSubprocess(
          Promise.resolve(1),
          "error TS6053: File '@tsconfig/node16/tsconfig.json' not found.\nerror: no files got indexed",
        )
      }
      standalone = JSON.parse(readFileSync(config, "utf8"))
      writeFileSync(
        outputOf(argv),
        encodeScipIndex({ documents: [{ relativePath: "src/a.ts" }] }),
      )
      return fakeSubprocess(Promise.resolve(0))
    })
    vi.stubGlobal("Bun", { spawn })

    try {
      await expect(
        runScipIndexer({
          orgId: "org_test",
          repoId: "repo_test",
          indexerId: "typescript",
          checkoutPath,
          shardPath,
        }),
      ).resolves.toEqual({})
      expect(standalone).toEqual({
        include: ["src"],
        exclude: ["node_modules", "bower_components", "jspm_packages"],
        compilerOptions: {},
      })
      expect(decodeScipIndex(readFileSync(shardPath)).documents).toHaveLength(1)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("fails the TypeScript shard when no project of a TypeScript repository indexed", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    const shardPath = join(directory, "shards", "typescript.scip")
    writeFiles(checkoutPath, { "tsconfig.json": "{}" })

    vi.stubGlobal("Bun", {
      spawn: vi.fn(() => fakeSubprocess(Promise.resolve(1))),
    })

    try {
      await expect(
        runScipIndexer({
          orgId: "org_test",
          repoId: "repo_test",
          indexerId: "typescript",
          checkoutPath,
          shardPath,
        }),
      ).rejects.toThrow('SCIP indexer "typescript" failed with exit code 1')
      expect(existsSync(shardPath)).toBe(false)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("soft-skips with an empty shard when incidental nested TypeScript fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    const shardPath = join(directory, "shards", "typescript.scip")
    writeFiles(checkoutPath, {
      "go.mod": "module example.com/app",
      "docs/site/tsconfig.json": '{ "extends": "@tsconfig/node20" }',
    })

    vi.stubGlobal("Bun", {
      spawn: vi.fn(() => fakeSubprocess(Promise.resolve(1))),
    })

    try {
      await expect(
        runScipIndexer({
          orgId: "org_test",
          repoId: "repo_test",
          indexerId: "typescript",
          checkoutPath,
          shardPath,
        }),
      ).resolves.toEqual({})
      expect(decodeScipIndex(readFileSync(shardPath))).toEqual({
        documents: [],
        externalSymbols: [],
      })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("indexes each Cargo workspace root with the lean config, again without dependencies when it does not fit, and reports the roots that failed and the roots without dependencies", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    const shardPath = join(directory, "shards", "rust.scip")
    writeFiles(checkoutPath, {
      "server/Cargo.toml": '[workspace]\nmembers = ["crates/*"]\n',
      "server/crates/core/Cargo.toml": '[package]\nname = "core"\n',
      "tools/big/Cargo.toml": '[package]\nname = "big"\n',
      "tools/cli/Cargo.toml": '[package]\nname = "cli"\n',
      "tools/huge/Cargo.toml": '[package]\nname = "huge"\n',
    })

    // tools/big fits only without its dependencies; tools/huge never fits.
    const documents: Record<string, string[]> = {
      server: ["crates/core/src/lib.rs"],
      "tools/cli": ["src/main.rs"],
    }
    const withoutDependencies: Record<string, string[]> = {
      "tools/big": ["src/lib.rs"],
    }
    const runs: Array<[string, boolean]> = []
    const lean = {
      cargo: {
        buildScripts: { enable: false, overrideCommand: ["/usr/bin/true"] },
      },
      procMacro: { enable: false },
    }
    const spawn = vi.fn((argv: string[], _options?: object) => {
      const configPath = argv[argv.indexOf("--config-path") + 1] as string
      expect(relative(checkoutPath, configPath)).toMatch(/^\.\.\//)
      const config = JSON.parse(readFileSync(configPath, "utf8"))
      const noDeps = config.cargo.noDeps === true
      expect(config).toEqual(
        noDeps ? { ...lean, cargo: { ...lean.cargo, noDeps: true } } : lean,
      )
      const root = (argv[2] as string).slice(2)
      runs.push([root, noDeps])
      const paths = (noDeps ? withoutDependencies : documents)[root]
      // The kernel stops a root that does not fit with SIGKILL.
      if (!paths) return fakeSubprocess(Promise.resolve(137))
      writeFileSync(
        outputOf(argv),
        encodeScipIndex({
          documents: paths.map((relativePath) => ({ relativePath })),
        }),
      )
      return fakeSubprocess(Promise.resolve(0))
    })
    vi.stubGlobal("Bun", { spawn })
    const info = vi
      .spyOn(observability.log, "info")
      .mockImplementation(() => {})

    try {
      const result = await runScipIndexer({
        orgId: "org_test",
        repoId: "repo_test",
        indexerId: "rust",
        checkoutPath,
        shardPath,
      })

      expect(spawn.mock.calls.map(([argv]) => argv.slice(0, 4))).toEqual(
        runs.map(([root]) => [
          "rust-analyzer",
          "scip",
          `./${root}`,
          "--output",
        ]),
      )
      expect(runs).toEqual([
        ["server", false],
        ["tools/big", false],
        ["tools/big", true],
        ["tools/cli", false],
        ["tools/huge", false],
        ["tools/huge", true],
      ])
      expect(result).toEqual({
        issue:
          "Rust code intelligence is incomplete: 1 of 4 Cargo workspace roots could not be indexed (tools/huge)",
      })
      expect(
        decodeScipIndex(readFileSync(shardPath)).documents?.map(
          (document) => (document as { relativePath: string }).relativePath,
        ),
      ).toEqual([
        "server/crates/core/src/lib.rs",
        "tools/big/src/lib.rs",
        "tools/cli/src/main.rs",
      ])
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({
          step: "codesearch.index.scip.rust_roots",
          roots: 4,
          indexed: 3,
          withoutDependencies: 1,
          rootsWithoutDependencies: ["tools/big"],
          failed: 1,
        }),
      )
    } finally {
      vi.restoreAllMocks()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("indexes each Go module in its own run and reports the modules that failed", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    const shardPath = join(directory, "shards", "go.scip")
    writeFiles(checkoutPath, {
      "go.work": "go 1.22\n\nuse (\n\t./app\n\t./huge\n)\n",
      "app/go.mod": "module example.com/app\n",
      "huge/go.mod": "module example.com/huge\n",
      "tools/go.mod": "module example.com/tools\n",
    })

    const documents: Record<string, string> = {
      "./app/...": "app/main.go",
      "": "tool.go",
    }
    const spawn = vi.fn(
      (
        argv: string[],
        _options: { cwd: string; env: Record<string, string> },
      ) => {
        const path =
          documents[argv.at(-3) === "index" ? "" : (argv.at(-3) as string)]
        // The kernel stops a module that does not fit with SIGKILL.
        if (!path) return fakeSubprocess(Promise.resolve(137))
        writeFileSync(
          outputOf(argv),
          encodeScipIndex({ documents: [{ relativePath: path }] }),
        )
        return fakeSubprocess(Promise.resolve(0))
      },
    )
    vi.stubGlobal("Bun", { spawn })

    try {
      const result = await runScipIndexer({
        orgId: "org_test",
        repoId: "repo_test",
        indexerId: "go",
        checkoutPath,
        shardPath,
      })

      expect(
        spawn.mock.calls.map(([argv, { cwd, env }]) => [
          argv.slice(0, -2),
          relative(checkoutPath, cwd),
          env.GOWORK,
        ]),
      ).toEqual([
        [["scip-go", "index", "./app/..."], "", join(checkoutPath, "go.work")],
        [["scip-go", "index", "./huge/..."], "", join(checkoutPath, "go.work")],
        [["scip-go", "index"], "tools", "off"],
      ])
      expect(result).toEqual({
        issue:
          "Go code intelligence is incomplete: 1 of 3 Go modules could not be indexed (huge)",
      })
      expect(
        decodeScipIndex(readFileSync(shardPath)).documents?.map(
          (document) => (document as { relativePath: string }).relativePath,
        ),
      ).toEqual(["app/main.go", "tools/tool.go"])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("writes an empty Go shard and runs no indexer when the checkout has no Go module", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    const shardPath = join(directory, "shards", "go.scip")
    writeFiles(checkoutPath, { "main.go": "package main\n" })
    const spawn = vi.fn()
    vi.stubGlobal("Bun", { spawn })

    try {
      await expect(
        runScipIndexer({
          orgId: "org_test",
          repoId: "repo_test",
          indexerId: "go",
          checkoutPath,
          shardPath,
        }),
      ).resolves.toEqual({ skipped: "no_module" })
      expect(spawn).not.toHaveBeenCalled()
      expect(decodeScipIndex(readFileSync(shardPath)).documents ?? []).toEqual(
        [],
      )
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("fails the Rust shard when no Cargo workspace root indexed", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    const shardPath = join(directory, "shards", "rust.scip")
    writeFiles(checkoutPath, {
      "Cargo.toml": '[package]\nname = "app"\n',
    })
    vi.stubGlobal("Bun", {
      spawn: vi.fn(() => fakeSubprocess(Promise.resolve(137))),
    })

    try {
      await expect(
        runScipIndexer({
          orgId: "org_test",
          repoId: "repo_test",
          indexerId: "rust",
          checkoutPath,
          shardPath,
        }),
      ).rejects.toThrow("Codebase didn't fit available memory")
      expect(existsSync(shardPath)).toBe(false)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("indexes each Java build root in its folder, and skips the roots that cannot build", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    const shardPath = join(directory, "shards", "java.scip")
    writeFiles(checkoutPath, {
      "backend/settings.gradle": "",
      "backend/app/build.gradle": "",
      "clients/java/pom.xml": "<project/>",
      "clients/kotlin/build.gradle.kts": "",
      "legacy/pom.xml": "<project/>",
      "offline/pom.xml": "<project/>",
    })
    const info = vi
      .spyOn(observability.log, "info")
      .mockImplementation(() => undefined)
    const spawn = vi.fn((argv: string[], options?: { cwd?: string }) => {
      const root = relative(checkoutPath, options?.cwd as string)
      if (root === "clients/kotlin") {
        return fakeSubprocess(
          Promise.resolve(1),
          "e: Plugin org.scip_code.scip_java.kotlinc.AnalyzerRegistrar is incompatible with the current version of the compiler.",
        )
      }
      // A build that pins its compiler config: BUILD SUCCESS, no index.
      if (root === "legacy") return fakeSubprocess(Promise.resolve(0))
      if (root === "offline") return fakeSubprocess(Promise.resolve(1))
      writeFileSync(
        outputOf(argv),
        encodeScipIndex({ documents: [{ relativePath: "src/Main.java" }] }),
      )
      return fakeSubprocess(Promise.resolve(0))
    })
    vi.stubGlobal("Bun", { spawn })

    try {
      const result = await runScipIndexer({
        orgId: "org_test",
        repoId: "repo_test",
        indexerId: "java",
        checkoutPath,
        shardPath,
      })

      expect(
        spawn.mock.calls.map(([argv, options]) => [
          relative(checkoutPath, options?.cwd as string),
          argv,
        ]),
      ).toEqual(
        ["backend", "clients/java", "clients/kotlin", "legacy", "offline"].map(
          (root) => [
            root,
            [
              "scip-java",
              "index",
              "--output",
              expect.stringMatching(/\.java\.scip\..+\.tmp$/),
            ],
          ],
        ),
      )
      expect(result).toEqual({
        issue:
          "Java code intelligence is incomplete: 3 of 5 build roots could not be indexed (clients/kotlin, legacy, offline). scip-java does not support the Kotlin compiler version of the build. The build gave no compiler output for scip-java, which can happen when the build sets its own compiler options. The build failed.",
      })
      expect(
        decodeScipIndex(readFileSync(shardPath)).documents?.map(
          (document) => (document as { relativePath: string }).relativePath,
        ),
      ).toEqual(["backend/src/Main.java", "clients/java/src/Main.java"])
      expect(
        info.mock.calls.flatMap(([event]) =>
          (event as { step?: string }).step === "codesearch.index.scip.skipped"
            ? [
                [
                  (event as { root: string }).root,
                  (event as { reason: string }).reason,
                  (event as { indexerId: string }).indexerId,
                ],
              ]
            : [],
        ),
      ).toEqual([
        ["clients/kotlin", "kotlin_compiler_incompatible", "java"],
        ["legacy", "no_semanticdb", "java"],
        ["offline", "build_failed", "java"],
      ])
    } finally {
      vi.restoreAllMocks()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("skips Java with an empty shard when no build root exists (clean) or none builds (a gap)", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    const info = vi
      .spyOn(observability.log, "info")
      .mockImplementation(() => undefined)
    const spawn = vi.fn(() => fakeSubprocess(Promise.resolve(1)))
    vi.stubGlobal("Bun", { spawn })

    try {
      for (const [files, reason, result] of [
        [{ "src/Main.kt": "fun main() {}" }, "no_build_root", {}],
        [
          { "pom.xml": "<project/>" },
          "build_failed",
          {
            issue:
              "Java code intelligence is incomplete: 1 of 1 build roots could not be indexed (.). The build failed.",
          },
        ],
      ] as const) {
        await rm(checkoutPath, { recursive: true, force: true })
        writeFiles(checkoutPath, files)
        const shardPath = join(directory, "shards", `${reason}.scip`)
        await expect(
          runScipIndexer({
            orgId: "org_test",
            repoId: "repo_test",
            indexerId: "java",
            checkoutPath,
            shardPath,
          }),
        ).resolves.toEqual({ ...result, skipped: reason })
        expect(decodeScipIndex(readFileSync(shardPath))).toEqual({
          documents: [],
          externalSymbols: [],
        })
        expect(info).toHaveBeenCalledWith(
          expect.objectContaining({
            step: "codesearch.index.scip.skipped",
            indexerId: "java",
            reason,
          }),
        )
      }
      expect(spawn).toHaveBeenCalledTimes(1)
    } finally {
      vi.restoreAllMocks()
      await rm(directory, { recursive: true, force: true })
    }
  })

  // The sandbox has no network (ADR-079): the issue says that the build
  // cannot download, so that the user knows why Java has no index.
  it.each([
    "[ERROR] Plugin org.apache.maven.plugins:maven-resources-plugin:3.3.1 or one of its dependencies could not be resolved",
    "Could not transfer artifact org.example:lib:pom:1.0 from/to central (https://repo.maven.apache.org/maven2)",
    "> Could not resolve all files for configuration ':app:compileClasspath'.",
    "java.net.UnknownHostException: services.gradle.org",
  ])(
    "names the missing download as the cause of a Java build that fails: %s",
    async (output) => {
      const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
      const checkoutPath = join(directory, "checkout")
      writeFiles(checkoutPath, { "pom.xml": "<project/>" })
      vi.stubGlobal("Bun", {
        spawn: vi.fn(() => fakeSubprocess(Promise.resolve(1), output)),
      })

      try {
        await expect(
          runScipIndexer({
            orgId: "org_test",
            repoId: "repo_test",
            indexerId: "java",
            checkoutPath,
            shardPath: join(directory, "shards", "java.scip"),
          }),
        ).resolves.toEqual({
          issue:
            "Java code intelligence is incomplete: 1 of 1 build roots could not be indexed (.). The build cannot download its plugins or dependencies, because indexers run with no network.",
          skipped: "build_failed",
        })
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    },
  )

  it("reports a Java root that does not fit in memory as a failure, not a skip", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    const shardPath = join(directory, "shards", "java.scip")
    writeFiles(checkoutPath, { "pom.xml": "<project/>" })
    vi.stubGlobal("Bun", {
      spawn: vi.fn(() => fakeSubprocess(Promise.resolve(137))),
    })

    try {
      await expect(
        runScipIndexer({
          orgId: "org_test",
          repoId: "repo_test",
          indexerId: "java",
          checkoutPath,
          shardPath,
        }),
      ).rejects.toThrow("Codebase didn't fit available memory")
      expect(existsSync(shardPath)).toBe(false)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("indexes each Dart package with a package config of the repository packages, and removes the config", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    const shardPath = join(directory, "shards", "dart.scip")
    writeFiles(checkoutPath, {
      "pubspec.yaml": "name: app\nenvironment:\n  sdk: ^3.4.0\n",
      "packages/core/pubspec.yaml": "name: core\n",
    })
    const configs: unknown[] = []
    const spawn = vi.fn((argv: string[], options?: { cwd?: string }) => {
      const cwd = options?.cwd as string
      configs.push(
        JSON.parse(
          readFileSync(join(cwd, ".dart_tool/package_config.json"), "utf8"),
        ).packages.map(({ name }: { name: string }) => name),
      )
      writeFileSync(
        outputOf(argv),
        encodeScipIndex({ documents: [{ relativePath: "lib/main.dart" }] }),
      )
      return fakeSubprocess(Promise.resolve(0))
    })
    vi.stubGlobal("Bun", { spawn })

    try {
      const result = await runScipIndexer({
        orgId: "org_test",
        repoId: "repo_test",
        indexerId: "dart",
        checkoutPath,
        shardPath,
      })

      expect(
        spawn.mock.calls.map(([argv, options]) => [
          relative(checkoutPath, options?.cwd as string),
          argv,
        ]),
      ).toEqual(
        ["", "packages/core"].map((root) => [
          root,
          [
            "scip_dart",
            "--output",
            expect.stringMatching(/\.dart\.scip\..+\.tmp$/),
          ],
        ]),
      )
      expect(configs).toEqual([
        ["app", "core"],
        ["core", "app"],
      ])
      expect(result).toEqual({})
      expect(
        decodeScipIndex(readFileSync(shardPath)).documents?.map(
          (document) => (document as { relativePath: string }).relativePath,
        ),
      ).toEqual(["lib/main.dart", "packages/core/lib/main.dart"])
      expect(existsSync(join(checkoutPath, ".dart_tool"))).toBe(false)
      expect(existsSync(join(checkoutPath, "packages/core/.dart_tool"))).toBe(
        false,
      )
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it.each(["java", "dart"] as const)(
    "reports a %s indexer that does not start as a failure, not a skip",
    async (indexerId) => {
      const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
      const checkoutPath = join(directory, "checkout")
      const shardPath = join(directory, "shards", `${indexerId}.scip`)
      writeFiles(checkoutPath, {
        "pom.xml": "<project/>",
        "pubspec.yaml": "name: app\n",
      })
      vi.stubGlobal("Bun", {
        spawn: vi.fn(() => {
          throw new Error("ENOENT: no such file")
        }),
      })

      try {
        await expect(
          runScipIndexer({
            orgId: "org_test",
            repoId: "repo_test",
            indexerId,
            checkoutPath,
            shardPath,
          }),
        ).rejects.toThrow(
          `SCIP indexer "${indexerId}" failed in the checkout sandbox`,
        )
        expect(existsSync(shardPath)).toBe(false)
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    },
  )

  it("skips a Dart package that scip_dart cannot index and a pubspec that does not parse as gaps, and a checkout with no package cleanly", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    const info = vi
      .spyOn(observability.log, "info")
      .mockImplementation(() => undefined)
    vi.stubGlobal("Bun", {
      spawn: vi.fn(() => fakeSubprocess(Promise.resolve(255))),
    })
    const skips = () =>
      info.mock.calls.flatMap(([event]) => {
        const { step, reason, root } = event as Record<string, unknown>
        return step === "codesearch.index.scip.skipped" ? [[reason, root]] : []
      })

    try {
      for (const [files, expected, result] of [
        [
          { "pubspec.yaml": "name: app\n", "tool/pubspec.yaml": "name: [\n" },
          [
            ["pubspec_unreadable", "tool"],
            ["index_failed", "."],
          ],
          {
            issue:
              "Dart code intelligence is incomplete: 2 of 2 packages could not be indexed (., tool). scip_dart could not index the package with only the packages of the repository, because indexers download no packages. A pubspec.yaml file does not parse.",
            skipped: "index_failed",
          },
        ],
        [
          { "tool/pubspec.yaml": "name: [\n" },
          [["pubspec_unreadable", "tool"]],
          {
            issue:
              "Dart code intelligence is incomplete: 1 of 1 packages could not be indexed (tool). A pubspec.yaml file does not parse.",
            skipped: "pubspec_unreadable",
          },
        ],
        [
          { "lib/a.dart": "void main() {}\n" },
          [["no_package", undefined]],
          { skipped: "no_package" },
        ],
      ] as const) {
        info.mockClear()
        await rm(checkoutPath, { recursive: true, force: true })
        writeFiles(checkoutPath, files)
        const shardPath = join(directory, "shards", "dart.scip")
        await expect(
          runScipIndexer({
            orgId: "org_test",
            repoId: "repo_test",
            indexerId: "dart",
            checkoutPath,
            shardPath,
          }),
        ).resolves.toEqual(result)
        expect(decodeScipIndex(readFileSync(shardPath))).toEqual({
          documents: [],
          externalSymbols: [],
        })
        expect(skips()).toEqual(expected)
      }
    } finally {
      vi.restoreAllMocks()
      await rm(directory, { recursive: true, force: true })
    }
  })

  // The build host of scip-dotnet needs a socket, and a job makes no socket
  // (ADR-079, decision 5): a clean skip. A C or C++ checkout with no
  // compilation database has code that gets no index, so its skip gives the
  // gap as an issue (CTX-1929). Root checks the compilation database of
  // scip-clang, so a symlink skips as a missing file does: the outcome shows
  // nothing of a path out of the checkout.
  it.each<
    [string, ScipIndexerId, Record<string, string>, boolean, string, object]
  >([
    [
      "dotnet, which the sandbox cannot run, cleanly",
      "dotnet",
      { "App.csproj": "<Project />\n", "A.cs": "class A {}\n" },
      false,
      "sandbox_unsupported",
      {},
    ],
    [
      "scip-clang when the checkout has no compilation database, with the gap as the issue",
      "clang",
      { "CMakeLists.txt": "project(app)\n" },
      false,
      "no_compilation_database",
      { issue: CLANG_GAP },
    ],
    [
      "scip-clang when the compilation database is a symlink to a file out of the checkout, with the gap as the issue",
      "clang",
      { "CMakeLists.txt": "project(app)\n" },
      true,
      "no_compilation_database",
      { issue: CLANG_GAP },
    ],
  ])(
    "skips %s, with no run",
    async (_, indexerId, files, link, reason, outcome) => {
      const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
      const checkoutPath = join(directory, "checkout")
      const shardPath = join(directory, "shards", `${indexerId}.scip`)
      writeFiles(checkoutPath, files)
      if (link) {
        writeFileSync(join(directory, "private.json"), "[]")
        symlinkSync(
          join(directory, "private.json"),
          join(checkoutPath, "compile_commands.json"),
        )
      }
      const info = vi
        .spyOn(observability.log, "info")
        .mockImplementation(() => undefined)
      const spawn = vi.fn()
      vi.stubGlobal("Bun", { spawn })

      try {
        await expect(
          runScipIndexer({
            orgId: "org_test",
            repoId: "repo_test",
            indexerId,
            checkoutPath,
            shardPath,
          }),
        ).resolves.toEqual({ ...outcome, skipped: reason })
        expect(spawn).not.toHaveBeenCalled()
        expect(decodeScipIndex(readFileSync(shardPath))).toEqual({
          documents: [],
          externalSymbols: [],
        })
        expect(info).toHaveBeenCalledWith(
          expect.objectContaining({
            step: "codesearch.index.scip.skipped",
            indexerId,
            reason,
          }),
        )
      } finally {
        vi.restoreAllMocks()
        await rm(directory, { recursive: true, force: true })
      }
    },
  )

  it.each<[ScipIndexerId, Record<string, string>]>([
    ["clang", { "compile_commands.json": "[]", "main.c": "int main;" }],
    ["ruby", { Gemfile: "" }],
    ["debian", { "debian/control": "Source: app\n" }],
    [
      "php",
      {
        "vendor/autoload.php": "<?php",
        "vendor/composer/installed.php":
          "<?php return array('root' => array('reference' => 'abc'), 'versions' => array());",
      },
    ],
  ])(
    "gives %s the RSS limit of an indexer process",
    async (indexerId, files) => {
      const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
      const checkoutPath = join(directory, "checkout")
      writeFiles(checkoutPath, files)
      vi.stubEnv("CODESEARCH_INDEXER_CONCURRENCY", "1")
      vi.spyOn(process, "constrainedMemory").mockReturnValue(4 * 1024 ** 3)
      const spawn = vi.fn((argv: string[], options?: { cwd?: string }) => {
        // scip-php has no output flag: it writes index.scip in the checkout.
        writeFileSync(
          indexerId === "php"
            ? join(options?.cwd as string, "index.scip")
            : outputOf(argv),
          encodeScipIndex({ documents: [{ relativePath: "main" }] }),
        )
        return fakeSubprocess(Promise.resolve(0))
      })
      vi.stubGlobal("Bun", { spawn })

      try {
        await runScipIndexer({
          orgId: "org_test",
          repoId: "repo_test",
          indexerId,
          checkoutPath,
          shardPath: join(directory, "shards", `${indexerId}.scip`),
        })
        expect(spawn).toHaveBeenCalledTimes(1)
        expect(
          exporter
            .getFinishedSpans()
            .filter((span) => span.name === "scip.indexer.process")
            .map((span) => span.attributes["scip.process.rss_limit_mb"]),
        ).toEqual([2252])
      } finally {
        vi.restoreAllMocks()
        vi.unstubAllEnvs()
        await rm(directory, { recursive: true, force: true })
      }
    },
  )

  const installed = (rootReference: string, packages = "") =>
    `<?php return array(
    'root' => array(
        'name' => 'acme/app',
        'pretty_version' => '1.0.0',
        'reference' => ${rootReference},
        'dev' => false,
    ),
    'versions' => array(${packages}
    ),
);
`
  const phpParser = (version: string) => `
        'nikic/php-parser' => array(
            'pretty_version' => '${version}',
            'version' => '${version.replace(/^v/, "")}.0',
            'reference' => 'abc',
            'dev_requirement' => false,
        ),`

  it.each([
    ["no vendor folder", {}, "no_vendor_directory"],
    [
      "a vendor folder with no installed packages list",
      { "vendor/autoload.php": "<?php\n" },
      "no_vendor_directory",
    ],
    [
      "a vendor folder installed with no root reference",
      {
        "vendor/autoload.php": "<?php\n",
        "vendor/composer/installed.php": installed("null"),
      },
      "vendor_without_reference",
    ],
    [
      "nikic/php-parser 5 in its vendor folder",
      {
        "vendor/autoload.php": "<?php\n",
        "vendor/composer/installed.php": installed(
          "'abc'",
          phpParser("v5.10.0"),
        ),
      },
      "php_parser_conflict",
    ],
    [
      "nikic/php-parser from a branch with a 5.x alias",
      {
        "vendor/autoload.php": "<?php\n",
        "vendor/composer/installed.php": installed(
          "'abc'",
          `
        'nikic/php-parser' => array(
            'pretty_version' => 'dev-master',
            'version' => '9999999-dev',
            'reference' => 'abc',
            'aliases' => array(
                0 => '5.x-dev',
            ),
        ),`,
        ),
      },
      "php_parser_conflict",
    ],
    [
      "an installed.php of Composer 2.0, with NULL as the root reference",
      {
        "vendor/autoload.php": "<?php\n",
        "vendor/composer/installed.php": `<?php return array (
  'root' => 
  array (
    'pretty_version' => 'dev-main',
    'version' => 'dev-main',
    'aliases' => 
    array (
    ),
    'reference' => NULL,
    'name' => 'acme/app',
  ),
  'versions' => 
  array (
  ),
);
`,
      },
      "vendor_without_reference",
    ],
    [
      "an installed.php whose root array does not close",
      {
        "vendor/autoload.php": "<?php\n",
        "vendor/composer/installed.php": `<?php return array(${"'root' => array(".repeat(200_000)}`,
      },
      "vendor_without_reference",
    ],
    [
      "an installed.php larger than 4 MiB",
      {
        "vendor/autoload.php": "<?php\n",
        "vendor/composer/installed.php": `${installed("'abc'")}// ${"x".repeat(4 * 1024 * 1024)}\n`,
      },
      "no_vendor_directory",
    ],
  ])(
    "skips scip-php, with its cause as the issue, when the checkout has %s",
    async (_, vendor: Record<string, string>, reason) => {
      const causes: Record<string, string> = {
        no_vendor_directory:
          "The repository has no vendor folder, and indexers download no dependencies",
        vendor_without_reference:
          "The vendor folder was installed outside git, so scip-php cannot index it",
        php_parser_conflict:
          "The vendor folder has nikic/php-parser 5, which scip-php cannot run with",
      }
      const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
      const checkoutPath = join(directory, "checkout")
      const shardPath = join(directory, "shards", "php.scip")
      writeFiles(checkoutPath, {
        "composer.json": '{ "name": "acme/app" }',
        "src/App.php": "<?php\n",
        ...vendor,
      })
      const info = vi
        .spyOn(observability.log, "info")
        .mockImplementation(() => undefined)
      const spawn = vi.fn()
      vi.stubGlobal("Bun", { spawn })

      try {
        await expect(
          runScipIndexer({
            orgId: "org_test",
            repoId: "repo_test",
            indexerId: "php",
            checkoutPath,
            shardPath,
          }),
        ).resolves.toEqual({
          issue: `PHP code intelligence is missing. ${causes[reason]}.`,
          skipped: reason,
        })
        expect(spawn).not.toHaveBeenCalled()
        expect(decodeScipIndex(readFileSync(shardPath))).toEqual({
          documents: [],
          externalSymbols: [],
        })
        expect(info).toHaveBeenCalledWith(
          expect.objectContaining({
            step: "codesearch.index.scip.skipped",
            indexerId: "php",
            reason,
          }),
        )
      } finally {
        vi.restoreAllMocks()
        await rm(directory, { recursive: true, force: true })
      }
    },
  )

  it("starts scip-php for a vendor folder with a root reference and nikic/php-parser 4", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    const shardPath = join(directory, "shards", "php.scip")
    writeFiles(checkoutPath, {
      "composer.json": '{ "name": "acme/app" }',
      "vendor/autoload.php": "<?php\n",
      "vendor/composer/installed.php": installed("'abc'", phpParser("v4.19.5")),
    })
    const spawn = vi.fn((_argv: string[]) => {
      writeFileSync(
        join(checkoutPath, "index.scip"),
        encodeScipIndex({ documents: [{ relativePath: "src/App.php" }] }),
      )
      return fakeSubprocess(Promise.resolve(0))
    })
    vi.stubGlobal("Bun", { spawn })

    try {
      await expect(
        runScipIndexer({
          orgId: "org_test",
          repoId: "repo_test",
          indexerId: "php",
          checkoutPath,
          shardPath,
        }),
      ).resolves.toEqual({})
      expect(spawn).toHaveBeenCalledOnce()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("does not follow a symlink at vendor/autoload.php out of the checkout", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    const shardPath = join(directory, "shards", "php.scip")
    writeFiles(checkoutPath, {
      "composer.json": '{ "name": "acme/app" }',
      "vendor/composer/installed.php": installed("'abc'", phpParser("v4.19.5")),
    })
    writeFileSync(join(directory, "autoload.php"), "<?php\n")
    symlinkSync(
      join(directory, "autoload.php"),
      join(checkoutPath, "vendor/autoload.php"),
    )
    const info = vi
      .spyOn(observability.log, "info")
      .mockImplementation(() => undefined)
    const spawn = vi.fn()
    vi.stubGlobal("Bun", { spawn })

    try {
      await runScipIndexer({
        orgId: "org_test",
        repoId: "repo_test",
        indexerId: "php",
        checkoutPath,
        shardPath,
      })
      expect(spawn).not.toHaveBeenCalled()
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({
          step: "codesearch.index.scip.skipped",
          reason: "no_vendor_directory",
        }),
      )
    } finally {
      vi.restoreAllMocks()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("does not pass the service NODE_OPTIONS to indexers", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    await mkdir(checkoutPath)
    const spawn = vi.fn((argv: string[], _options?: object) => {
      writeFileSync(outputOf(argv), "index")
      return fakeSubprocess(Promise.resolve(0))
    })
    vi.stubGlobal("Bun", { spawn })

    try {
      await runScipIndexer({
        orgId: "org_test",
        repoId: "repo_test",
        indexerId: "debian",
        checkoutPath,
        shardPath: join(directory, "shards", "debian.scip"),
        env: { NODE_OPTIONS: "--require ./preload.js" },
      })
      expect(spawn.mock.calls[0]?.[1]).not.toHaveProperty("env.NODE_OPTIONS")
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})

// The run report of a sandbox carries the issue of a run as codes and counts,
// and the count of each skip reason, never free text (ADR-081, decision 2).
// The broker gives the issue text from the codes: the text of today's path
// with no root name.
describe("the record of an indexer run for the run report", () => {
  it("records the issue and each skip of the roots, and gives today's text from the codes", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    writeFiles(checkoutPath, {
      "app/pom.xml": "<project/>",
      "legacy/pom.xml": "<project/>",
      "offline/pom.xml": "<project/>",
    })
    vi.stubGlobal("Bun", {
      spawn: vi.fn((argv: string[], options?: { cwd?: string }) => {
        const root = relative(checkoutPath, options?.cwd as string)
        if (root === "offline")
          return fakeSubprocess(
            Promise.resolve(1),
            "Could not transfer artifact org.example:lib:pom:1.0 from/to central",
          )
        if (root === "app")
          writeFileSync(
            outputOf(argv),
            encodeScipIndex({ documents: [{ relativePath: "Main.java" }] }),
          )
        return fakeSubprocess(Promise.resolve(0))
      }),
    })
    const record: ScipRunRecord = {}

    try {
      const result = await withScipRunRecord(record, () =>
        runScipIndexer({
          orgId: "org_test",
          repoId: "repo_test",
          indexerId: "java",
          checkoutPath,
          shardPath: join(directory, "shards", "java.scip"),
        }),
      )

      expect(record).toEqual({
        issue: {
          kind: "incomplete",
          missing: 2,
          total: 3,
          timedOut: 0,
          gaps: ["no_semanticdb", "build_offline"],
        },
        skips: { no_semanticdb: 1, build_failed: 1 },
      })
      const { issue } = record
      if (!issue) throw new Error("The run recorded no issue")
      expect(result.issue).toBe(
        scipIssueText("java", issue, ["legacy", "offline"]),
      )
      expect(scipIssueText("java", issue)).toBe(
        "Java code intelligence is incomplete: 2 of 3 build roots could not be indexed. The build gave no compiler output for scip-java, which can happen when the build sets its own compiler options. The build cannot download its plugins or dependencies, because indexers run with no network.",
      )
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("records a skip of the whole checkout with its gap", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    writeFiles(checkoutPath, { "CMakeLists.txt": "project(app)\n" })
    vi.stubGlobal("Bun", { spawn: vi.fn() })
    const record: ScipRunRecord = {}

    try {
      const result = await withScipRunRecord(record, () =>
        runScipIndexer({
          orgId: "org_test",
          repoId: "repo_test",
          indexerId: "clang",
          checkoutPath,
          shardPath: join(directory, "shards", "clang.scip"),
        }),
      )

      expect(record).toEqual({
        issue: { kind: "missing", gap: "no_compilation_database" },
        skips: { no_compilation_database: 1 },
      })
      const { issue } = record
      if (!issue) throw new Error("The run recorded no issue")
      expect(scipIssueText("clang", issue)).toBe(CLANG_GAP)
      expect(result).toEqual({
        issue: CLANG_GAP,
        skipped: "no_compilation_database",
      })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("keeps the skips of a run that fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    writeFiles(checkoutPath, {
      "legacy/pom.xml": "<project/>",
      "large/pom.xml": "<project/>",
    })
    vi.stubGlobal("Bun", {
      spawn: vi.fn((_argv: string[], options?: { cwd?: string }) =>
        fakeSubprocess(
          Promise.resolve(
            relative(checkoutPath, options?.cwd as string) === "large"
              ? 137
              : 0,
          ),
        ),
      ),
    })
    const record: ScipRunRecord = {}

    try {
      await expect(
        withScipRunRecord(record, () =>
          runScipIndexer({
            orgId: "org_test",
            repoId: "repo_test",
            indexerId: "java",
            checkoutPath,
            shardPath: join(directory, "shards", "java.scip"),
          }),
        ),
      ).rejects.toThrow()
      expect(record).toEqual({ skips: { no_semanticdb: 1 } })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("records nothing outside a record", async () => {
    const directory = await mkdtemp(join(tmpdir(), "scip-indexers-"))
    const checkoutPath = join(directory, "checkout")
    writeFiles(checkoutPath, { "CMakeLists.txt": "project(app)\n" })
    vi.stubGlobal("Bun", { spawn: vi.fn() })
    const record: ScipRunRecord = {}

    try {
      await withScipRunRecord(record, async () => undefined)
      await runScipIndexer({
        orgId: "org_test",
        repoId: "repo_test",
        indexerId: "clang",
        checkoutPath,
        shardPath: join(directory, "shards", "clang.scip"),
      })
      expect(record).toEqual({})
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it.each<[string, string[], string]>([
    [
      "with the names of today's path",
      ["packages/a", "packages/b", "packages/c", "packages/d"],
      "TypeScript code intelligence is incomplete: 4 of 6 projects could not be indexed (packages/a, packages/b, packages/c and 1 more). The indexer did not end in its time limit for 2 of them",
    ],
    [
      "with no name, from the run report",
      [],
      "TypeScript code intelligence is incomplete: 4 of 6 projects could not be indexed. The indexer did not end in its time limit for 2 of them",
    ],
  ])("gives the text of a TypeScript workspace %s", (_, names, text) => {
    expect(
      scipIssueText(
        "typescript",
        { kind: "incomplete", missing: 4, total: 6, timedOut: 2, gaps: [] },
        names,
      ),
    ).toBe(text)
  })

  it("gives the generic text of a timeout of the whole checkout", () => {
    expect(scipIssueText("php", { kind: "missing", gap: "timeout" })).toBe(
      "Code intelligence (php) is missing. The indexer did not end in its time limit.",
    )
  })
})

// The run report gives a failed step as a closed failure class, never as
// text. The broker gives the error text of the phase from the class, and the
// SCIP alert reads the class from that text, with these patterns of its
// query (ctxpipe Services, "SCIP indexer failing").
describe("the failure class of an indexer run", () => {
  function alertClass(error: string): string {
    if (/didn't fit available memory/.test(error)) return "memory"
    if (/failed to start/.test(error)) return "did not start"
    const exit = /failed with exit code ([0-9]+)/.exec(error)?.[1]
    if (exit) return `exit ${exit}`
    if (/did not produce/.test(error)) return "no index"
    if (/empty shard/.test(error)) return "empty index"
    return "other error"
  }

  it.each<[ScipFailure, string]>([
    [{ class: "memory" }, "memory"],
    [{ class: "did_not_start" }, "did not start"],
    [{ class: "exit", exitCode: 1 }, "exit 1"],
    [{ class: "exit", exitCode: 255 }, "exit 255"],
    [{ class: "no_index" }, "no index"],
    [{ class: "empty_index" }, "empty index"],
    [{ class: "other" }, "other error"],
  ])(
    "gives %j the text of the alert class %s, and reads it back",
    (failure, cls) => {
      const text = scipFailureText("go", failure)
      expect(alertClass(text)).toBe(cls)
      expect(scipFailureOf(new Error(text))).toEqual(failure)
    },
  )

  it("reads the class of today's errors", () => {
    expect(
      scipFailureOf(
        new Error(
          'SCIP indexer "go" failed with exit code 2 (scip-go index)\nstderr: x',
        ),
      ),
    ).toEqual({ class: "exit", exitCode: 2 })
    expect(
      scipFailureOf(new Error("Codebase didn't fit available memory")),
    ).toEqual({ class: "memory" })
    expect(
      scipFailureOf(
        new Error(
          'SCIP indexer "go" exited successfully but did not produce /data/x.scip',
        ),
      ),
    ).toEqual({ class: "no_index" })
    expect(
      scipFailureOf(
        new Error('SCIP indexer "go" produced an empty shard at /data/x.scip'),
      ),
    ).toEqual({ class: "empty_index" })
    expect(scipFailureOf(new Error("ENOENT: no such file"))).toEqual({
      class: "other",
    })
    expect(scipFailureOf("not an error")).toEqual({ class: "other" })
  })
})
