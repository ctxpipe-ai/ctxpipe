import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { createSocket, type Socket } from "node:dgram"
import { readdirSync, readFileSync } from "node:fs"
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import {
  INDEXER_CACHE_DIR,
  repositoryIndexerCacheDir,
} from "../../config/paths.js"
import { writeCompilationDatabase } from "../../test/compilationDatabase.js"
import { decodeScipIndex } from "../graph/scipProto.js"
import {
  repoCheckoutPath,
  repoCheckoutsDir,
  scipLangShardPath,
} from "../repositories/paths.js"
import { removeJobTrees } from "../sandbox/ownership.js"
import type { ScipIndexerId } from "./detectLanguages.js"
import { PYREFLY_PYTHON_VERSION } from "./pyreflyRun.js"
import { runScipIndexer } from "./scipIndexers.js"

// These tests run the real scip-clang, scip-ruby, rust-analyzer, scip-go,
// pyrefly, scip-tsrs, scip-typescript and scip_dart of the codesearch image
// (release-assets.txt and the Dockerfile pin them for amd64 and arm64).
// The image has the
// platform of the Docker server: linux/arm64 in CI and on Apple silicon. A
// missing build for that platform, or a binary that needs a newer GLIBC than
// the image has, fails here.

type Document = {
  relativePath: string
  symbols?: { symbol: string }[]
  occurrences?: { symbol: string }[]
}

function documentsOf(index: Uint8Array): Document[] {
  return (decodeScipIndex(index).documents ?? []) as Document[]
}

// config/paths.js reads REPO_CACHE_DIR when it loads. As in production,
// each checkout, its shards and its job folders are in the folder of its
// repository (ADR-079), here in a test data folder, so the indexers get
// relative paths (ADR-079, decision 7). The indexers run in the real
// checkout sandbox.
// The indexer caches are in the sibling `indexer-cache` of the data folder,
// which the test files share.
const { cacheRoot } = await vi.hoisted(async () => {
  const { testDataFolder } = await import("../../test/dataFolders.js")
  const root = testDataFolder("repo-cache-real-indexers")
  vi.stubEnv("REPO_CACHE_DIR", root)
  return { cacheRoot: root }
})

const repo = { orgId: "org_realindexers", repoId: "repo_realindexers" }

afterAll(async () => {
  await removeJobTrees([cacheRoot])
  await removeJobTrees([join(INDEXER_CACHE_DIR, repo.orgId)])
})

async function indexFixture(
  fixture: string,
  indexerId: ScipIndexerId,
  prepare: (checkoutPath: string) => Promise<void> = async () => {},
  // scip-ruby names the gem after the checkout folder. `folder` gives the
  // folder name by hand, in place of the production name of the key.
  {
    checkoutKey = "checkout",
    folder,
  }: { checkoutKey?: string; folder?: string } = {},
) {
  const checkoutPath =
    folder === undefined
      ? repoCheckoutPath(repo.orgId, repo.repoId, checkoutKey)
      : join(repoCheckoutsDir(repo.orgId, repo.repoId), folder)
  try {
    await cp(
      fileURLToPath(
        new URL(`../../../test/fixtures/${fixture}/`, import.meta.url),
      ),
      checkoutPath,
      { recursive: true },
    )
    await prepare(checkoutPath)
    const shardPath = scipLangShardPath(
      repo.orgId,
      repo.repoId,
      indexerId,
      checkoutKey,
    )
    const result = await runScipIndexer({
      ...repo,
      indexerId,
      checkoutPath,
      shardPath,
    })
    const documents = documentsOf(await readFile(shardPath))
    return {
      result,
      checkoutFiles: await readdir(checkoutPath, { recursive: true }),
      paths: documents.map((document) => document.relativePath),
      symbols: documents.flatMap((document) =>
        (document.symbols ?? []).map(({ symbol }) => symbol),
      ),
      references: documents.flatMap((document) =>
        (document.occurrences ?? []).map(({ symbol }) => symbol),
      ),
      occurrences: Object.fromEntries(
        documents.map((document) => [
          document.relativePath,
          (document.occurrences ?? []).map(({ symbol }) => symbol),
        ]),
      ),
    }
  } finally {
    await rm(dirname(checkoutPath), { recursive: true, force: true })
  }
}

it(
  "indexes a C++ project with the real scip-clang",
  { timeout: 60_000 },
  async () => {
    const { paths, symbols } = await indexFixture(
      "scip-cpp",
      "clang",
      async (checkoutPath) => {
        const command = (file: string) => ({
          file,
          arguments: ["clang++", "-std=c++17", "-c", file, "-o", "/dev/null"],
        })
        await writeCompilationDatabase(checkoutPath, [
          command("src/greeter.cpp"),
          command("src/main.cpp"),
        ])
      },
    )
    expect(paths).toEqual(
      expect.arrayContaining(["src/greeter.cpp", "src/main.cpp"]),
    )
    expect(symbols).toContainEqual(
      expect.stringContaining("fixture/Greeter#greet("),
    )
  },
)

it.each([
  ["a Ruby gem", "fixture 0.1.0", async () => {}],
  [
    // scip-ruby reports an error and exits with 100 when the gemspec sets
    // the version from a constant, as most gems do. The index is complete.
    "a Ruby gem with a version constant in its gemspec",
    "fixture latest",
    async (checkoutPath: string) => {
      const gemspec = join(checkoutPath, "fixture.gemspec")
      await writeFile(
        gemspec,
        (await readFile(gemspec, "utf8")).replace(
          '"0.1.0"',
          "Fixture::VERSION",
        ),
      )
    },
  ],
  [
    // With no gemspec, scip-ruby names the package after the checkout folder.
    "a Ruby app with a Gemfile and no gemspec",
    "checkout latest",
    async (checkoutPath: string) => {
      await rm(join(checkoutPath, "fixture.gemspec"))
      await writeFile(
        join(checkoutPath, "Gemfile"),
        'source "https://rubygems.org"\n',
      )
    },
  ],
] as const)(
  "indexes %s with the real scip-ruby",
  { timeout: 60_000 },
  async (_, gemPackage, prepare) => {
    const { paths, symbols } = await indexFixture("scip-ruby", "ruby", prepare)
    expect(paths).toEqual(
      expect.arrayContaining(["lib/greeter.rb", "lib/main.rb"]),
    )
    expect(symbols).toContainEqual(
      `scip-ruby gem ${gemPackage} Fixture#Greeter#greet().`,
    )
  },
)

it(
  "indexes a Python package with the real pyrefly",
  { timeout: 60_000 },
  async () => {
    const { paths, symbols, references } = await indexFixture(
      "scip-python",
      "python",
    )
    expect(paths).toEqual(
      expect.arrayContaining(["fixture/greeter.py", "fixture/main.py"]),
    )
    expect(symbols).toContain(
      "scip-python python fixture 0.1.0 `fixture.greeter`/Greeter#greet().",
    )
    expect(references).toContain(
      `scip-python python python-stdlib ${PYREFLY_PYTHON_VERSION} builtins/str#`,
    )
  },
)

it(
  "gives a module of a src layout one name, its import name",
  { timeout: 60_000 },
  async () => {
    const { paths, symbols, references } = await indexFixture(
      "scip-python-src",
      "python",
    )
    expect(paths).toEqual(
      expect.arrayContaining([
        "src/fixture_src/greeter.py",
        "src/fixture_src/main.py",
      ]),
    )
    const greet =
      "scip-python python fixture-src 0.1.0 `fixture_src.greeter`/Greeter#greet()."
    // The definition and the reference in main.py have the same symbol.
    expect(symbols).toContain(greet)
    expect(references.filter((symbol) => symbol === greet).length).toBe(2)
    expect(references.filter((symbol) => symbol.includes("`src."))).toEqual([])
  },
)

it(
  "gives a module of a repository with several packages one name",
  { timeout: 60_000 },
  async () => {
    const { paths, symbols, references } = await indexFixture(
      "scip-python-multi",
      "python",
    )
    expect(paths).toEqual(
      expect.arrayContaining(["bots/bots/lib.py", "api/api/client.py"]),
    )
    // The definition in bots/ and the import from api/ have one symbol.
    const helper = "scip-python python . . `bots.lib`/helper()."
    expect(symbols).toContain(helper)
    expect(references.filter((symbol) => symbol === helper).length).toBe(3)
    expect(
      references.filter((symbol) => symbol.includes("`bots.bots.")),
    ).toEqual([])
  },
)

it(
  "ignores the repository Sorbet config with the real scip-ruby",
  { timeout: 60_000 },
  async () => {
    const { paths, symbols } = await indexFixture(
      "scip-ruby",
      "ruby",
      async (checkoutPath) => {
        const outsideFolder = join(checkoutPath, "..", "outside")
        await mkdir(outsideFolder)
        await writeFile(
          join(outsideFolder, "secret.rb"),
          "# typed: true\ndef outside_only; end\n",
        )
        await mkdir(join(checkoutPath, "sorbet"))
        await writeFile(
          join(checkoutPath, "sorbet/config"),
          ".\n--dir\n../outside\n",
        )
      },
    )
    expect(paths).toContain("lib/greeter.rb")
    expect(symbols).not.toContainEqual(expect.stringContaining("outside_only"))
  },
)

it(
  // The fixture's toolchain file and the Cargo config file of `prepare` name
  // a toolchain and programs that the run must not use.
  "indexes each Cargo workspace root with the toolchain of the image and runs no repository program",
  { timeout: 120_000 },
  async () => {
    const { result, checkoutFiles, paths, symbols, references } =
      await indexFixture("scip-rust", "rust", async (checkoutPath) => {
        // The test writes the Cargo config file: the repository tracks no
        // `.cargo/config.toml` (scripts/ci/check-cargo-lock-age.mjs).
        await mkdir(join(checkoutPath, ".cargo"))
        await writeFile(
          join(checkoutPath, ".cargo/config.toml"),
          [
            "# The indexer must not use these programs: each one leaves a marker file.",
            "[build]",
            'rustc = "trap/ran.sh"',
            'rustc-wrapper = "trap/ran.sh"',
            'rustc-workspace-wrapper = "trap/ran.sh"',
            "",
          ].join("\n"),
        )
      })
    expect(result).toEqual({})
    expect(paths).toEqual(
      expect.arrayContaining([
        "server/crates/greeter/build.rs",
        "server/crates/greeter/src/lib.rs",
        "tools/cli/src/main.rs",
      ]),
    )
    expect(symbols).toContainEqual(
      expect.stringContaining("impl#[Greeter]greet()."),
    )
    expect(symbols).toContainEqual(expect.stringContaining("shout()."))
    // The image ships rust-src, so std resolves without a download.
    expect(references).toContainEqual(
      expect.stringContaining("rust-analyzer cargo std "),
    )
    // No marker file and no build output.
    expect(checkoutFiles).not.toContainEqual(
      expect.stringMatching(/BUILD_SCRIPT_RAN|TRAP_RAN|(^|\/)target(\/|$)/),
    )
  },
)

it(
  "indexes each Dart package with the real scip_dart and a package config of the repository packages",
  { timeout: 120_000 },
  async () => {
    const { result, checkoutFiles, paths, references } = await indexFixture(
      "scip-dart",
      "dart",
    )
    expect(result).toEqual({})
    expect(paths).toEqual([
      "lib/main.dart",
      "packages/greeter/lib/greeter.dart",
    ])
    // The app resolves the class of the other package with no download.
    expect(references).toContainEqual(
      "scip-dart pub fixture_core 1.2.0 lib/`greeter.dart`/Greeter#greet().",
    )
    expect(checkoutFiles).not.toContainEqual(
      expect.stringMatching(/(^|\/)\.dart_tool(\/|$)/),
    )
  },
)

/** Each entry of a folder with its mode, owner, size, time and content. */
async function treeOf(root: string): Promise<Record<string, string>> {
  const tree: Record<string, string> = {}
  for (const name of ["", ...(await readdir(root, { recursive: true }))]) {
    const path = join(root, name)
    const stats = await lstat(path)
    const content = stats.isFile()
      ? createHash("sha256")
          .update(await readFile(path))
          .digest("hex")
      : ""
    tree[name] =
      `${stats.mode} ${stats.uid} ${stats.size} ${stats.mtimeMs} ${content}`
  }
  return tree
}

// The root broker writes package configs, workspace links and derived
// configs into the checkout before the job. No such write follows a symlink
// of the repository out of the checkout (ADR-079, decision 4), and the
// indexer still gives its index: only pyrefly skips such a checkout.
describe("the root broker writes nothing out of the checkout", () => {
  it(
    "indexes a Dart workspace with a package folder and a .dart_tool that are symlinks out of it",
    { timeout: 120_000 },
    async () => {
      const outside = await mkdtemp(join(tmpdir(), "outside-"))
      try {
        await mkdir(join(outside, "lib"))
        await writeFile(join(outside, "pubspec.yaml"), "name: outside\n")
        await writeFile(join(outside, "lib/outside.dart"), "class Outside {}\n")
        const before = await treeOf(outside)
        const { result, paths } = await indexFixture(
          "scip-dart",
          "dart",
          async (checkoutPath) => {
            await symlink(outside, join(checkoutPath, "packages/a"))
            await mkdir(join(checkoutPath, "packages/b/lib"), {
              recursive: true,
            })
            await writeFile(
              join(checkoutPath, "packages/b/pubspec.yaml"),
              "name: b\n",
            )
            await writeFile(
              join(checkoutPath, "packages/b/lib/b.dart"),
              "class B {}\n",
            )
            await symlink(outside, join(checkoutPath, "packages/b/.dart_tool"))
          },
        )
        // The sandbox refuses the symlinked `.dart_tool`, and scip_dart
        // stops on each package whose analysis reaches it: those packages
        // are a skip, and the issue tells it (CTX-1929). The root package
        // keeps its index.
        expect(result).toEqual({
          issue:
            "Dart code intelligence is incomplete: 2 of 3 packages could not be indexed (packages/b, packages/greeter). scip_dart could not index the package with only the packages of the repository, because indexers download no packages.",
        })
        expect(paths).toContain("lib/main.dart")
        expect(paths.filter((path) => path.includes("outside"))).toEqual([])
        expect(await treeOf(outside)).toEqual(before)
      } finally {
        await rm(outside, { recursive: true, force: true })
      }
    },
  )

  it(
    "indexes a TypeScript workspace with a package folder and a tsconfig that are symlinks out of it",
    { timeout: 120_000 },
    async () => {
      const outside = await mkdtemp(join(tmpdir(), "outside-"))
      try {
        await mkdir(join(outside, "src"))
        await writeFile(
          join(outside, "package.json"),
          '{"name":"@fixture/outside","version":"0.1.0"}',
        )
        await writeFile(join(outside, "tsconfig.json"), '{"include":["src"]}')
        await writeFile(
          join(outside, "src/outside.ts"),
          "export const outside = 1\n",
        )
        const before = await treeOf(outside)
        const { result, paths } = await indexFixture(
          "scip-typescript",
          "typescript",
          async (checkoutPath) => {
            await writeFile(
              join(checkoutPath, "pnpm-workspace.yaml"),
              'packages:\n  - "packages/*"\n',
            )
            const real = join(checkoutPath, "packages/real")
            await mkdir(join(real, "src"), { recursive: true })
            await writeFile(
              join(real, "package.json"),
              '{"name":"@fixture/real","version":"0.1.0"}',
            )
            await writeFile(join(real, "tsconfig.json"), '{"include":["src"]}')
            await writeFile(
              join(real, "src/real.ts"),
              "export const real = 1\n",
            )
            await symlink(outside, join(checkoutPath, "packages/a"))
            await mkdir(join(checkoutPath, "packages/linked"))
            await writeFile(
              join(checkoutPath, "packages/linked/index.ts"),
              "export const linked = 1\n",
            )
            await symlink(
              join(outside, "tsconfig.json"),
              join(checkoutPath, "packages/linked/tsconfig.json"),
            )
          },
        )
        expect(result).toEqual({})
        expect(paths).toEqual(
          expect.arrayContaining([
            "packages/real/src/real.ts",
            "src/greeter.ts",
            "src/main.ts",
          ]),
        )
        expect(paths.filter((path) => path.includes("outside"))).toEqual([])
        expect(await treeOf(outside)).toEqual(before)
      } finally {
        await rm(outside, { recursive: true, force: true })
      }
    },
  )
})

it(
  "indexes each module of a go.work in its own run of the real scip-go, with checkout paths",
  { timeout: 120_000 },
  async () => {
    const { result, paths, occurrences } = await indexFixture(
      "scip-go-workspace",
      "go",
    )
    expect(result).toEqual({})
    expect(paths.sort()).toEqual([
      "app/main.go",
      "lib/greet/greet.go",
      "tools/tool.go",
    ])
    expect(occurrences["lib/greet/greet.go"]).toContain(
      "scip-go gomod example.com/lib . `example.com/lib/greet`/Hello().",
    )
    // The known limit of scip-go 0.2.7: a run of one module does not record
    // a call into another module of the workspace, here app into lib. When
    // a scip-go upgrade records it, this expectation fails: then assert the
    // reference, and remove the limit from the comment of `runGoIndexer`.
    expect(occurrences["app/main.go"]).not.toContainEqual(
      expect.stringContaining("Hello()."),
    )
  },
)

/** Remove the go.work, and the app module that needs it. */
async function withoutWorkspace(checkoutPath: string) {
  await rm(join(checkoutPath, "go.work"))
  await rm(join(checkoutPath, "app"), { recursive: true })
}

/** The tools module asks for a newer Go than the image has. */
async function toolsAskForNewerGo(checkoutPath: string) {
  await writeFile(
    join(checkoutPath, "tools/go.mod"),
    "module example.com/tools\n\ngo 1.99.0\n",
  )
}

it(
  "indexes each go.mod with no go.work in its own run of the real scip-go, with checkout paths",
  { timeout: 120_000 },
  async () => {
    const { result, paths } = await indexFixture(
      "scip-go-workspace",
      "go",
      withoutWorkspace,
    )
    expect(result).toEqual({})
    expect(paths.sort()).toEqual(["lib/greet/greet.go", "tools/tool.go"])
  },
)

it(
  "uses the Go toolchain of the image for a module that asks for a newer Go",
  { timeout: 120_000 },
  async () => {
    await expect(
      indexFixture("scip-go-workspace", "go", async (checkoutPath) => {
        await withoutWorkspace(checkoutPath)
        await rm(join(checkoutPath, "lib"), { recursive: true })
        await toolsAskForNewerGo(checkoutPath)
      }),
    ).rejects.toThrow(/GOTOOLCHAIN=local/)
  },
)

it(
  "ends fast a Go module that requires a module in no cache",
  { timeout: 120_000 },
  async () => {
    const started = Date.now()
    // The lib module requires a module that is in no cache, and the job has
    // no network: Go fails the lookup at once (GOPROXY=off).
    // A failure or an issue is fine; the run must end soon.
    await indexFixture("scip-go-workspace", "go", async (checkoutPath) => {
      await withoutWorkspace(checkoutPath)
      await rm(join(checkoutPath, "tools"), { recursive: true })
      await writeFile(
        join(checkoutPath, "lib/go.mod"),
        "module example.com/lib\n\ngo 1.22\n\nrequire example.com/missing v1.0.0\n",
      )
      await writeFile(
        join(checkoutPath, "lib/greet/greet.go"),
        'package greet\n\nimport "example.com/missing"\n\n// Hello greets a name.\nfunc Hello(name string) string { return missing.Prefix + name }\n',
      )
    }).catch(() => undefined)
    expect(Date.now() - started).toBeLessThan(60_000)
  },
)

it(
  "gives an issue for a failed Go module, and indexes the other modules",
  { timeout: 120_000 },
  async () => {
    const { result, paths } = await indexFixture(
      "scip-go-workspace",
      "go",
      async (checkoutPath) => {
        await withoutWorkspace(checkoutPath)
        await toolsAskForNewerGo(checkoutPath)
      },
    )
    expect(result.issue).toBe(
      "Go code intelligence is incomplete: 1 of 2 Go modules could not be indexed (tools)",
    )
    expect(paths).toEqual(["lib/greet/greet.go"])
  },
)

describe("the Maven wrapper (CTX-1921)", () => {
  // The wrapper installs Maven in the home of the indexer run: the indexer
  // cache of the repository of indexFixture.
  const dists = join(
    repositoryIndexerCacheDir(repo.orgId, repo.repoId),
    "home",
    ".m2",
    "wrapper",
    "dists",
  )

  const sha256 = (file: string) =>
    createHash("sha256").update(readFileSync(file)).digest("hex")

  it(
    "installs a distribution with a pinned hash",
    { timeout: 300_000 },
    async () => {
      await rm(dists, { recursive: true, force: true })
      await indexFixture("scip-java-mvnw", "java", async (checkoutPath) => {
        // The Maven of the image as `apache-maven-<version>-bin.zip` and
        // `-bin.tar.gz` at a file URL, with the hash of the zip pinned, as a
        // repository does. Without unzip, the wrapper gets the tar.gz, and
        // its hash does not agree.
        // In the checkout: the job reads nothing out of its grants.
        const directory = join(checkoutPath, ".dist")
        await mkdir(directory)
        const version = readdirSync("/usr/share/maven/lib")
          .map((file) => /^maven-core-(.+)\.jar$/.exec(file)?.[1])
          .find(Boolean)
        if (!version)
          throw new Error("No maven-core jar in /usr/share/maven/lib")
        const name = `apache-maven-${version}`
        execFileSync("cp", ["-a", "/usr/share/maven", join(directory, name)])
        const zip = join(directory, `${name}-bin.zip`)
        execFileSync("python3", ["-m", "zipfile", "-c", zip, name], {
          cwd: directory,
        })
        execFileSync("tar", ["-czf", `${name}-bin.tar.gz`, name], {
          cwd: directory,
        })
        const wrapperDirectory = join(checkoutPath, ".mvn", "wrapper")
        await mkdir(wrapperDirectory, { recursive: true })
        await writeFile(
          join(wrapperDirectory, "maven-wrapper.properties"),
          `distributionUrl=file://${zip}\ndistributionSha256Sum=${sha256(zip)}\n`,
        )
      })
      // With no network, Maven then cannot resolve its plugins, and the
      // indexer skips. The installed distribution shows that the hash check
      // passed.
      const installed = await readdir(dists, { recursive: true })
      expect(installed).toContainEqual(expect.stringMatching(/\/bin\/mvn$/))
    },
  )

  it(
    "downloads the wrapper jar of a repository that does not commit it, with a pinned hash",
    { timeout: 300_000 },
    async () => {
      const { checkoutFiles } = await indexFixture(
        "scip-java-mvnw",
        "java",
        async (checkoutPath) => {
          await cp(
            join(checkoutPath, "wrapper-script-type", "mvnw"),
            join(checkoutPath, "mvnw"),
          )
          // Any file in the checkout (the job reads nothing out of its
          // grants): the download and the hash check do not read it. Java
          // then cannot start it, and the indexer skips.
          const jar = join(checkoutPath, "source.jar")
          await writeFile(jar, "not a real jar\n")
          const wrapperDirectory = join(checkoutPath, ".mvn", "wrapper")
          await mkdir(wrapperDirectory, { recursive: true })
          await writeFile(
            join(wrapperDirectory, "maven-wrapper.properties"),
            `wrapperUrl=file://${jar}\nwrapperSha256Sum=${sha256(jar)}\n`,
          )
        },
      )
      expect(checkoutFiles).toContain(".mvn/wrapper/maven-wrapper.jar")
    },
  )
})

// Java splits a classpath at each `:`. The checkout of an ingestion run has
// the key `rev:<sha>`; when that key was the folder name, `mvnw` gave Java a
// classpath that it split in two, and Java could not load the wrapper
// (CTX-1929). The checkout path comes from the production path code.
it(
  "starts the Maven wrapper jar of the checkout of a revision key",
  { timeout: 300_000 },
  async () => {
    const { result, checkoutFiles } = await indexFixture(
      "scip-java-mvnw",
      "java",
      async (checkoutPath) => {
        await cp(
          join(checkoutPath, "wrapper-script-type", "mvnw"),
          join(checkoutPath, "mvnw"),
        )
        // A wrapper jar whose main class writes a marker in the project and
        // stops, so that the test sees that Java loaded it. A real wrapper
        // then needs Maven Central, which the sandbox cannot reach.
        const source = join(dirname(checkoutPath), "wrapper-source")
        const main = join(source, "org/apache/maven/wrapper")
        await mkdir(main, { recursive: true })
        await writeFile(
          join(main, "MavenWrapperMain.java"),
          `package org.apache.maven.wrapper;
public class MavenWrapperMain {
  public static void main(String[] args) throws Exception {
    java.nio.file.Files.writeString(
      java.nio.file.Path.of(System.getProperty("maven.multiModuleProjectDirectory"), "wrapper-main-ran"),
      "ran");
    System.exit(1);
  }
}
`,
        )
        execFileSync("javac", [
          "-d",
          source,
          join(main, "MavenWrapperMain.java"),
        ])
        const wrapperDirectory = join(checkoutPath, ".mvn", "wrapper")
        await mkdir(wrapperDirectory, { recursive: true })
        execFileSync("jar", [
          "cf",
          join(wrapperDirectory, "maven-wrapper.jar"),
          "-C",
          source,
          "org",
        ])
        await writeFile(
          join(wrapperDirectory, "maven-wrapper.properties"),
          "distributionUrl=file:///no-distribution.zip\n",
        )
      },
      { checkoutKey: `rev:${"a".repeat(40)}` },
    )
    expect(checkoutFiles).toContain("wrapper-main-ran")
    // The build stops in the wrapper, so Java has no index, and the issue
    // tells it (CTX-1929, part 2).
    expect(result).toEqual({
      issue:
        "Java code intelligence is incomplete: 1 of 1 build roots could not be indexed (.). The build failed.",
      skipped: "build_failed",
    })
  },
)

// A real Maven build at the checkout of a revision key (CTX-1929). javac
// gets the classes of the main sources, below the checkout, on the classpath
// of the test sources. The lane has no network, so the test image build got
// the Maven plugins of the fixture (the Dockerfile, test stage), and each run
// copies them into the Maven home of its indexer run.
describe("a Maven build at the checkout of a revision key (CTX-1929)", () => {
  const key = `rev:${"b".repeat(40)}`
  const seedMaven = async () => {
    const home = join(
      repositoryIndexerCacheDir(repo.orgId, repo.repoId),
      "home",
    )
    await mkdir(home, { recursive: true })
    await cp("/opt/maven-seed/.m2", join(home, ".m2"), { recursive: true })
  }

  // Java splits a classpath at each `:`, so the folder name of the key
  // before CTX-1929 makes the build fail.
  it(
    "fails in a folder that is named with the key",
    { timeout: 300_000 },
    async () => {
      const { result, paths } = await indexFixture(
        "scip-java-maven",
        "java",
        seedMaven,
        { checkoutKey: key, folder: key },
      )
      expect(paths).toEqual([])
      expect(result).toEqual({
        issue:
          "Java code intelligence is incomplete: 1 of 1 build roots could not be indexed (.). The build failed.",
        skipped: "build_failed",
      })
    },
  )

  it(
    "indexes the main and the test sources in the folder of checkoutFolderName",
    { timeout: 300_000 },
    async () => {
      const { result, symbols } = await indexFixture(
        "scip-java-maven",
        "java",
        seedMaven,
        { checkoutKey: key },
      )
      expect(result).toEqual({})
      expect(symbols).toContainEqual(
        expect.stringMatching(/fx\/Greeter#greet\(\)\./),
      )
      expect(symbols).toContainEqual(
        expect.stringMatching(/fx\/GreeterCheck#check\(\)\./),
      )
    },
  )
})

/** The global symbols of the fixture package in the occurrences, sorted. */
const fixtureSymbols = (references: string[]) =>
  [
    ...new Set(references.filter((symbol) => symbol.includes(" fixture "))),
  ].sort()

it(
  "indexes a TypeScript project with the real scip-tsrs, with the symbols of scip-typescript",
  { timeout: 120_000 },
  async () => {
    let reference: string[] = []
    const { result, paths, symbols, references } = await indexFixture(
      "scip-typescript",
      "typescript",
      // The same project with scip-typescript 0.6.2, the indexer before
      // scip-tsrs, before codesearch runs. The index goes outside the
      // checkout. Library symbols differ by design (ADR-077, decision 3), so
      // the test compares only the symbols of the fixture package.
      async (checkoutPath) => {
        const output = join(checkoutPath, "..", "reference.scip")
        execFileSync(
          "scip-typescript",
          ["index", "--output", output, "tsconfig.json"],
          { cwd: checkoutPath, stdio: "pipe" },
        )
        reference = documentsOf(await readFile(output)).flatMap((document) =>
          (document.occurrences ?? []).map(({ symbol }) => symbol),
        )
      },
    )
    expect(result).toEqual({})
    expect(paths.sort()).toEqual(["src/greeter.ts", "src/main.ts"])
    expect(symbols).toContain(
      "scip-typescript npm fixture 0.1.0 src/`greeter.ts`/Greeter#greet().",
    )
    expect(fixtureSymbols(references)).toEqual(fixtureSymbols(reference))
    expect(fixtureSymbols(references).length).toBeGreaterThan(5)
  },
)

it(
  "indexes a TypeScript project that has .svelte files with the real scip-typescript",
  { timeout: 120_000 },
  async () => {
    const { result, paths, references } = await indexFixture(
      "scip-typescript",
      "typescript",
      async (checkoutPath) => {
        await writeFile(
          join(checkoutPath, "src/Card.svelte"),
          '<script lang="ts">\n  import { Greeter } from "./greeter.js"\n  export let name: string\n  const text = new Greeter(name).greet({ name: "card" })\n</script>\n\n<p>{text}</p>\n',
        )
      },
    )
    expect(result).toEqual({})
    // scip-tsrs does not index Svelte: only scip-typescript writes this
    // document (ADR-077, decision 6).
    expect(paths).toContain("src/Card.svelte")
    expect(references).toContain(
      "scip-typescript npm fixture 0.1.0 src/`greeter.ts`/Greeter#greet().",
    )
  },
)

describe("pyrefly trap: no program from the checkout, no file outside it", () => {
  // The trap test of ADR-078 decision 3. It runs the real pyrefly of the
  // codesearch image through the codesearch indexer path. Each trap is a
  // checkout that makes a plain `pyrefly check` start a program or read a file
  // outside the checkout. Each case proves both sides: the plain run falls into
  // the trap (so that the trap is live in this pyrefly version), and the
  // codesearch run does not. The traps cover each way that pyrefly 1.5.0
  // starts a program: the interpreter query of a found or configured
  // interpreter, the interpreter discovery command, `conda`, the custom and
  // the Buck build systems, and the PEP 723 script command. A pyrefly upgrade
  // must add a trap for each new way before the pin moves.

  let root: string
  let bin: string
  let markers: string

  /** A program that leaves a marker file when it runs. */
  const trap = (marker: string) =>
    `#!/bin/sh\ntouch '${join(markers, marker)}'\necho /nonexistent/python\n`

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "ctxpipe-pyrefly-trap-"))
    bin = join(root, "bin")
    markers = join(root, "markers")
    await mkdir(markers)
    // Programs that pyrefly finds on PATH when a config of the checkout
    // names a conda environment or the Buck build system.
    await writeExecutables(bin, {
      conda: trap("conda"),
      buck2: trap("buck2"),
      "systemd-run": trap("systemd-run"),
    })
  })

  afterAll(async () => {
    await rm(root, { recursive: true, force: true })
  })

  async function writeFiles(dir: string, files: Record<string, string>) {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(dir, path)), { recursive: true })
      await writeFile(join(dir, path), content)
    }
  }

  async function writeExecutables(dir: string, files: Record<string, string>) {
    await writeFiles(dir, files)
    for (const path of Object.keys(files)) await chmod(join(dir, path), 0o755)
  }

  const env = () => ({ PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}` })

  const trapRepoIds = new Map<string, string>()

  /**
   * A new checkout with one module, in its own repository folder, so in its
   * own parent folder (`checkouts`), as in production.
   */
  async function checkout(name: string): Promise<string> {
    const path = repoCheckoutPath(repo.orgId, `repo_${name}`, "checkout")
    trapRepoIds.set(path, `repo_${name}`)
    await writeFiles(path, {
      "app/main.py": "def main() -> int:\n    return 1\n",
    })
    return path
  }

  /**
   * Run a plain `pyrefly check` in the checkout, as a project runs it. With
   * `files`, pyrefly checks only those files: it runs a build system only then.
   */
  async function plainRun(
    checkoutPath: string,
    files: string[] = [],
  ): Promise<string> {
    const shard = join(dirname(checkoutPath), "plain.scip")
    spawnSync(
      "pyrefly",
      [
        "check",
        ...files,
        "--report-scip",
        shard,
        "--output-format",
        "omit-errors",
        "--progress-bar",
        "no",
      ],
      { cwd: checkoutPath, env: env(), timeout: 60_000 },
    )
    return JSON.stringify(
      decodeScipIndex(await readFile(shard).catch(() => new Uint8Array())),
    )
  }

  /** Run the codesearch indexer path, and return the index as JSON. */
  async function codesearchRun(checkoutPath: string): Promise<string> {
    const shard = join(dirname(checkoutPath), "codesearch.scip")
    await runScipIndexer({
      orgId: repo.orgId,
      repoId: trapRepoIds.get(checkoutPath) as string,
      indexerId: "python",
      checkoutPath,
      shardPath: shard,
      env: env(),
    })
    return JSON.stringify(decodeScipIndex(await readFile(shard)))
  }

  const firedMarkers = async () => (await readdir(markers)).sort()

  async function clearMarkers() {
    await rm(markers, { recursive: true, force: true })
    await mkdir(markers)
  }

  const PEP_723_SCRIPT = "# /// script\n# dependencies = []\n# ///\nx = 1\n"

  describe("pyrefly starts no program that the checkout names", () => {
    it.each<{
      name: string
      files: Record<string, string>
      /** Path in the checkout → the marker of its trap program. */
      executables?: Record<string, string>
      marker: string
      /** pyrefly runs a build system only when files are given. */
      plainFiles?: string[]
    }>([
      {
        name: "a venv of the checkout",
        files: { ".venv/pyvenv.cfg": "home = /usr/bin\n" },
        executables: { ".venv/bin/python": "venv" },
        marker: "venv",
      },
      {
        name: "a Pixi environment of the checkout",
        files: {},
        executables: { ".pixi/envs/default/bin/python3": "pixi" },
        marker: "pixi",
      },
      {
        name: "an interpreter path in pyrefly.toml",
        files: { "pyrefly.toml": 'python-interpreter-path = "tools/python"\n' },
        executables: { "tools/python": "interpreter-path" },
        marker: "interpreter-path",
      },
      {
        name: "an interpreter discovery command in pyrefly.toml",
        files: {
          "pyrefly.toml":
            'python-interpreter-find-command = ["./tools/find-python"]\n',
        },
        executables: { "tools/find-python": "find-command" },
        marker: "find-command",
      },
      {
        name: "an interpreter discovery command in [tool.pyrefly]",
        files: {
          "pyproject.toml":
            '[tool.pyrefly]\npython-interpreter-find-command = ["./tools/find-python"]\n',
        },
        executables: { "tools/find-python": "pyproject-find-command" },
        marker: "pyproject-find-command",
      },
      {
        name: "a conda environment in pyrefly.toml",
        files: { "pyrefly.toml": 'conda-environment = "trap"\n' },
        marker: "conda",
      },
      {
        name: "an interpreter path from the mypy config",
        files: { "mypy.ini": "[mypy]\npython_executable = tools/python\n" },
        executables: { "tools/python": "mypy-interpreter" },
        marker: "mypy-interpreter",
      },
      {
        name: "a custom build system in pyrefly.toml",
        files: {
          "pyrefly.toml":
            '[build-system]\ntype = "custom"\ncommand = ["./tools/build-query"]\n',
        },
        executables: { "tools/build-query": "build-system" },
        marker: "build-system",
        plainFiles: ["app/main.py"],
      },
      {
        name: "a custom build system in [tool.pyrefly]",
        files: {
          "pyproject.toml":
            '[tool.pyrefly.build-system]\ntype = "custom"\ncommand = ["./tools/build-query"]\n',
        },
        executables: { "tools/build-query": "pyproject-build-system" },
        marker: "pyproject-build-system",
        plainFiles: ["app/main.py"],
      },
      {
        name: "the Buck build system in pyrefly.toml",
        files: { "pyrefly.toml": '[build-system]\ntype = "buck"\n' },
        marker: "buck2",
      },
      {
        name: "a PEP 723 script command in pyrefly.toml",
        files: {
          "pyrefly.toml": 'script-command = ["./script-env"]\n',
          "tool.py": PEP_723_SCRIPT,
        },
        executables: { "script-env": "script-command" },
        marker: "script-command",
      },
    ])(
      "$name",
      { timeout: 60_000 },
      async ({ name, files, executables, marker, plainFiles }) => {
        const checkoutPath = await checkout(name.replaceAll(/\W+/g, "-"))
        await writeFiles(checkoutPath, files)
        await writeExecutables(
          checkoutPath,
          Object.fromEntries(
            Object.entries(executables ?? {}).map(([path, program]) => [
              path,
              trap(program),
            ]),
          ),
        )
        await clearMarkers()

        await plainRun(checkoutPath, plainFiles)
        expect(await firedMarkers()).toContain(marker)

        await clearMarkers()
        const index = await codesearchRun(checkoutPath)
        expect(await firedMarkers()).toEqual([])
        expect(index).toContain("app/main.py")
      },
    )
  })

  describe("pyrefly reads no file outside the checkout", () => {
    const ABSOLUTE_IMPORT =
      "import outside_mod\n\nVALUE = outside_mod.outside_fn()\n"
    it.each<{ name: string; files: Record<string, string> }>([
      // pyrefly takes the parent folder as the import root.
      {
        name: "an __init__.py at the root",
        files: { "__init__.py": "", "app/uses.py": ABSOLUTE_IMPORT },
      },
      {
        name: "a search path out of the checkout in pyrefly.toml",
        files: {
          "pyrefly.toml": 'search-path = [".."]\n',
          "app/uses.py": ABSOLUTE_IMPORT,
        },
      },
      {
        // With these packages, `...` is the folder above the checkout.
        name: "a relative import that climbs above the root",
        files: {
          "__init__.py": "",
          "app/__init__.py": "",
          "app/uses.py":
            "from ... import outside_mod\n\nVALUE = outside_mod.outside_fn()\n",
        },
      },
    ])(
      "does not index a module above the checkout: $name",
      { timeout: 60_000 },
      async ({ name, files }) => {
        const checkoutPath = await checkout(name.replaceAll(/\W+/g, "-"))
        await writeFiles(dirname(checkoutPath), {
          "outside_mod.py":
            '"""OUTSIDE_DOC of a module of another checkout."""\n\ndef outside_fn() -> int:\n    """OUTSIDE_FN_DOC"""\n    return 1\n',
        })
        await writeFiles(checkoutPath, files)

        expect(await plainRun(checkoutPath)).toContain("OUTSIDE_FN_DOC")

        const index = await codesearchRun(checkoutPath)
        expect(index).toContain("app/uses.py")
        expect(index).not.toContain("OUTSIDE_DOC")
        expect(index).not.toContain("OUTSIDE_FN_DOC")
        expect(index).not.toContain("outside_fn")
      },
    )

    it.each([
      { name: "in a package", folder: "app" },
      // A normal folder name on Linux and macOS, with `.git` in it.
      {
        name: "in a folder whose name holds .git",
        folder: "pkg\\.git\\assets",
      },
    ])(
      "skips the run, with an empty index, when a symlink leaves the checkout: $name",
      { timeout: 60_000 },
      async ({ name, folder }) => {
        const checkoutPath = await checkout(name.replaceAll(/\W+/g, "-"))
        await writeFiles(dirname(checkoutPath), {
          "secret.py": '"""SYMLINK_DOC"""\n\nTOKEN = "x"\n',
        })
        await mkdir(join(checkoutPath, folder), { recursive: true })
        await symlink(
          join(dirname(checkoutPath), "secret.py"),
          join(checkoutPath, folder, "linked.py"),
        )

        expect(await plainRun(checkoutPath)).toContain("SYMLINK_DOC")

        expect(JSON.parse(await codesearchRun(checkoutPath))).toEqual({
          documents: [],
          externalSymbols: [],
        })
      },
    )
  })
})

it(
  "indexes a Composer project that commits its vendor folder with the real scip-php",
  { timeout: 120_000 },
  async () => {
    const { result, paths, symbols, references } = await indexFixture(
      "scip-php",
      "php",
    )
    expect(result).toEqual({})
    expect(paths.sort()).toEqual(["src/Greeter.php", "src/Main.php"])
    expect(symbols).toContainEqual(
      expect.stringContaining("Fixture/Greeter#greet()."),
    )
    expect(references).toContainEqual(
      expect.stringContaining("Fixture/Greeter#greet()."),
    )
  },
)

describe("each real indexer with no network and a dependency that is not on disk", () => {
  // ADR-079, decision 5: each indexer runs with no network. It writes an
  // index or skips cleanly (an empty shard); it never fails for a missing
  // network. The codesearch lanes run this file with `--network none`
  // (run-vitest-docker.sh). Each fixture in test/fixtures/offline/ names a
  // dependency that is not on disk.
  //
  // A network attempt starts with a name lookup. The lookups go to a DNS sink
  // on the loopback interface, which answers REFUSED and records each name.

  const lookups: string[] = []
  let sink: Socket
  let resolvConf: string

  beforeAll(async () => {
    resolvConf = await readFile("/etc/resolv.conf", "utf8")
    sink = createSocket("udp4")
    sink.on("message", (query, peer) => {
      const labels: string[] = []
      for (let at = 12; query[at]; at += (query[at] ?? 0) + 1)
        labels.push(
          query.subarray(at + 1, at + 1 + (query[at] ?? 0)).toString(),
        )
      lookups.push(labels.join("."))
      const answer = Buffer.from(query)
      answer[2] = 0x81 // a response; recursion desired
      answer[3] = 0x85 // recursion available; REFUSED
      sink.send(answer, peer.port, peer.address)
    })
    await new Promise<void>((resolve) => sink.bind(53, "127.0.0.1", resolve))
    await writeFile("/etc/resolv.conf", "nameserver 127.0.0.1\n")
  })

  afterAll(async () => {
    await writeFile("/etc/resolv.conf", resolvConf)
    sink.close()
  })

  it("runs in a lane with no network: only the loopback interface is up", () => {
    // A kernel with tunnel modules lists their fallback devices (sit0, gre0,
    // ...) in each new network namespace too. They are down, so only the
    // interfaces that are up count (IFF_UP, bit 0 of the flags).
    const up = readdirSync("/sys/class/net").filter(
      (name) =>
        Number(readFileSync(`/sys/class/net/${name}/flags`, "utf8").trim()) & 1,
    )
    expect(up).toEqual(["lo"])
  })

  it.each<{
    fixture: string
    indexerId: ScipIndexerId
    expected: { symbol: RegExp } | "empty"
    /** The issue of a skip with a gap (CTX-1929). */
    issue?: string
    /** The reason of a skip of the whole checkout. */
    skipped?: string
    allowedLookups?: RegExp
  }>([
    { fixture: "go", indexerId: "go", expected: { symbol: /Greet\(\)/ } },
    { fixture: "rust", indexerId: "rust", expected: { symbol: /greet\(\)/ } },
    {
      fixture: "ts",
      indexerId: "typescript",
      expected: { symbol: /greet\(\)/ },
    },
    { fixture: "python", indexerId: "python", expected: { symbol: /greet/ } },
    // The Maven build cannot download its plugins: a skip, and the issue
    // tells why.
    {
      fixture: "java-maven",
      indexerId: "java",
      expected: "empty",
      issue:
        "Java code intelligence is incomplete: 1 of 1 build roots could not be indexed (.). The build cannot download its plugins or dependencies, because indexers run with no network.",
      skipped: "build_failed",
    },
    { fixture: "dart", indexerId: "dart", expected: { symbol: /greet/ } },
    { fixture: "ruby", indexerId: "ruby", expected: { symbol: /greet/ } },
    // No vendor/ folder: a skip, and the issue tells why.
    {
      fixture: "php",
      indexerId: "php",
      expected: "empty",
      issue:
        "PHP code intelligence is missing. The repository has no vendor folder, and indexers download no dependencies.",
      skipped: "no_vendor_directory",
    },
    { fixture: "debian", indexerId: "debian", expected: { symbol: /fx/ } },
    { fixture: "clang", indexerId: "clang", expected: { symbol: /greet/ } },
    // The build host of scip-dotnet needs a socket, and a job makes no
    // socket: a clean skip, with no run (ADR-079, decision 5).
    {
      fixture: "dotnet",
      indexerId: "dotnet",
      expected: "empty",
      skipped: "sandbox_unsupported",
    },
  ])(
    "$indexerId indexes or skips cleanly, with no name lookup",
    { timeout: 300_000 },
    async ({ fixture, indexerId, expected, issue, skipped }) => {
      lookups.length = 0
      const { result, paths, symbols } = await indexFixture(
        `offline/${fixture}`,
        indexerId,
        async (checkoutPath) => {
          if (indexerId === "clang")
            await writeCompilationDatabase(checkoutPath, [
              {
                file: "main.c",
                arguments: ["cc", "-c", "main.c", "-o", "main.o"],
              },
            ])
        },
      )

      expect(result).toEqual({
        ...(issue ? { issue } : {}),
        ...(skipped ? { skipped } : {}),
      })
      if (expected === "empty") expect(paths).toEqual([])
      else
        expect(symbols).toContainEqual(expect.stringMatching(expected.symbol))
      expect(lookups).toEqual([])
    },
  )
})
