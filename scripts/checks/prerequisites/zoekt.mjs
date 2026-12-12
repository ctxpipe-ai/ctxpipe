import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { delimiter, dirname, join } from "node:path"

import { root, serve, step } from "./shared.mjs"

// Whether each named program runs (`-h`) with the PATH of `env`.
const runs = (binaries, env) =>
  binaries.every((binary) => {
    try {
      execFileSync(binary, ["-h"], { stdio: "ignore", timeout: 10_000, env })
      return true
    } catch {
      return false
    }
  })

// The pinned zoekt (scripts/zoekt/go.mod and go.sum). When the PATH has no
// zoekt, it builds it once for each host into the cache
// `<cache>/zoekt/<hash>`, with a lock, so that parallel runs do not build it
// twice. The hash holds the pin, build.sh, the OS and the CPU architecture.
// It copies the build into `bin` (the .tools/bin of the checkout) and puts
// `bin` first on the PATH of `env`, so that the checks of this run find it.
// The copy is necessary: factory check puts .tools/bin first on PATH, and it
// reads the zoekt version for the keys of the checks from there.
export function ensureZoekt({
  bin = join(root, ".tools/bin"),
  cache = join(
    process.env.XDG_CACHE_HOME || join(homedir(), ".cache"),
    "ctxpipe",
  ),
  env = process.env,
  wait = 1_000,
} = {}) {
  const binaries = ["zoekt-index", "zoekt-webserver"]
  if (runs(binaries, env)) return
  const withBin = { ...env, PATH: `${bin}${delimiter}${env.PATH ?? ""}` }
  if (!runs(binaries, withBin)) {
    const pin = createHash("sha256")
    for (const file of ["go.mod", "go.sum", "build.sh"])
      pin.update(readFileSync(join(root, "scripts/zoekt", file)))
    pin.update(`${process.platform}/${process.arch}`)
    const built = join(cache, "zoekt", pin.digest("hex").slice(0, 16))
    const complete = () =>
      binaries.every((binary) => existsSync(join(built, binary)))
    const lock = `${built}.lock`
    mkdirSync(dirname(built), { recursive: true })
    while (!complete()) {
      try {
        mkdirSync(lock)
      } catch (error) {
        if (error.code !== "EEXIST") throw error
        // A lock of a build that ended without its release: its process
        // does not run, or it has no readable pid after 60 s. A lock that
        // goes away meanwhile is released: try again.
        let stale = false
        try {
          const pid = Number(readFileSync(join(lock, "pid"), "utf8"))
          try {
            process.kill(pid, 0)
          } catch (signal) {
            stale = signal.code === "ESRCH"
          }
        } catch {
          try {
            stale = Date.now() - statSync(lock).mtimeMs > 60_000
          } catch (gone) {
            if (gone.code !== "ENOENT") throw gone
            continue
          }
        }
        if (stale) rmSync(lock, { recursive: true, force: true })
        else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait)
        continue
      }
      try {
        writeFileSync(join(lock, "pid"), String(process.pid))
        if (complete()) break
        const temporary = `${built}.${process.pid}`
        rmSync(temporary, { recursive: true, force: true })
        step(
          "sh",
          [join(root, "scripts/zoekt/build.sh"), temporary],
          "Install Go (go.dev/dl), then run scripts/zoekt/build.sh.",
          root,
          env,
        )
        renameSync(temporary, built)
      } finally {
        rmSync(lock, { recursive: true, force: true })
      }
    }
    mkdirSync(bin, { recursive: true })
    for (const binary of binaries) {
      // A copy with a rename: a parallel run never sees half a file.
      const temporary = join(bin, `.${binary}.${process.pid}`)
      copyFileSync(join(built, binary), temporary)
      renameSync(temporary, join(bin, binary))
    }
  }
  env.PATH = withBin.PATH
  for (const binary of binaries)
    if (!runs([binary], env))
      throw new Error(
        `${binary} does not run after the build. Run scripts/zoekt/build.sh: it builds the pinned zoekt into .tools/bin, which factory check puts first on PATH.`,
      )
}

// The runner takes the PATH with the build from the process of this
// prerequisite (serve in shared.mjs).
await serve(import.meta.url, () => ensureZoekt())
