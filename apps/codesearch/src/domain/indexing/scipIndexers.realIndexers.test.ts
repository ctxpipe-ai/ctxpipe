import { execFileSync } from "node:child_process"
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { expect, it } from "vitest"

import { decodeScipIndex } from "../graph/scipProto.js"
import type { ScipIndexerId } from "./detectLanguages.js"
import { runScipIndexer } from "./scipIndexers.js"

// These tests run the real scip-clang, scip-ruby, scip-tsrs, scip-typescript
// and rust-analyzer of the codesearch image (release-assets.txt pins
// scip-clang, scip-ruby and scip-tsrs for amd64 and arm64). The image has the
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

async function indexFixture(
  fixture: string,
  indexerId: ScipIndexerId,
  prepare: (checkoutPath: string) => Promise<void> = async () => {},
  /** Runs in the checkout after codesearch, before the cleanup. */
  compare?: (checkoutPath: string) => Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), "ctxpipe-real-scip-"))
  try {
    const checkoutPath = join(directory, "checkout")
    await cp(
      fileURLToPath(
        new URL(`../../../test/fixtures/${fixture}/`, import.meta.url),
      ),
      checkoutPath,
      { recursive: true },
    )
    await prepare(checkoutPath)
    const shardPath = join(directory, `${indexerId}.scip`)
    const result = await runScipIndexer({ indexerId, checkoutPath, shardPath })
    const documents = documentsOf(await readFile(shardPath))
    await compare?.(checkoutPath)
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
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

it(
  "indexes a C++ project with the real scip-clang",
  { timeout: 60_000 },
  async () => {
    const { paths, symbols } = await indexFixture(
      "scip-cpp",
      "clang",
      // A compilation database needs absolute paths, so the test writes it
      // for the temporary checkout.
      async (checkoutPath) => {
        const command = (file: string) => ({
          directory: checkoutPath,
          file,
          arguments: ["clang++", "-std=c++17", "-c", file, "-o", "/dev/null"],
        })
        await writeFile(
          join(checkoutPath, "compile_commands.json"),
          JSON.stringify([command("src/greeter.cpp"), command("src/main.cpp")]),
        )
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
  // The fixture's toolchain and Cargo config files name a toolchain and
  // programs that the run must not use.
  "indexes each Cargo workspace root with the toolchain of the image and runs no repository program",
  { timeout: 120_000 },
  async () => {
    const { result, checkoutFiles, paths, symbols, references } =
      await indexFixture("scip-rust", "rust")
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
      async () => {},
      // The same project with scip-typescript 0.6.2, the indexer before
      // scip-tsrs. Library symbols differ by design (ADR-077, decision 3),
      // so the test compares only the symbols of the fixture package.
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
