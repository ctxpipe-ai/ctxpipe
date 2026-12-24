import { join } from "node:path"

import { quiet, root, serve, step } from "./shared.mjs"

// The file converter of the knowledge plane (apps/backend/converter): the
// backend tests run the real CLI. The global setup of the backend Vitest
// config runs this before any test file, so no test waits for a build.
// Cargo reuses an earlier build, but each `cargo build` removes the binary
// and copies it again. Thus the runner of the checks builds it once, before
// the shards of a lane start, and sets SKIP_CONVERTER_BUILD=1 for them: a
// build of one shard must not remove the binary that another one starts. A
// second run in the same checkout can still do that.
// CI restores or builds it in a job step and sets SKIP_CONVERTER_BUILD=1, as
// for the Storybook build.
await serve(import.meta.url, () => {
  if (process.env.SKIP_CONVERTER_BUILD !== "1") {
    step(
      "cargo",
      ["build", "--release", "--locked"],
      "Install rustup (rustup.rs) and fix the converter build.",
      // rustup reads rust-toolchain.toml from the working directory, so
      // Cargo runs in the converter folder: it builds with the Rust of the
      // worker image (the pin), not the Rust of the host.
      join(root, "apps/backend/converter"),
      // Only what Cargo needs: the build scripts of the crates get no
      // key of the environment. No RUSTUP_TOOLCHAIN: it would replace the
      // pin.
      Object.fromEntries(
        ["PATH", "HOME", "CARGO_HOME", "RUSTUP_HOME"]
          .filter((name) => process.env[name])
          .map((name) => [name, process.env[name]]),
      ),
    )
    process.env.SKIP_CONVERTER_BUILD = "1"
  }
  quiet(
    join(root, "apps/backend/converter/target/release/ctxpipe-convert"),
    ["--version"],
    "Build the converter: pnpm checks:prepare converter, with SKIP_CONVERTER_BUILD unset.",
    // No environment, as for each conversion: the binary links the
    // crates, so it gets no key.
    {},
  )
})
