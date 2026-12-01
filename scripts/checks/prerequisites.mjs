import { execFileSync, spawnSync } from "node:child_process"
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
import { createRequire } from "node:module"
import { homedir, hostname } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseEnv } from "node:util"

import { prepareSmoke } from "./evals.mjs"
import { cargoPackages } from "./projects.mjs"

// The named prerequisites of checks (the `prerequisites` of a manifest
// record). Each one makes a thing or verifies it, and throws an error with
// the fix when it cannot. Usage:
//   prerequisites.mjs <name>...   (pnpm checks:prepare)
// The runner (run.mjs) calls `prepare` for the prerequisites of the checks
// that it runs. Command output goes to stderr: stdout of the runner carries
// only result records.

const root = fileURLToPath(new URL("../../", import.meta.url))
const backend = createRequire(join(root, "apps/backend/package.json"))

// Runs a command with its output on stderr. Throws `fix` when it fails.
const step = (command, args, fix, cwd = root, env = process.env) => {
  const result = spawnSync(command, args, {
    cwd,
    env,
    stdio: ["ignore", 2, 2],
    timeout: 1_800_000,
  })
  if (result.error || result.status !== 0)
    throw new Error(
      `${command} ${args.join(" ")} failed (${result.error?.message ?? `exit ${result.status}`}). ${fix}`,
    )
}
// Pulls an image. A pull can fail for a short time in containerd ("failed
// commit on ref ... rename ...") or at the registry, and the next pull of the
// same image works at once. Thus a failed pull tries again, 3 tries in
// total, after a short wait of 200 ms and then 500 ms. The waits are short, so
// that the tests of a failed pull do not wait long. Only the pull tries again:
// the other docker steps do not.
const pull = (args, fix) => {
  const waits = [200, 500]
  for (let tries = 1; ; tries++)
    try {
      return step("docker", ["pull", ...args], fix)
    } catch (error) {
      if (tries > waits.length)
        throw new Error(`After ${tries} tries: ${error.message}`)
      process.stderr.write(
        `docker pull failed. Try ${tries + 1} of ${waits.length + 1} starts in ${waits[tries - 1]} ms.\n`,
      )
      // A synchronous wait: the prerequisites that pull are synchronous.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waits[tries - 1])
    }
}
const quiet = (command, args, fix, env = process.env) => {
  try {
    return execFileSync(command, args, {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 60_000,
    }).trim()
  } catch {
    throw new Error(`${command} ${args.join(" ")} failed. ${fix}`)
  }
}
const required = (name, fix) => {
  if (!process.env[name]) throw new Error(`${name} is not set. ${fix}`)
  return process.env[name]
}
const declared = (file, pattern) => {
  const value = readFileSync(join(root, file), "utf8").match(pattern)?.[1]
  if (!value) throw new Error(`Cannot read ${pattern} from ${file}`)
  return value
}
const pgQuery = async (sql) => {
  const { Pool } = backend("pg")
  const pool = new Pool({
    connectionString: required(
      "DATABASE_URL",
      "Start Postgres (pnpm dev:infra) and set DATABASE_URL.",
    ),
    connectionTimeoutMillis: 5_000,
  })
  try {
    return (await pool.query(sql)).rows
  } finally {
    await pool.end()
  }
}

// The database of the checks when DATABASE_URL is not set. The server and
// the user come from the DATABASE_URL of apps/backend/.env.local, else from
// the shared Postgres of the host with the defaults of scripts/worktree-db.sh
// (app role ctxpipe_app: the shard databases of a serial lane need it,
// lanes.mjs). In a linked worktree, the database is always the one of the
// worktree, `ctxpipe_<branch>`, also when .env.local was copied from the
// main checkout: the migrations prerequisite applies the migrations of the
// branch to it (ADR-014). In the main checkout, it is the database of
// .env.local, else `ctxpipe`. The name rule is a copy of the one in
// scripts/worktree-db.sh: when you change one, change the other.
export function databaseUrl(env = process.env, cwd = root) {
  if (env.DATABASE_URL) return env.DATABASE_URL
  let url = new URL("postgresql://localhost/ctxpipe")
  url.username = "ctxpipe_app"
  // The password of the shared app role on the host (scripts/db-migrate.sh).
  url.password = "ctxpipe"
  url.hostname = env.PGHOST || "localhost"
  url.port = env.PGPORT || env.CTXPIPE_POSTGRES_HOST_PORT || "5433"
  try {
    const { DATABASE_URL } = parseEnv(
      readFileSync(join(cwd, "apps/backend/.env.local"), "utf8"),
    )
    if (DATABASE_URL) url = new URL(DATABASE_URL)
  } catch {
    // No .env.local: a new worktree.
  }
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
  const [gitDir, commonDir] = git(
    "rev-parse",
    "--path-format=absolute",
    "--git-dir",
    "--git-common-dir",
  ).split("\n")
  if (gitDir !== commonDir) {
    const branch = git("rev-parse", "--abbrev-ref", "HEAD")
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "_")
      .slice(0, 48)
    url.pathname = `/ctxpipe_${branch && branch !== "_" ? branch : "worktree"}`
  }
  return url.toString()
}

// Whether DATABASE_URL is the app role on a local Postgres: the rule of
// apps/backend/src/db/owner-migrate-url.ts, the only URLs that
// test-database.ts makes and migrates.
const localAppRole = () => {
  const url = new URL(process.env.DATABASE_URL)
  return (
    url.username === "ctxpipe_app" &&
    ["localhost", "127.0.0.1", "postgres"].includes(url.hostname)
  )
}

// Makes the database of DATABASE_URL when it is missing, makes the app role
// when it is missing, and applies the pending migrations (`ensure` of
// apps/backend/src/db/test-database.ts). Once for each run: the migrate takes
// some seconds also when nothing is pending.
let ensured = false
const ensureDatabase = () => {
  if (ensured) return
  step(
    process.execPath,
    [backend.resolve("tsx/cli"), "src/db/test-database.ts", "ensure"],
    "Migrate it by hand: pnpm db:migrate.",
    join(root, "apps/backend"),
  )
  ensured = true
}

// Runs `query`. For a local app-role URL, a missing database (3D000) or a
// failed login (28P01, 28000: on a new Postgres the app role is missing)
// makes the database and the role first. When no Postgres answers, the error
// names the command that starts the shared Postgres of the host.
const pgQueryOrEnsure = async (sql) => {
  try {
    return await pgQuery(sql)
  } catch (error) {
    if (["3D000", "28P01", "28000"].includes(error.code) && localAppRole()) {
      ensureDatabase()
      return pgQuery(sql)
    }
    if (error.code === "ECONNREFUSED" || error.errors?.[0]?.code === "ECONNREFUSED") {
      const { host } = new URL(process.env.DATABASE_URL)
      throw new Error(
        `No Postgres answers at ${host}. Start the shared Postgres of the host: pnpm dev:infra.`,
      )
    }
    throw error
  }
}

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
  cache = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "ctxpipe"),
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
// The pinned versions of the services, the digest of each image and the
// previous release (scripts/ci/service-pins.json). A lane lists the file as
// an input, so a change of a pin changes the key of a check.
const pins = JSON.parse(
  readFileSync(join(root, "scripts/ci/service-pins.json"), "utf8"),
)
// Each entry: `needs` (other prerequisites, made first) and `prepare` (makes
// or verifies). Keep this a small map; it is not a build system.
export const prerequisites = {
  bun: {
    // `bun check` (the Typecheck check) needs the version of `engines`. An
    // older Bun runs the `check` script of a package, or finds none.
    prepare: () => {
      const wanted = declared("package.json", /"bun": "\^([\d.]+)"/)
      const found = quiet(
        "bun",
        ["--version"],
        `Install Bun ${wanted} or newer (package.json engines).`,
      )
      const parts = (version) => version.split(".").map(Number)
      const [have, want] = [parts(found), parts(wanted)]
      const index = have.findIndex((part, i) => part !== want[i])
      const older = index !== -1 && have[index] < want[index]
      if (older)
        throw new Error(
          `Bun ${found} is older than ${wanted}, so it has no \`bun check\`. Install Bun ${wanted} or newer (package.json engines).`,
        )
    },
  },
  docker: {
    prepare: () => quiet("docker", ["info"], "Start Docker."),
  },
  // The Rust of each Cargo package under packages/ (the cargo checks,
  // ADR-077): the pin of its rust-toolchain.toml with rustfmt and clippy. It
  // installs nothing.
  cargo: {
    prepare: () => {
      const installed = quiet(
        "rustup",
        ["toolchain", "list"],
        "Install rustup (rustup.rs).",
      )
      // Each Cargo package has a cargo check (projects.mjs), so each one
      // must have a toolchain pin.
      for (const directory of cargoPackages()) {
        if (!existsSync(join(root, directory, "rust-toolchain.toml")))
          throw new Error(`${directory} has no rust-toolchain.toml.`)
        const channel = declared(
          `${directory}/rust-toolchain.toml`,
          /channel = "([^"]+)"/,
        )
        const install = `Run: rustup toolchain install ${channel} --component rustfmt,clippy`
        if (
          !installed.split("\n").some((line) => line.startsWith(`${channel}-`))
        )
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
            !components
              .split("\n")
              .some((line) => line.startsWith(`${component}-`))
          )
            throw new Error(`Rust ${channel} has no ${component}. ${install}`)
      }
    },
  },
  // The smoke check of OrgBench: a verdict of the smoke tier for the tool
  // surface of the checkout, or a host that can run the tier (evals.mjs).
  "bench-smoke": {
    prepare: prepareSmoke,
  },
  "ast-grep": {
    prepare: () =>
      quiet(
        "ast-grep",
        ["--version"],
        "Run pnpm install: the root devDependency @ast-grep/cli puts ast-grep in node_modules/.bin, which factory check and pnpm put first on PATH.",
      ),
  },
  zoekt: {
    prepare: () => ensureZoekt(),
  },
  opencode: {
    prepare: () => {
      const expected = declared(
        "apps/backend/src/domain/workspaces/workspace-chat-opencode-cli.ts",
        /WORKSPACE_CHAT_OPENCODE_CLI = "opencode-ai@([^"]+)"/,
      )
      const found = quiet(
        "opencode",
        ["--version"],
        "Run pnpm install: the root devDependency opencode-ai puts opencode in node_modules/.bin, which factory check and pnpm put first on PATH.",
      )
      if (found !== expected)
        throw new Error(
          `OpenCode must be ${expected}; found ${found}. Run pnpm install, and run the check with node_modules/.bin first on PATH (factory check and pnpm do).`,
        )
    },
  },
  // The backend tests seed users, which needs an AUTH_SECRET of 32 or more
  // characters. When it is not set, this sets the test value of the CI jobs
  // (ci.yaml). It is not a secret: it signs only test data, and a result
  // does not depend on it (lanes.mjs keys no AUTH_SECRET).
  "auth-secret": {
    prepare: () => {
      process.env.AUTH_SECRET ||= "ci-auth-secret-must-be-at-least-32-chars"
    },
  },
  // The key of a check holds the pins file, not the running server, so a
  // server of another version must fail here.
  // When DATABASE_URL is not set, it sets it (databaseUrl), so that the
  // checks of this run use the same database. A missing database is made
  // and migrated.
  postgres: {
    prepare: async () => {
      process.env.DATABASE_URL = databaseUrl()
      const [server] = await pgQueryOrEnsure("SHOW server_version")
      // The installed extension wins over the default of the image: an old
      // volume can hold an older one.
      const [vector] = await pgQuery(
        "SELECT coalesce((SELECT extversion FROM pg_extension WHERE extname = 'vector'), (SELECT default_version FROM pg_available_extensions WHERE name = 'vector')) AS version",
      )
      // The collation decides text ORDER BY: macOS libc and the glibc of the
      // image sort differently.
      const [database] = await pgQuery(
        "SELECT datcollate, datctype, datcollversion FROM pg_database WHERE datname = current_database()",
      )
      const found = {
        serverVersion: server.server_version.split(" ")[0],
        pgvectorVersion: vector?.version,
        collate: database?.datcollate,
        ctype: database?.datctype,
        collationVersion: database?.datcollversion,
      }
      const wrong = Object.keys(found).filter(
        (name) => found[name] !== pins.postgres[name],
      )
      if (wrong.length)
        throw new Error(
          `Postgres differs from the pinned image (scripts/ci/service-pins.json): ${wrong.map((name) => `${name} ${found[name]}, not ${pins.postgres[name]}`).join("; ")}. Run: docker compose pull postgres && pnpm dev:infra, and make the database from the default template.`,
        )
    },
  },
  migrations: {
    needs: ["postgres"],
    prepare: async () => {
      // A local database: apply the pending migrations. The app role cannot
      // read the migration journal, so the query below cannot see them.
      if (localAppRole()) ensureDatabase()
      const [row] = await pgQuery(
        "SELECT to_regclass('public.workspaces') AS workspaces, to_regclass('openworkflow.workflow_runs') AS workflows",
      )
      if (!row?.workspaces || !row.workflows)
        throw new Error(
          "The database at DATABASE_URL has no migrations. Run pnpm db:migrate.",
        )
    },
  },
  // Pulls a missing contract image by its pinned digest. The image is only
  // inspected, never run, so a disk cleanup on a shared Docker host can
  // remove it between runs; the digest makes the pull as fixed as a lockfile.
  "contract-images": {
    needs: ["docker"],
    prepare: () => {
      for (const pin of Object.values(pins.contracts)) {
        const image = `${pin.image}:${pin.tag}@${pin.digest}`
        const fix = `Run: docker pull ${image}`
        const pinned = () => {
          try {
            const digests = JSON.parse(
              quiet(
                "docker",
                [
                  "image",
                  "inspect",
                  "--format",
                  "{{json .RepoDigests}}",
                  image,
                ],
                "",
              ),
            )
            return (
              Array.isArray(digests) &&
              digests.includes(`${pin.image}@${pin.digest}`)
            )
          } catch {
            return false
          }
        }
        if (pinned()) continue
        pull([image], fix)
        if (!pinned())
          throw new Error(`${image} does not have the pinned digest. ${fix}`)
      }
    },
  },
  // Screenshots are taken in one pinned image (scripts/ci/visual-capture.mjs).
  // The Docker server must run linux/arm64 itself: an emulated browser gives
  // other pixels, and a slow, flaky run.
  "visual-container": {
    needs: ["docker"],
    prepare: () => {
      const visualPin = JSON.parse(
        readFileSync(join(root, "scripts/ci/visual-container.json"), "utf8"),
      )
      const platform = quiet(
        "docker",
        ["version", "--format", "{{.Server.Os}}/{{.Server.Arch}}"],
        "Start Docker.",
      )
      if (platform !== visualPin.platform)
        throw new Error(
          `The Docker server is ${platform}; screenshots need ${visualPin.platform}. Use an arm64 host or an arm64 VM (colima start --arch aarch64 --memory 4).`,
        )
      const image = `${visualPin.image}:${visualPin.tag}@${visualPin.digest}`
      try {
        quiet("docker", ["image", "inspect", image], "")
      } catch {
        pull(
          ["--platform", visualPin.platform, image],
          `Run: docker pull ${image}`,
        )
      }
      // The tag of the pin follows the lockfile (check-visual-container.mjs),
      // but the digest can stay behind. The image must hold the browsers
      // that the installed Playwright launches.
      const playwright = createRequire(
        createRequire(join(root, "apps/ui/package.json")).resolve(
          "playwright/package.json",
        ),
      ).resolve("playwright-core/package.json")
      const { browsers } = JSON.parse(
        readFileSync(join(dirname(playwright), "browsers.json"), "utf8"),
      )
      // The label of a test container (scripts/ci/test-containers.mjs, which
      // this file does not import: it would become a check definition). The
      // `finally` removes the container also after a time-out of the client.
      // A signal waits for the end of the synchronous docker call, so that the
      // `finally` runs; then the signal ends the process as before.
      const probe = `ctxpipe-test-visual-probe-${process.pid}`
      const signals = []
      const held = (signal) => signals.push(signal)
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
        process.on(signal, held)
      let present
      try {
        present = quiet(
          "docker",
          [
            "run",
            "--rm",
            "--name",
            probe,
            "--label",
            `ai.ctxpipe.test=${process.env.CTXPIPE_TEST_OWNER || `${hostname()}/${process.pid}`}`,
            "--platform",
            visualPin.platform,
            "--entrypoint",
            "ls",
            image,
            "/ms-playwright",
          ],
          `Run: docker pull ${image}`,
        ).split("\n")
      } finally {
        spawnSync("docker", ["rm", "--force", "--volumes", probe], {
          stdio: "ignore",
        })
        // Node runs a signal listener only after the synchronous call.
        setImmediate(() => {
          for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
            process.off(signal, held)
          if (signals[0]) process.kill(process.pid, signals[0])
        })
      }
      const missing = browsers
        .filter(({ name }) => name.startsWith("chromium"))
        .map(({ name, revision }) => `${name.replaceAll("-", "_")}-${revision}`)
        .filter((directory) => !present.includes(directory))
      if (missing.length)
        throw new Error(
          `${image} has no ${missing.join(", ")} (its browsers: ${present.join(", ")}). The digest does not match the playwright version of the lockfile. Pin the linux/arm64 digest of ${visualPin.image}:${visualPin.tag} in scripts/ci/visual-container.json.`,
        )
    },
  },
  "chat-sandbox-image": {
    needs: ["docker"],
    prepare: () => {
      const tag = declared(
        "apps/backend/src/domain/workspaces/chat-runtime.ts",
        /"(ctxpipe-chat-sandbox:[^"]+)"/,
      )
      // `--load` puts the image into the image store of the daemon. Without
      // it, a builder of the docker-container driver keeps the image only in
      // its own cache.
      step(
        "docker",
        ["build", "--load", "-t", tag, "scripts/chat-sandbox"],
        "See scripts/chat-sandbox/README.md.",
      )
      // The tests start the image after all prerequisites. On a shared host,
      // the disk bound of another `factory check` removes each image that no
      // container uses, also an image that this run built a moment ago
      // (CTX-1723). Docker refuses to remove an image that a container uses
      // (the bound uses no `--force`). Thus a created container, which never
      // starts, holds the image until this process ends. It has the label of
      // a test container: when this process is killed, the next test run
      // removes it (scripts/ci/test-containers.mjs).
      const holder = `ctxpipe-test-hold-chat-sandbox-${process.pid}`
      quiet(
        "docker",
        [
          "create",
          "--pull",
          "never",
          "--name",
          holder,
          "--label",
          `ai.ctxpipe.test=${process.env.CTXPIPE_TEST_OWNER || `${hostname()}/${process.pid}`}`,
          tag,
        ],
        `The image ${tag} is not in the image store of the Docker daemon after its build. See scripts/chat-sandbox/README.md.`,
      )
      const release = () =>
        spawnSync("docker", ["rm", "--force", "--volumes", holder], {
          stdio: "ignore",
        })
      process.on("exit", release)
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
        process.once(signal, () => {
          release()
          // With no other listener, the signal ends the process, as it does
          // without this listener.
          if (process.listenerCount(signal) === 0)
            process.kill(process.pid, signal)
        })
    },
  },
  chromium: {
    prepare: () =>
      step(
        "pnpm",
        ["exec", "playwright", "install", "chromium"],
        "Install the Playwright Chromium.",
        join(root, "apps/ui"),
      ),
  },
  // CI downloads the build of its Storybook job and sets
  // SKIP_STORYBOOK_BUILD=1, as for scripts/ci/storybook-plays.mjs.
  "storybook-build": {
    prepare: () => {
      if (process.env.SKIP_STORYBOOK_BUILD !== "1")
        step(
          "pnpm",
          ["--filter", "@ctxpipe/ui", "build-storybook"],
          "Fix the Storybook build.",
        )
      if (!existsSync(join(root, "apps/ui/storybook-static/index.json")))
        throw new Error(
          "apps/ui/storybook-static/index.json is missing. Unset SKIP_STORYBOOK_BUILD to build Storybook.",
        )
    },
  },
  // The file converter of the knowledge plane (apps/backend/converter): the
  // backend tests run the real CLI. The global setup of the backend Vitest
  // config runs this before any test file, so no test waits for a build.
  // Cargo reuses an earlier build. CI restores or builds it in a job step
  // and sets SKIP_CONVERTER_BUILD=1, as for the Storybook build.
  converter: {
    prepare: () => {
      if (process.env.SKIP_CONVERTER_BUILD !== "1")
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
      quiet(
        join(root, "apps/backend/converter/target/release/ctxpipe-convert"),
        ["--version"],
        "Build the converter: pnpm checks:prepare converter, with SKIP_CONVERTER_BUILD unset.",
        // No environment, as for each conversion: the binary links the
        // crates, so it gets no key.
        {},
      )
    },
  },
  "previous-release": {
    prepare: () => {
      const tree = required(
        "RELEASE_TREE",
        "Check out the previous release with its dependencies, as the CI job upgrade-from-previous-release does, and set RELEASE_TREE to it.",
      )
      if (!existsSync(join(tree, "apps/backend/node_modules")))
        throw new Error(
          `RELEASE_TREE ${tree} has no apps/backend/node_modules. Run pnpm install --frozen-lockfile --filter "@ctxpipe/backend..." in it.`,
        )
      const { ref } = pins.previousRelease
      const expected = quiet(
        "git",
        ["rev-parse", `${ref}^{commit}`],
        `Run: git fetch origin tag ${ref}`,
      )
      const found = quiet(
        "git",
        ["-C", tree, "rev-parse", "HEAD"],
        `RELEASE_TREE ${tree} is not a git checkout.`,
      )
      if (found !== expected)
        throw new Error(
          `RELEASE_TREE ${tree} is at ${found}, not ${ref} (${expected}). Run: git -C ${tree} checkout --detach ${ref}`,
        )
    },
  },
  "aws-cdk-image-tag": {
    prepare: () =>
      step(
        process.execPath,
        ["packages/aws-cdk/scripts/stamp-image-tag.mjs"],
        "Fix the image tag stamp.",
      ),
  },
  "aws-cdk-build": {
    prepare: () =>
      step(
        "pnpm",
        ["--filter", "@ctxpipe/aws-cdk", "build"],
        "Fix the @ctxpipe/aws-cdk build.",
      ),
  },
  "docs-mdx": {
    prepare: () =>
      step(
        "pnpm",
        ["--filter", "@ctxpipe/docs", "exec", "fumadocs-mdx"],
        "Fix the docs content.",
      ),
  },
}

// The names, then each prerequisite that they need, directly or not. The
// manifest lists this closure, so that a selector can see that a check needs
// Docker (for example through the chat sandbox image) and leave it to CI on a
// host where Docker does not answer.
export function withNeeds(names) {
  const out = [...names]
  for (let i = 0; i < out.length; i++)
    for (const need of prerequisites[out[i]]?.needs ?? [])
      if (!out.includes(need)) out.push(need)
  return out
}

// Makes or verifies the named prerequisites and the ones that they need,
// each once, in order. Returns a map from each name to its error message;
// a name whose prerequisite failed fails too, and is not tried.
export async function prepare(names) {
  const failed = new Map()
  const done = new Set()
  const visit = async (name) => {
    if (done.has(name)) return
    done.add(name)
    const entry = prerequisites[name]
    if (!entry) {
      failed.set(name, `Unknown prerequisite ${name}`)
      return
    }
    for (const need of entry.needs ?? []) {
      await visit(need)
      if (failed.has(need)) {
        failed.set(name, `needs ${need}: ${failed.get(need)}`)
        return
      }
    }
    process.stderr.write(`Prerequisite ${name}\n`)
    try {
      await entry.prepare()
    } catch (error) {
      failed.set(name, error.message)
    }
  }
  for (const name of [...new Set(names)].sort()) await visit(name)
  return failed
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const names = process.argv.slice(2)
  if (!names.length) {
    process.stderr.write(
      `Usage: prerequisites.mjs <name>...\nNames: ${Object.keys(prerequisites).join(", ")}\n`,
    )
    process.exitCode = 1
  } else {
    const failed = await prepare(names)
    for (const name of names)
      process.stdout.write(
        failed.has(name)
          ? `failed ${name}: ${failed.get(name)}\n`
          : `ready ${name}\n`,
      )
    // A socket (Postgres) can keep the event loop alive, so exit
    // once stdout has the lines.
    process.stdout.write("", () => process.exit(failed.size ? 1 : 0))
  }
}
