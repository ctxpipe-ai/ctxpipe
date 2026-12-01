import { spawnSync } from "node:child_process"
import {
  chmod,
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

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { decodeScipIndex } from "../graph/scipProto.js"
import { runScipIndexer } from "./scipIndexers.js"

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

/** A new checkout with one module, in its own parent folder. */
async function checkout(name: string): Promise<string> {
  const path = join(root, name, "checkout")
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
    { name: "in a folder whose name holds .git", folder: "pkg\\.git\\assets" },
  ])(
    "fails the run when a symlink leaves the checkout: $name",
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

      await expect(codesearchRun(checkoutPath)).rejects.toThrow(
        `symlinks to paths outside it (${folder}/linked.py)`,
      )
    },
  )
})
