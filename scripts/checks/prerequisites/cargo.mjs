import { existsSync } from "node:fs"
import { join } from "node:path"

import { cargoPackages } from "../projects.mjs"
import { declared, quiet, root, serve } from "./shared.mjs"

// The Rust of each Cargo package under packages/ (the cargo checks,
// ADR-077): the pin of its rust-toolchain.toml with rustfmt and clippy. It
// installs nothing.
await serve(import.meta.url, () => {
  const installed = quiet(
    "rustup",
    ["toolchain", "list"],
    "Install rustup (rustup.rs).",
  )
  // Each Cargo package has a cargo check (projects.mjs), so each one must
  // have a toolchain pin.
  for (const directory of cargoPackages()) {
    if (!existsSync(join(root, directory, "rust-toolchain.toml")))
      throw new Error(`${directory} has no rust-toolchain.toml.`)
    const channel = declared(
      `${directory}/rust-toolchain.toml`,
      /channel = "([^"]+)"/,
    )
    const install = `Run: rustup toolchain install ${channel} --component rustfmt,clippy`
    if (!installed.split("\n").some((line) => line.startsWith(`${channel}-`)))
      throw new Error(
        `Rust ${channel} (${directory}) is not installed. ${install}`,
      )
    const components = quiet(
      "rustup",
      ["component", "list", "--installed", "--toolchain", channel],
      install,
    )
    for (const component of ["rustfmt", "clippy"])
      if (
        !components.split("\n").some((line) => line.startsWith(`${component}-`))
      )
        throw new Error(`Rust ${channel} has no ${component}. ${install}`)
  }
})
