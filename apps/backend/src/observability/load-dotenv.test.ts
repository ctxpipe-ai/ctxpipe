import { spawnSync } from "node:child_process"
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

describe("load-dotenv", () => {
  // The loader reads the .env files of the backend folder that holds it, so
  // the test runs a copy of it in a folder of its own, with a .env.local
  // there. The working folder has no .env file, so Bun itself loads none.
  let root: string
  let cwd: string
  const probe = (flags: string[]) => {
    const env = { ...process.env }
    delete env.LOAD_DOTENV_PROBE
    return spawnSync(
      "bun",
      [...flags, join(root, "src/observability/probe.ts")],
      { cwd, env, encoding: "utf8" },
    ).stdout
  }

  beforeAll(() => {
    const backend = resolve(import.meta.dirname, "../..")
    root = mkdtempSync(join(tmpdir(), "load-dotenv-"))
    cwd = mkdtempSync(join(tmpdir(), "load-dotenv-cwd-"))
    const folder = join(root, "src", "observability")
    mkdirSync(folder, { recursive: true })
    copyFileSync(
      join(backend, "src/observability/load-dotenv.ts"),
      join(folder, "load-dotenv.ts"),
    )
    symlinkSync(join(backend, "node_modules"), join(root, "node_modules"))
    writeFileSync(join(root, ".env.local"), "LOAD_DOTENV_PROBE=from-the-file\n")
    writeFileSync(
      join(folder, "probe.ts"),
      'import "./load-dotenv.ts"\nprocess.stdout.write(process.env.LOAD_DOTENV_PROBE ?? "unset")\n',
    )
  })

  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  })

  it("reads the .env.local of the backend", () => {
    // dotenv also writes a line of its own to stdout.
    expect(probe([])).toMatch(/from-the-file$/)
  })

  it("reads no .env file when Bun runs with --no-env-file", () => {
    expect(probe(["--no-env-file"])).toBe("unset")
  })
})
