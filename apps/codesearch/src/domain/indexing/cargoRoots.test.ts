import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { findCargoRoots } from "./cargoRoots.js"

const temporaryDirectories: string[] = []

function checkout(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "cargo-roots-"))
  temporaryDirectories.push(root)
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  return root
}

afterEach(() => {
  for (const path of temporaryDirectories.splice(0)) {
    rmSync(path, { recursive: true, force: true })
  }
})

const crate = (name: string) =>
  `[package]\nname = "${name}"\nversion = "0.1.0"\n`

describe("findCargoRoots", () => {
  it("gives only the root workspace when it contains every crate", async () => {
    const root = checkout({
      "Cargo.toml": '[workspace]\nmembers = ["crates/*", "tools/cli"]\n',
      "crates/core/Cargo.toml": crate("core"),
      "crates/util/Cargo.toml": crate("util"),
      "tools/cli/Cargo.toml": crate("cli"),
    })

    expect(await findCargoRoots(root)).toEqual({ roots: [""], unreadable: [] })
  })

  it("gives each crate when no workspace contains it", async () => {
    const root = checkout({
      "README.md": "no root manifest",
      "server/Cargo.toml": crate("server"),
      "clients/rust/Cargo.toml": crate("client"),
      "clients/rust/examples/demo/Cargo.toml": crate("demo"),
    })

    expect((await findCargoRoots(root)).roots).toEqual([
      "clients/rust",
      "clients/rust/examples/demo",
      "server",
    ])
  })

  it("gives a crate that the workspace above it excludes, and not one that it does not list", async () => {
    const root = checkout({
      "Cargo.toml":
        '[package]\nname = "app"\nversion = "0.1.0"\n\n[workspace]\nmembers = ["crates/[!f]*", "crates/fuzz/kept"]\nexclude = ["crates/fuzz/", "crates/fuzz-*"]\n',
      "crates/core/Cargo.toml": crate("core"),
      // A path dependency is a member, but `members` does not list it.
      "crates/nested/deep/Cargo.toml": crate("deep"),
      "crates/fuzz/Cargo.toml": crate("fuzz"),
      "crates/fuzz/targets/one/Cargo.toml": crate("fuzz-one"),
      // A `members` path that contains a package wins over `exclude`, as in
      // Cargo; a glob in `exclude` excludes nothing.
      "crates/fuzz/kept/Cargo.toml": crate("kept"),
      "crates/fuzz/kept/sub/Cargo.toml": crate("kept-sub"),
      "crates/fuzz-like/Cargo.toml": crate("fuzz-like"),
    })

    expect((await findCargoRoots(root)).roots).toEqual([
      "",
      "crates/fuzz",
      "crates/fuzz/targets/one",
    ])
  })

  it("gives a nested workspace as a root of its own", async () => {
    const root = checkout({
      "Cargo.toml": '[workspace]\nmembers = ["./lib/"]\n',
      "lib/Cargo.toml": crate("lib"),
      "turbopack/Cargo.toml": '[workspace]\nmembers = ["crates/*"]\n',
      "turbopack/crates/tasks/Cargo.toml": crate("tasks"),
    })

    expect((await findCargoRoots(root)).roots).toEqual(["", "turbopack"])
  })

  it("gives a package that a nested workspace excludes to the workspace above, as Cargo does", async () => {
    // Cargo goes on past a workspace that excludes the package, and the outer
    // workspace owns it: alone, the package cannot load.
    const root = checkout({
      "Cargo.toml": '[workspace]\nmembers = ["lib"]\n',
      "lib/Cargo.toml": crate("lib"),
      "tools/Cargo.toml": '[workspace]\nexclude = ["standalone"]\n',
      "tools/standalone/Cargo.toml": crate("standalone"),
    })

    expect((await findCargoRoots(root)).roots).toEqual(["", "tools"])
  })

  it("reads `.` in `exclude` as the whole workspace folder, as Cargo does", async () => {
    const root = checkout({
      "Cargo.toml": '[workspace]\nmembers = ["app"]\nexclude = ["."]\n',
      "app/Cargo.toml": crate("app"),
      "other/Cargo.toml": crate("other"),
    })

    expect((await findCargoRoots(root)).roots).toEqual(["", "other"])
  })

  it("skips build output, vendored crates and hidden folders, and gives the manifests that do not parse", async () => {
    const root = checkout({
      "app/Cargo.toml": crate("app"),
      "app/target/package/app-0.1.0/Cargo.toml": crate("app"),
      "vendor/dep/Cargo.toml": crate("dep"),
      "node_modules/pkg/native/Cargo.toml": crate("native"),
      ".cargo/registry/dep/Cargo.toml": crate("dep"),
      "broken/Cargo.toml": "[package\nname = ",
      "odd/Cargo.toml": "[workspace]\nmembers = 3\n",
      "ws/Cargo.toml": '[workspace]\nmembers = ["*"]\n',
      "ws/template/Cargo.toml": "[package\n",
    })

    expect(await findCargoRoots(root)).toEqual({
      roots: ["app", "ws"],
      unreadable: ["broken", "odd"],
    })
  })
})
