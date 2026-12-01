import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, expect, it } from "vitest"

import { findGoRuns } from "./goModules.js"

const checkouts: string[] = []

afterEach(async () => {
  await Promise.all(
    checkouts.splice(0).map((path) => rm(path, { recursive: true })),
  )
})

async function checkout(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "ctxpipe-go-modules-"))
  checkouts.push(root)
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), content)
  }
  return root
}

const goMod = (path: string) => `module example.com/${path}\n\ngo 1.22\n`

it("gives each module of a go.work a run from the go.work folder", async () => {
  const root = await checkout({
    "go.work": [
      "go 1.22",
      "",
      "// The modules of the workspace.",
      "use (",
      "\t.",
      "\t./app // the app",
      '\t"lib"',
      ")",
      "",
      "use ./tools",
      "",
    ].join("\n"),
    "go.mod": goMod("root"),
    "app/go.mod": goMod("app"),
    "lib/go.mod": goMod("lib"),
    "tools/go.mod": goMod("tools"),
  })

  expect(await findGoRuns(root)).toEqual([
    { module: "", workspace: "" },
    { module: "app", workspace: "" },
    { module: "lib", workspace: "" },
    { module: "tools", workspace: "" },
  ])
})

it("gives each go.mod that no go.work lists a run of its own", async () => {
  const root = await checkout({
    "go.mod": goMod("root"),
    "sub/go.mod": goMod("sub"),
    "sub/deeper/go.mod": goMod("deeper"),
    "services/api/go.work": "go 1.22\n\nuse ./server\n",
    "services/api/server/go.mod": goMod("server"),
    "services/api/extra/go.mod": goMod("extra"),
  })

  expect(await findGoRuns(root)).toEqual([
    { module: "" },
    { module: "services/api/extra" },
    { module: "services/api/server", workspace: "services/api" },
    { module: "sub" },
    { module: "sub/deeper" },
  ])
})

it("skips the folders that the Go tool ignores, and modules outside the checkout", async () => {
  const root = await checkout({
    "go.work": "go 1.22\n\nuse (\n\t./app\n\t../outside\n)\n",
    "app/go.mod": goMod("app"),
    "app/vendor/example.com/dep/go.mod": goMod("dep"),
    "app/testdata/fixture/go.mod": goMod("fixture"),
    ".github/tools/go.mod": goMod("tools"),
    "app/internal/_mock/go.mod": goMod("mock"),
  })

  expect(await findGoRuns(root)).toEqual([{ module: "app", workspace: "" }])
})

it("reads a quoted use path with Go string escapes", async () => {
  const root = await checkout({
    "go.work":
      'go 1.22\n\nuse (\n\t"./app\\u002dv2"\n\t"./lib\\x2dx"\n\t`./raw\\n`\n)\n',
    "app-v2/go.mod": goMod("app"),
    "lib-x/go.mod": goMod("lib"),
    "raw\\n/go.mod": goMod("raw"),
  })

  expect(await findGoRuns(root)).toEqual([
    { module: "app-v2", workspace: "" },
    { module: "lib-x", workspace: "" },
    { module: "raw\\n", workspace: "" },
  ])
})

it("reads a quoted use path that holds // as a path, not as a comment", async () => {
  const root = await checkout({
    "go.work":
      'go 1.22\n\nuse "./a//b" // the a module\nuse (\n\t"./c" // the c module\n)\n',
    "a/b/go.mod": goMod("ab"),
    "c/go.mod": goMod("c"),
  })

  expect(await findGoRuns(root)).toEqual([
    { module: "a/b", workspace: "" },
    { module: "c", workspace: "" },
  ])
})

it("reads a use path with a trailing slash, and gives an absolute use path no run", async () => {
  const root = await checkout({
    "go.work": "go 1.22\n\nuse (\n\t./app/\n\t/abs/lib\n)\n",
    "app/go.mod": goMod("app"),
    "abs/lib/go.mod": goMod("lib"),
  })

  expect(await findGoRuns(root)).toEqual([
    { module: "abs/lib" },
    { module: "app", workspace: "" },
  ])
})

it("finds no run in a checkout without go.mod or go.work", async () => {
  const root = await checkout({ "main.go": "package main\n" })

  expect(await findGoRuns(root)).toEqual([])
})
