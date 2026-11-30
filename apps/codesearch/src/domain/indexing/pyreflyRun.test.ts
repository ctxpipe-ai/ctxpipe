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
