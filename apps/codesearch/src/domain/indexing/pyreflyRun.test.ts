import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, it } from "vitest"

import { preparePyreflyRun } from "./pyreflyRun.js"

let directory: string
let checkout: string

beforeEach(async () => {
  directory = await realpath(
    await mkdtemp(join(tmpdir(), "ctxpipe-pyrefly-run-")),
  )
  checkout = join(directory, "checkout")
  await mkdir(join(directory, "run"), { recursive: true })
  await mkdir(checkout)
})

afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

/** The `search-path` line of the run config that preparePyreflyRun writes. */
async function searchPath(): Promise<string | undefined> {
  const argv = await preparePyreflyRun({
    checkoutPath: checkout,
    shardPath: join(directory, "python.scip"),
    runDir: join(directory, "run"),
    threads: 1,
  })
  const config = await readFile(
    argv[argv.indexOf("--config") + 1] as string,
    "utf8",
  )
  return config.split("\n").find((line) => line.startsWith("search-path"))
}

it("searches only the checkout when it has no src directory", async () => {
  expect(await searchPath()).toBe(`search-path = ["${checkout}"]`)
})

it("searches <checkout>/src before the checkout, as pyright does", async () => {
  await mkdir(join(checkout, "src"))
  expect(await searchPath()).toBe(
    `search-path = ["${checkout}/src","${checkout}"]`,
  )
})

it.each(["__init__.py", "__init__.pyi"])(
  "does not search a src with an %s: it is a package named src",
  async (marker) => {
    await mkdir(join(checkout, "src"))
    await writeFile(join(checkout, "src", marker), "")
    expect(await searchPath()).toBe(`search-path = ["${checkout}"]`)
  },
)

it("does not search a src that is a symlink or a file", async () => {
  await mkdir(join(directory, "elsewhere"))
  await symlink(join(directory, "elsewhere"), join(checkout, "src"))
  expect(await searchPath()).toBe(`search-path = ["${checkout}"]`)
  await rm(join(checkout, "src"))
  await writeFile(join(checkout, "src"), "")
  expect(await searchPath()).toBe(`search-path = ["${checkout}"]`)
})

async function writeFiles(files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(checkout, path, ".."), { recursive: true })
    await writeFile(join(checkout, path), content)
  }
}

/** The search path, with each entry relative to the checkout. */
async function relativeSearchPath(): Promise<string[]> {
  const line = (await searchPath()) ?? ""
  return (JSON.parse(line.slice("search-path = ".length)) as string[]).map(
    (path) => (path === checkout ? "." : path.slice(checkout.length + 1)),
  )
}

it("searches each project folder and its src, deepest first, then the checkout", async () => {
  await writeFiles({
    // A repository with several packages, each in its own folder.
    "pkgs/alpha/setup.py": "",
    "pkgs/alpha/alpha/__init__.py": "",
    "beta/pyproject.toml": "",
    "beta/src/beta/__init__.py": "",
    "gamma/setup.cfg": "",
    "src/top/__init__.py": "",
  })
  expect(await relativeSearchPath()).toEqual([
    "beta/src",
    "pkgs/alpha",
    "beta",
    "gamma",
    "src",
    ".",
  ])
})

it("does not search a project folder that is a package", async () => {
  await writeFiles({
    "pkg/setup.py": "",
    "pkg/__init__.py": "",
    "stubs/pyproject.toml": "",
    "stubs/__init__.pyi": "",
  })
  expect(await relativeSearchPath()).toEqual(["."])
})

it("does not search a symlinked folder, an excluded folder, or below 4 levels", async () => {
  await mkdir(join(directory, "outside"))
  await writeFile(join(directory, "outside", "setup.py"), "")
  await writeFiles({
    "node_modules/x/setup.py": "",
    "venv/setup.py": "",
    "__pycache__/setup.py": "",
    ".hidden/setup.py": "",
    "a/b/c/d/setup.py": "",
    "a/b/c/d/e/setup.py": "",
  })
  await symlink(join(directory, "outside"), join(checkout, "linked"))
  await symlink(join(checkout, "a/b/c/d"), join(checkout, "alias"))
  expect(await relativeSearchPath()).toEqual(["a/b/c/d", "."])
})
