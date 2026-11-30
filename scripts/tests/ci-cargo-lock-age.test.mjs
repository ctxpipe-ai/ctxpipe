import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, afterEach, before, test } from "node:test"

import { http, HttpResponse } from "msw"
import { setupServer } from "msw/node"

import { check } from "../ci/check-cargo-lock-age.mjs"

// crates.io is an outside service: msw answers its HTTP calls. An unhandled
// request fails the test, so a test also proves which crates the check asks
// for.
const server = setupServer()
before(() => server.listen({ onUnhandledFrame: "error" }))
afterEach(() => server.resetHandlers())
after(() => server.close())

const now = Date.parse("2026-12-01T00:00:00Z")
const daysAgo = (days) => new Date(now - days * 86_400_000).toISOString()
const registry = "registry+https://github.com/rust-lang/crates.io-index"

function git(dir, ...args) {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim()
}

/** A repository with one Rust package. `commit` writes files and commits. */
function repository() {
  const dir = mkdtempSync(join(tmpdir(), "ctxpipe-cargo-lock-age-"))
  git(dir, "init", "--quiet", "--initial-branch=main")
  git(dir, "config", "user.email", "ci@example.test")
  git(dir, "config", "user.name", "CI")
  const commit = (files) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true })
      writeFileSync(join(dir, path), content)
    }
    git(dir, "add", "--all")
    git(dir, "commit", "--quiet", "-m", "change")
    return git(dir, "rev-parse", "HEAD")
  }
  return { dir, commit }
}

/** A .crate archive with these files, and its SHA-256. */
function crateArchive(name, version, files) {
  const work = mkdtempSync(join(tmpdir(), "ctxpipe-crate-"))
  const folder = `${name}-${version}`
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(work, folder, path)), { recursive: true })
    writeFileSync(join(work, folder, path), content)
  }
  execFileSync("tar", ["-czf", "crate.crate", folder], {
    cwd: work,
    // No AppleDouble files from the macOS tar.
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  })
  const bytes = readFileSync(join(work, "crate.crate"))
  rmSync(work, { recursive: true })
  return { bytes, sha: createHash("sha256").update(bytes).digest("hex") }
}

/** crates.io serves the crate, published `age` days ago. Returns its lock entry. */
function onCratesIo(name, version, age, files = {}) {
  const { bytes, sha } = crateArchive(name, version, {
    "Cargo.toml": `[package]\nname = "${name}"\nversion = "${version}"\n`,
    "src/lib.rs": "",
    ...files,
  })
  const api = `https://crates.io/api/v1/crates/${name}/${version}`
  server.use(
    http.get(api, () =>
      HttpResponse.json({
        version: { crate: name, num: version, created_at: daysAgo(age) },
      }),
    ),
    http.get(`${api}/download`, () => new HttpResponse(bytes)),
  )
  return lockEntry(name, version, registry, sha)
}

function lockEntry(name, version, source, checksum) {
  return [
    "[[package]]",
    `name = "${name}"`,
    `version = "${version}"`,
    ...(source ? [`source = "${source}"`] : []),
    ...(checksum ? [`checksum = "${checksum}"`] : []),
  ].join("\n")
}

const lock = (...entries) =>
  ["version = 4", lockEntry("tool", "0.1.0"), ...entries].join("\n\n") + "\n"
const manifest =
  '[package]\nname = "tool"\nversion = "0.1.0"\n\n[dependencies]\n'

test("a lockfile without a change makes no request", async () => {
  const { dir, commit } = repository()
  const base = commit({
    "packages/tool/Cargo.toml": manifest,
    "packages/tool/Cargo.lock": lock(
      lockEntry("young", "1.0.0", registry, "00"),
    ),
  })
  const result = await check({ root: dir, base, now, delayMs: 0 })
  assert.deepEqual(result, { problems: [], buildTime: [] })
})

test("an added crate passes at 7 days, and the check lists the code that runs at build time", async () => {
  const { dir, commit } = repository()
  const kept = lockEntry("kept", "1.0.0", registry, "00")
  const base = commit({
    "packages/tool/Cargo.toml": manifest,
    "packages/tool/Cargo.lock": lock(kept),
  })
  commit({
    "packages/tool/Cargo.lock": lock(
      kept,
      onCratesIo("plain", "1.0.0", 30),
      onCratesIo("with-build", "2.1.0", 7, { "build.rs": "fn main() {}\n" }),
      onCratesIo("derive", "1.0.0", 400, {
        "Cargo.toml":
          '[package]\nname = "derive"\nversion = "1.0.0"\n\n[lib]\nproc-macro = true\n',
      }),
    ),
  })
  const result = await check({ root: dir, base, now, delayMs: 0 })
  assert.deepEqual(result, {
    problems: [],
    buildTime: [
      "packages/tool/Cargo.lock: with-build@2.1.0 (build script)",
      "packages/tool/Cargo.lock: derive@1.0.0 (procedural macro)",
    ],
  })
})

test("an added crate younger than 7 days fails", async () => {
  const { dir, commit } = repository()
  const base = commit({
    "packages/tool/Cargo.toml": manifest,
    "packages/tool/Cargo.lock": lock(),
  })
  commit({ "packages/tool/Cargo.lock": lock(onCratesIo("young", "0.2.0", 2)) })
  const { problems } = await check({ root: dir, base, now, delayMs: 0 })
  assert.equal(problems.length, 1)
  assert.match(
    problems[0],
    /^packages\/tool\/Cargo\.lock: young@0\.2\.0 was published on .*, 2\.0 days ago/,
  )
})

test("a download that does not match the lockfile checksum fails", async () => {
  const { dir, commit } = repository()
  const base = commit({
    "packages/tool/Cargo.toml": manifest,
    "packages/tool/Cargo.lock": lock(),
  })
  const entry = onCratesIo("swapped", "1.0.0", 30).replace(
    /checksum = "\w+"/,
    `checksum = "${"0".repeat(64)}"`,
  )
  commit({ "packages/tool/Cargo.lock": lock(entry) })
  const { problems } = await check({ root: dir, base, now, delayMs: 0 })
  assert.equal(problems.length, 1)
  assert.match(
    problems[0],
    /swapped@1\.0\.0 has the SHA-256 \w+, not the checksum of the lockfile/,
  )
})

test("a source that is not crates.io and a path dependency outside the package fail", async () => {
  const { dir, commit } = repository()
  const base = commit({
    "packages/tool/Cargo.toml": manifest,
    "packages/tool/Cargo.lock": lock(),
  })
  commit({
    "packages/tool/Cargo.toml": `${manifest}inside = { path = "crates/inside" }\noutside = { path = "../other" }\n\n[[bin]]\nname = "tool"\npath = "src/main.rs"\n`,
    "packages/tool/Cargo.lock": lock(
      lockEntry("inside", "0.1.0"),
      lockEntry(
        "from-git",
        "0.3.0",
        "git+https://example.test/from-git?rev=abc#abc",
      ),
      lockEntry(
        "other-registry",
        "1.0.0",
        "sparse+https://registry.example.test/",
      ),
    ),
  })
  const { problems } = await check({ root: dir, base, now, delayMs: 0 })
  assert.deepEqual(problems, [
    'packages/tool/Cargo.toml: the path "../other" is outside packages/tool',
    "packages/tool/Cargo.lock: from-git@0.3.0 comes from git+https://example.test/from-git?rev=abc#abc, not from crates.io, so it has no publish date",
    "packages/tool/Cargo.lock: other-registry@1.0.0 comes from sparse+https://registry.example.test/, not from crates.io, so it has no publish date",
  ])
})

test("each path of a manifest must be inside the package, also when the lockfile does not change", async () => {
  const { dir, commit } = repository()
  const base = commit({
    "packages/tool/Cargo.toml": manifest,
    "packages/tool/Cargo.lock": lock(),
  })
  // Single quotes, a [patch] and a [replace] entry, a build script, and a
  // path dependency inside the package whose own manifest points outside.
  // The lockfile does not change: Cargo does not record these folders in it.
  commit({
    "packages/tool/Cargo.toml": `[package]
name = "tool"
version = "0.1.0"
build = '../build.rs'

[dependencies]
inside = { path = 'crates/inside' }

[patch.crates-io]
patched = { path = '../patched' }

[replace]
"replaced:1.0.0" = { path = "/elsewhere/replaced" }
`,
    "packages/tool/crates/inside/Cargo.toml": `[package]
name = "inside"
version = "0.1.0"

[dependencies]
deeper = { path = "../../../deeper" }
`,
  })
  const { problems } = await check({ root: dir, base, now, delayMs: 0 })
  assert.deepEqual(problems.sort(), [
    'packages/tool/Cargo.toml: the path "../build.rs" is outside packages/tool',
    'packages/tool/Cargo.toml: the path "../patched" is outside packages/tool',
    'packages/tool/Cargo.toml: the path "/elsewhere/replaced" is outside packages/tool',
    'packages/tool/crates/inside/Cargo.toml: the path "../../../deeper" is outside packages/tool',
  ])
})

test("a folder inside the package whose name starts with two dots is inside", async () => {
  const { dir, commit } = repository()
  const base = commit({
    "packages/tool/Cargo.toml": manifest,
    "packages/tool/Cargo.lock": lock(),
  })
  commit({
    "packages/tool/Cargo.toml": `${manifest}dotted = { path = "..cache/dotted" }\n`,
    "packages/tool/..cache/dotted/Cargo.toml":
      '[package]\nname = "dotted"\nversion = "0.1.0"\n',
  })
  const { problems } = await check({ root: dir, base, now, delayMs: 0 })
  assert.deepEqual(problems, [])
})

test("a source in single quotes is a source", async () => {
  const { dir, commit } = repository()
  const base = commit({
    "packages/tool/Cargo.toml": manifest,
    "packages/tool/Cargo.lock": lock(),
  })
  commit({
    "packages/tool/Cargo.lock": `${lock()}\n[[package]]\nname = 'quoted'\nversion = '0.1.0'\nsource = 'git+https://example.test/quoted#abc'\n`,
  })
  const { problems } = await check({ root: dir, base, now, delayMs: 0 })
  assert.deepEqual(problems, [
    "packages/tool/Cargo.lock: quoted@0.1.0 comes from git+https://example.test/quoted#abc, not from crates.io, so it has no publish date",
  ])
})

test("a symbolic link inside the package that points outside it fails", async () => {
  const { dir, commit } = repository()
  const base = commit({
    "packages/tool/Cargo.toml": manifest,
    "packages/tool/Cargo.lock": lock(),
    "packages/other/Cargo.toml":
      '[package]\nname = "other"\nversion = "0.1.0"\n',
  })
  symlinkSync("../other", join(dir, "packages/tool/crates-link"))
  commit({
    "packages/tool/Cargo.toml": `${manifest}other = { path = "crates-link" }\n`,
  })
  const { problems } = await check({ root: dir, base, now, delayMs: 0 })
  assert.deepEqual(problems, [
    'packages/tool/Cargo.toml: the path "crates-link" is outside packages/tool',
  ])
})

test("a path dependency that becomes a crates.io crate of the same version is a new crate", async () => {
  const { dir, commit } = repository()
  const base = commit({
    "packages/tool/Cargo.toml": manifest,
    "packages/tool/Cargo.lock": lock(lockEntry("shared", "1.0.0")),
  })
  const entry = onCratesIo("shared", "1.0.0", 2)
  commit({ "packages/tool/Cargo.lock": lock(entry) })
  const { problems } = await check({ root: dir, base, now, delayMs: 0 })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /shared@1\.0\.0 was published on .*, 2\.0 days ago/)
})

test("a Cargo configuration file in the repository fails", async () => {
  const { dir, commit } = repository()
  const base = commit({
    "packages/tool/Cargo.toml": manifest,
    "packages/tool/Cargo.lock": lock(),
  })
  commit({ ".cargo/config.toml": '[patch.crates-io]\nx = { path = "/x" }\n' })
  const { problems } = await check({ root: dir, base, now, delayMs: 0 })
  assert.deepEqual(problems, [
    ".cargo/config.toml: a Cargo configuration file can take code from outside a package; the repository has none",
  ])
})

test("a Cargo.toml above a package fails", async () => {
  const { dir, commit } = repository()
  const base = commit({
    "packages/tool/Cargo.toml": manifest,
    "packages/tool/Cargo.lock": lock(),
  })
  commit({ "Cargo.toml": '[workspace]\nmembers = ["packages/tool"]\n' })
  const { problems } = await check({ root: dir, base, now, delayMs: 0 })
  assert.deepEqual(problems, [
    "Cargo.toml: a Cargo.toml above packages/tool can make a parent workspace; each Cargo package is its own workspace",
  ])
})
