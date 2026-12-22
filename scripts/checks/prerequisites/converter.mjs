import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { hostname, tmpdir } from "node:os"
import { basename, join } from "node:path"

import { quiet, root, serve, step } from "./shared.mjs"

const folder = join(root, "apps/backend/converter")

/**
 * Whether a run needs the converter in a Linux container. The runner of the
 * checks (run.mjs sets CTXPIPE_CHECK_RUN for this process) stores a pass that
 * also counts in CI, and CI runs the converter on Linux arm64. So on another
 * host the checks run that converter, not the one of the host. A test that a
 * person runs by hand uses the build of the host.
 */
export const needsContainer = (
  env = process.env,
  platform = `${process.platform}/${process.arch}`,
) => env.CTXPIPE_CHECK_RUN === "1" && platform !== "linux/arm64"

/** A hash of each file of the converter, without the output of Cargo. */
export function sourceHash(directory = folder) {
  const hash = createHash("sha256")
  const files = readdirSync(directory, { withFileTypes: true })
    .filter(({ name }) => name !== "target")
    .flatMap((entry) =>
      entry.isDirectory()
        ? readdirSync(join(directory, entry.name), {
            recursive: true,
            withFileTypes: true,
          })
            .filter((file) => file.isFile())
            .map((file) => join(file.parentPath, file.name))
        : [join(directory, entry.name)],
    )
  for (const file of files.sort()) {
    const bytes = readFileSync(file)
    hash.update(`${file.slice(directory.length)}\0${bytes.length}\0`)
    hash.update(bytes)
  }
  return hash.digest("hex").slice(0, 16)
}

const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`

// Starts the converter of this checkout in a container, and writes a script
// that runs it there. The backend starts the script (CTXPIPE_CONVERT,
// converterBinary() in convert-file.ts). The container is warm: a start in it
// takes about 60 ms, a container for each start about 200 ms.
async function startContainer() {
  const fix =
    "On this host, the checks run the file converter in a Linux arm64 container, as CI does. Start Docker (arm64)."
  const server = quiet(
    "docker",
    ["version", "--format", "{{.Server.Os}}/{{.Server.Arch}}"],
    fix,
  )
  if (server !== "linux/arm64")
    throw new Error(`The Docker server is ${server}, not linux/arm64. ${fix}`)
  // The tag names the sources, so a container never runs an old converter,
  // and two checkouts do not use the image of each other.
  const tag = `ctxpipe-converter-checks:${sourceHash()}`
  const image = () =>
    quiet("docker", ["image", "inspect", "--format", "{{.Id}}", tag], fix)
  try {
    image()
  } catch {
    step(
      "docker",
      [
        "build",
        "--load",
        "--platform",
        "linux/arm64",
        "-t",
        tag,
        "-f",
        join(folder, "Dockerfile.checks"),
        folder,
      ],
      "Fix the converter build (apps/backend/converter/Dockerfile.checks).",
    )
  }
  // The script has a folder of its own for each run, and its random name is
  // also the name of the container: several runs can work at the same time.
  const scripts = mkdtempSync(join(tmpdir(), "ctxpipe-test-converter-"))
  const name = basename(scripts)
  // The one folder that the container shares with the host, at the same path:
  // a test that reads what the converter wrote puts it there
  // (CTXPIPE_CONVERT_TMP). It is in the checkout, because Colima shares the
  // home folder, but not the temporary folder of the host. The script is not
  // in it, so the container cannot change the script.
  const shared = join(root, ".ci-results", name)
  mkdirSync(shared, { recursive: true })
  process.on("exit", () => {
    for (const path of [scripts, shared])
      rmSync(path, { recursive: true, force: true })
  })
  // The container sees no other folder of the host: the converter reads stdin
  // and writes stdout. Its other writable folders are its own: the scrubber
  // keeps its compiled rules in the temporary folder that the backend names.
  // `cat` ends when this process ends, for any reason, because its stdin
  // ends. Then Docker removes the container. While it runs, the disk cleanup
  // of another run cannot remove the image.
  const container = spawn(
    "docker",
    [
      "run",
      "--rm",
      "--interactive",
      "--pull",
      "never",
      "--name",
      name,
      "--label",
      `ai.ctxpipe.test=${process.env.CTXPIPE_TEST_OWNER || `${hostname()}/${process.pid}`}`,
      // The CPUs of the CI runner (`CPUs: 4` in the log of a test shard). The
      // converter starts a thread for each CPU
      // that it sees, and with glibc the threads of 16 CPUs do not fit in its
      // memory limit: each PDF then fails. A CPU quota (`--cpus`) does not
      // change what it sees.
      "--cpuset-cpus",
      "0-3",
      "--network",
      "none",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--user",
      "65534:65534",
      ...["/tmp", "/var/folders"].flatMap((path) => [
        "--tmpfs",
        `${path}:mode=1777`,
      ]),
      "--volume",
      `${shared}:${shared}`,
      tag,
      "sh",
      "-c",
      "echo ready && exec cat",
    ],
    { stdio: ["pipe", "pipe", 2] },
  )
  await new Promise((resolve, reject) => {
    container.stdout.once("data", resolve)
    container.once("error", reject)
    container.once("close", (code) =>
      reject(
        new Error(
          `The container of the converter ended (exit ${code}). ${fix}`,
        ),
      ),
    )
  })
  // The backend starts the converter with no environment, so the script names
  // the program and the address of Docker.
  const docker = quiet("/bin/sh", ["-c", "command -v docker"], fix)
  const address = quiet(
    "docker",
    ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
    fix,
  )
  const script = join(scripts, "ctxpipe-convert")
  writeFileSync(
    script,
    `#!/bin/sh
DOCKER_HOST=${quote(address)} exec ${quote(docker)} exec --interactive ${name} ctxpipe-convert "$@"
`,
  )
  chmodSync(script, 0o555)
  process.env.CTXPIPE_CONVERT = script
  process.env.CTXPIPE_CONVERT_TMP = shared
}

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
// The runner on a host that is not Linux arm64 starts the converter in a
// container instead (`needsContainer`), and never uses the build of the host.
await serve(import.meta.url, async () => {
  if (needsContainer()) {
    await startContainer()
    process.env.SKIP_CONVERTER_BUILD = "1"
  } else if (process.env.SKIP_CONVERTER_BUILD !== "1") {
    step(
      "cargo",
      ["build", "--release", "--locked"],
      "Install rustup (rustup.rs) and fix the converter build.",
      // rustup reads rust-toolchain.toml from the working directory, so
      // Cargo runs in the converter folder: it builds with the Rust of the
      // worker image (the pin), not the Rust of the host.
      folder,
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
    process.env.CTXPIPE_CONVERT ||
      join(folder, "target/release/ctxpipe-convert"),
    ["--version"],
    "Build the converter: pnpm checks:prepare converter, with SKIP_CONVERTER_BUILD unset.",
    // No environment, as for each conversion: the binary links the
    // crates, so it gets no key.
    {},
  )
})
