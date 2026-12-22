import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const prerequisites = fileURLToPath(
  new URL("../checks/prerequisites.mjs", import.meta.url),
)

test("missing git is a failed prerequisite, never an optional test skip", () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("../ci/prerequisites.mjs", import.meta.url))],
    {
      encoding: "utf8",
      env: { ...process.env, PATH: "/nonexistent-ctxpipe-fixture" },
    },
  )
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Required prerequisite git/)
})

test("chat sandbox builds even when its tag exists, loads the image and holds it while the process runs", async () => {
  const { mkdtempSync, writeFileSync, readFileSync, rmSync } =
    await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "prerequisite-docker-"))
  try {
    const log = join(dir, "calls")
    writeFileSync(
      join(dir, "docker"),
      `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ')+'\\n')\n`,
      { mode: 0o755 },
    )
    const result = spawnSync(
      process.execPath,
      [prerequisites, "chat-sandbox-image"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: dir,
          CTXPIPE_TEST_OWNER: "test-host/7",
        },
      },
    )
    assert.equal(result.status, 0, result.stderr)
    const calls = readFileSync(log, "utf8").trim().split("\n")
    // `--load`: a builder of the docker-container driver (the factory-check
    // builder) keeps the image only in its own cache without it.
    assert.match(
      calls[1] ?? "",
      /^build --load -t (ctxpipe-chat-sandbox:\S+) scripts\/chat-sandbox$/,
    )
    const tag = calls[1].split(" ")[3]
    // A created container holds the image while the prerequisite process
    // runs: the disk bound of `factory check` does not remove an image that
    // a container uses (CTX-1723).
    const create = calls[2]?.split(" ") ?? []
    assert.deepEqual(create.slice(0, 4), [
      "create",
      "--pull",
      "never",
      "--name",
    ])
    assert.match(create[4] ?? "", /^ctxpipe-test-hold-chat-sandbox-\d+$/)
    assert.deepEqual(create.slice(5, 7), [
      "--label",
      "ai.ctxpipe.test=test-host/7",
    ])
    assert.equal(create.at(-1), tag)
    // The holder goes when the process ends.
    assert.equal(calls.at(-1), `rm --force --volumes ${create[4]}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// A fake docker for the contract images: `image inspect` answers with the
// RepoDigests of an image that `pull` fetched (or that `present` lists),
// and fails for any other; other commands (`info`) succeed. Each call is
// logged.
const contractDocker = async ({ present = [], pull = "ok", digests }) => {
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } =
    await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "prerequisite-contract-"))
  try {
    const log = join(dir, "calls")
    const have = join(dir, "have.json")
    writeFileSync(log, "")
    writeFileSync(have, JSON.stringify(present))
    writeFileSync(
      join(dir, "docker"),
      `#!${process.execPath}
const fs = require("node:fs")
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(log)}, args.join(" ") + "\\n")
const have = JSON.parse(fs.readFileSync(${JSON.stringify(have)}, "utf8"))
const ref = args.at(-1)
if (args[0] === "pull") {
  if (${JSON.stringify(pull)} === "fail") process.exit(1)
  fs.writeFileSync(${JSON.stringify(have)}, JSON.stringify([...have, ref]))
  process.exit(0)
}
if (args[0] !== "image") process.exit(0)
if (!have.includes(ref)) process.exit(1)
const [name, digest] = ref.split("@")
const repo = name.slice(0, name.lastIndexOf(":"))
process.stdout.write(JSON.stringify(${JSON.stringify(digests ?? null)} ?? [repo + "@" + digest]))
`,
      { mode: 0o755 },
    )
    const result = spawnSync(
      process.execPath,
      [prerequisites, "contract-images"],
      { encoding: "utf8", env: { ...process.env, PATH: dir } },
    )
    const calls = readFileSync(log, "utf8").trim().split("\n")
    return { result, calls }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// The `image:tag@digest` reference of each pinned contract image.
const pinnedRefs = async () => {
  const { readFileSync } = await import("node:fs")
  const pins = JSON.parse(readFileSync("scripts/ci/service-pins.json", "utf8"))
  return Object.values(pins.contracts).map(
    (pin) => `${pin.image}:${pin.tag}@${pin.digest}`,
  )
}

test("contract images pulls a missing image by its pinned digest", async () => {
  const { result, calls } = await contractDocker({})
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.deepEqual(
    calls.filter((call) => call.startsWith("pull ")),
    (await pinnedRefs()).map((ref) => `pull ${ref}`),
  )
})

test("contract images does not pull an image it already has", async () => {
  const { result, calls } = await contractDocker({
    present: await pinnedRefs(),
  })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.deepEqual(
    calls.filter((call) => call.startsWith("pull ")),
    [],
  )
})

test("contract images fails with the pull command after three failed pulls", async () => {
  const { result, calls } = await contractDocker({ pull: "fail" })
  assert.equal(result.status, 1)
  const [first] = await pinnedRefs()
  assert.deepEqual(
    calls.filter((call) => call.startsWith("pull ")),
    [`pull ${first}`, `pull ${first}`, `pull ${first}`],
  )
  assert.match(result.stdout, /3 tries/)
  assert.ok(result.stdout.includes(`docker pull ${first}`), result.stdout)
})

test("contract images refuse a local image with another digest", async () => {
  const { result } = await contractDocker({ digests: [] })
  assert.equal(result.status, 1)
  assert.match(result.stdout, /does not have the pinned digest/)
  assert.match(
    result.stdout,
    /docker pull infisical\/agent-vault:0\.40\.2@sha256:/,
  )
})

test("the bun prerequisite needs the version of the engines", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "prerequisite-bun-"))
  const run = (version) => {
    writeFileSync(
      join(dir, "bun"),
      `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(`${version}\n`)})\n`,
      { mode: 0o755 },
    )
    return spawnSync(process.execPath, [prerequisites, "bun"], {
      encoding: "utf8",
      env: { ...process.env, PATH: dir },
    })
  }
  try {
    const older = run("1.4.2")
    assert.equal(older.status, 1)
    assert.match(older.stdout, /Bun 1\.4\.2 is older than 1\.4\.4/)
    assert.match(older.stdout, /Install Bun 1\.4\.4 or newer/)
    assert.equal(run("1.3.9").status, 1)
    assert.equal(run("1.4.4").status, 0)
    assert.equal(run("1.5.0").status, 0)
    assert.equal(run("2.0.0").status, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("zoekt: two parallel runs with no zoekt build it once into the host cache and put it on the PATH", async () => {
  const {
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    writeFileSync,
  } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const { spawn } = await import("node:child_process")
  const dir = mkdtempSync(join(tmpdir(), "prerequisite-zoekt-"))
  try {
    const fake = join(dir, "fake")
    const calls = join(dir, "calls")
    writeFileSync(calls, "")
    mkdirSync(fake)
    // A slow `go install tool` that writes the two programs into GOBIN.
    writeFileSync(
      join(fake, "go"),
      `#!/bin/sh
echo "$*" >> ${JSON.stringify(calls)}
sleep 1
for name in zoekt-index zoekt-webserver; do
  printf '#!/bin/sh\\nexit 0\\n' > "$GOBIN/$name"
  chmod +x "$GOBIN/$name"
done
`,
      { mode: 0o755 },
    )
    const bin = join(dir, "checkout/.tools/bin")
    const cache = join(dir, "cache")
    const module = new URL("../checks/prerequisites/zoekt.mjs", import.meta.url)
      .href
    const run = () =>
      new Promise((resolve) => {
        const child = spawn(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            // A static import: check-ci-jobs.mjs refuses an import() with a
            // computed specifier.
            `import { ensureZoekt } from ${JSON.stringify(module)}
const env = { ...process.env }
ensureZoekt({ bin: ${JSON.stringify(bin)}, cache: ${JSON.stringify(cache)}, env, wait: 50 })
process.stdout.write(env.PATH.split(":")[0])`,
          ],
          {
            env: { ...process.env, PATH: `${fake}:/usr/bin:/bin` },
            stdio: ["ignore", "pipe", "pipe"],
          },
        )
        let out = ""
        let err = ""
        child.stdout.on("data", (chunk) => (out += chunk))
        child.stderr.on("data", (chunk) => (err += chunk))
        child.on("close", (status) => resolve({ status, out, err }))
      })
    const results = await Promise.all([run(), run()])
    for (const result of results) {
      assert.equal(result.status, 0, result.err)
      assert.equal(result.out, bin)
    }
    assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), [
      "install tool",
    ])
    assert.deepEqual(readdirSync(bin).sort(), [
      "zoekt-index",
      "zoekt-webserver",
    ])
    // A new checkout copies the build of the cache: no second build.
    rmSync(join(dir, "checkout"), { recursive: true })
    const again = await run()
    assert.equal(again.status, 0, again.err)
    assert.equal(readFileSync(calls, "utf8").trim().split("\n").length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("converter: after the build of the runner, the shards do not build again and the binary stays in place", async () => {
  const {
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
  } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const { spawn } = await import("node:child_process")
  // The real path: a script runs only when its path is that of its module, and
  // the temporary folder of macOS is a symlink.
  const dir = realpathSync(
    mkdtempSync(join(tmpdir(), "prerequisite-converter-")),
  )
  try {
    const checks = join(dir, "scripts/checks")
    cpSync(fileURLToPath(new URL("../checks", import.meta.url)), checks, {
      recursive: true,
    })
    cpSync(
      fileURLToPath(new URL("../ci/service-pins.json", import.meta.url)),
      join(dir, "scripts/ci/service-pins.json"),
    )
    mkdirSync(join(dir, "apps/backend/converter/target/release"), {
      recursive: true,
    })
    const binary = join(
      dir,
      "apps/backend/converter/target/release/ctxpipe-convert",
    )
    // As Cargo does on each build: remove the binary, then copy it again.
    const calls = join(dir, "calls")
    mkdirSync(join(dir, "bin"))
    writeFileSync(
      join(dir, "bin/cargo"),
      `#!/bin/sh
echo build >> ${JSON.stringify(calls)}
rm -f target/release/ctxpipe-convert
sleep 0.3
printf '#!/bin/sh\\necho 1\\n' > target/release/ctxpipe-convert
chmod +x target/release/ctxpipe-convert
`,
      { mode: 0o755 },
    )
    const env = { ...process.env, PATH: `${join(dir, "bin")}:/usr/bin:/bin` }
    delete env.SKIP_CONVERTER_BUILD
    // The runner prepares the converter, then starts the shards with its
    // environment; each shard prepares it again in its global setup.
    const script = `import { spawn } from "node:child_process"
import { prepare } from ${JSON.stringify(join(checks, "prerequisites.mjs"))}
const failed = await prepare(["converter"])
if (failed.size) throw new Error([...failed.values()].join())
process.stdout.write("built\\n")
const shard = () => new Promise((resolve) => spawn(process.execPath,
  [${JSON.stringify(join(checks, "prerequisites.mjs"))}, "converter"], { stdio: "ignore" }).on("close", resolve))
const codes = await Promise.all([shard(), shard(), shard()])
process.stdout.write(codes.join(), () => process.exit())`
    let missing = 0
    let out = ""
    let err = ""
    let look
    const status = await new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", script],
        { env, stdio: ["ignore", "pipe", "pipe"] },
      )
      child.stderr.on("data", (chunk) => (err += chunk))
      child.stdout.on("data", (chunk) => {
        out += chunk
        look ??= setInterval(() => {
          if (!existsSync(binary)) missing++
        }, 1)
      })
      child.on("close", resolve)
    })
    clearInterval(look)
    assert.equal(status, 0, err)
    assert.equal(out, "built\n0,0,0")
    assert.equal(missing, 0)
    assert.equal(readFileSync(calls, "utf8"), "build\n")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("postgres: with no Postgres at the address, the error names pnpm dev:infra", () => {
  const result = spawnSync(process.execPath, [prerequisites, "postgres"], {
    encoding: "utf8",
    env: {
      ...process.env,
      // Port 9 (discard): nothing listens on it.
      DATABASE_URL: "postgresql://ctxpipe_app:ctxpipe@127.0.0.1:9/ctxpipe",
    },
  })
  assert.equal(result.status, 1)
  assert.match(
    result.stdout,
    /failed postgres: No Postgres answers at 127\.0\.0\.1:9\. Start the shared Postgres of the host: pnpm dev:infra\./,
  )
})

test("postgres: without DATABASE_URL, the database is the one of this checkout on the shared Postgres", async () => {
  const { databaseUrl } = await import("../checks/prerequisites/postgres.mjs")
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } =
    await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "prerequisite-database-"))
  try {
    const git = (...args) =>
      spawnSync("git", args, { cwd: dir, encoding: "utf8" })
    const main = join(dir, "main")
    spawnSync("git", ["init", "-q", "-b", "main", main])
    spawnSync("git", ["-C", main, "commit", "-q", "--allow-empty", "-m", "x"], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
      },
    })
    git(
      "-C",
      main,
      "worktree",
      "add",
      "-q",
      "-b",
      "Feature/Fast.Check",
      join(dir, "linked"),
    )
    assert.equal(
      databaseUrl({}, main),
      "postgresql://ctxpipe_app:ctxpipe@localhost:5433/ctxpipe",
    )
    assert.equal(
      databaseUrl({ CTXPIPE_POSTGRES_HOST_PORT: "5440" }, join(dir, "linked")),
      "postgresql://ctxpipe_app:ctxpipe@localhost:5440/ctxpipe_feature_fast_check",
    )
    assert.equal(
      databaseUrl({ DATABASE_URL: "postgresql://set/here" }, main),
      "postgresql://set/here",
    )
    // A .env.local copied from the main checkout gives the server and the
    // user; the database stays the one of the linked worktree.
    for (const checkout of [main, join(dir, "linked")]) {
      mkdirSync(join(checkout, "apps/backend"), { recursive: true })
      writeFileSync(
        join(checkout, "apps/backend/.env.local"),
        'DATABASE_URL="postgresql://ctxpipe_app:other@127.0.0.1:5439/ctxpipe" # host dev\n',
      )
    }
    assert.equal(
      databaseUrl({}, main),
      "postgresql://ctxpipe_app:other@127.0.0.1:5439/ctxpipe",
    )
    assert.equal(
      databaseUrl({}, join(dir, "linked")),
      "postgresql://ctxpipe_app:other@127.0.0.1:5439/ctxpipe_feature_fast_check",
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("auth-secret: the runner gets the test AUTH_SECRET of CI from the process of the prerequisite when it is not set, and keeps a set one", async () => {
  const { prepare } = await import("../checks/prerequisites.mjs")
  const before = process.env.AUTH_SECRET
  try {
    delete process.env.AUTH_SECRET
    assert.equal((await prepare(["auth-secret"])).size, 0)
    assert.equal(
      process.env.AUTH_SECRET,
      "ci-auth-secret-must-be-at-least-32-chars",
    )
    process.env.AUTH_SECRET = "a-secret-of-this-host-of-32-characters"
    assert.equal((await prepare(["auth-secret"])).size, 0)
    assert.equal(
      process.env.AUTH_SECRET,
      "a-secret-of-this-host-of-32-characters",
    )
  } finally {
    if (before === undefined) delete process.env.AUTH_SECRET
    else process.env.AUTH_SECRET = before
  }
})

// The bench CLI runs with Bun. A Bun child process has a stdin stream with no
// unref(), so a call to it threw in the result handler, and the run waited
// forever for a prerequisite.
test("a run under Bun gets the result of a prerequisite and exits", () => {
  const result = spawnSync("bun", [prerequisites, "auth-secret"], {
    encoding: "utf8",
    timeout: 30_000,
  })
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, "ready auth-secret\n")
})
