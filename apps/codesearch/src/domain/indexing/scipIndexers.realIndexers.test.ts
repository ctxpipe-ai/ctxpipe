import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { expect, it } from "vitest"

import { decodeScipIndex } from "../graph/scipProto.js"
import type { ScipIndexerId } from "./detectLanguages.js"
import { PYREFLY_PYTHON_VERSION } from "./pyreflyRun.js"
import { runScipIndexer } from "./scipIndexers.js"

// These tests run the real scip-clang, scip-ruby and pyrefly of the codesearch
// image (release-assets.txt pins them for amd64 and arm64). The image has the
// platform of the Docker server: linux/arm64 in CI and on Apple silicon. A
// missing build for that platform, or a binary that needs a newer GLIBC than
// the image has, fails here.

type Document = {
  relativePath: string
  symbols?: { symbol: string }[]
  occurrences?: { symbol: string }[]
}

async function indexFixture(
  fixture: string,
  indexerId: ScipIndexerId,
  prepare: (checkoutPath: string) => Promise<void> = async () => {},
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
    await runScipIndexer({ indexerId, checkoutPath, shardPath })
    const documents = (decodeScipIndex(await readFile(shardPath)).documents ??
      []) as Document[]
    return {
      paths: documents.map((document) => document.relativePath),
      symbols: documents.flatMap((document) =>
        (document.symbols ?? []).map(({ symbol }) => symbol),
      ),
      occurrences: documents.flatMap((document) =>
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
  "indexes a Python package with the real pyrefly",
  { timeout: 60_000 },
  async () => {
    const { paths, symbols, occurrences } = await indexFixture(
      "scip-python",
      "python",
    )
    expect(paths).toEqual(
      expect.arrayContaining(["fixture/greeter.py", "fixture/main.py"]),
    )
    expect(symbols).toContain(
      "scip-python python fixture 0.1.0 `fixture.greeter`/Greeter#greet().",
    )
    expect(occurrences).toContain(
      `scip-python python python-stdlib ${PYREFLY_PYTHON_VERSION} builtins/str#`,
    )
  },
)

it(
  "gives a module of a src layout one name, its import name",
  { timeout: 60_000 },
  async () => {
    const { paths, symbols, occurrences } = await indexFixture(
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
    expect(occurrences.filter((symbol) => symbol === greet).length).toBe(2)
    expect(occurrences.filter((symbol) => symbol.includes("`src."))).toEqual([])
  },
)

it(
  "gives a module of a repository with several packages one name",
  { timeout: 60_000 },
  async () => {
    const { paths, symbols, occurrences } = await indexFixture(
      "scip-python-multi",
      "python",
    )
    expect(paths).toEqual(
      expect.arrayContaining(["bots/bots/lib.py", "api/api/client.py"]),
    )
    // The definition in bots/ and the import from api/ have one symbol.
    const helper = "scip-python python . . `bots.lib`/helper()."
    expect(symbols).toContain(helper)
    expect(occurrences.filter((symbol) => symbol === helper).length).toBe(3)
    expect(
      occurrences.filter((symbol) => symbol.includes("`bots.bots.")),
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
