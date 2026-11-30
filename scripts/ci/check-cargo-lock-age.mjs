import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { gunzipSync } from "node:zlib"

import { parse as parseToml } from "smol-toml"

// The age rule of the Rust crates (ADR-077, decision 2), as
// `minimumReleaseAge` in pnpm-workspace.yaml for npm. For each tracked
// Cargo.lock that the change alters (against the merge base with
// origin/main):
// - a crate version that the change adds must be on crates.io for 7 days;
// - each entry must come from crates.io: a git source or another registry
//   has no publish date. An entry without a source is the package itself or
//   a path dependency;
// - the check lists each added crate that has a build script or is a
//   procedural macro, so that the review sees the new code that runs at
//   build time.
// For each Cargo.toml next to a tracked Cargo.lock, also when the lockfile
// did not change, each path of the manifest must be inside the package
// folder: the path of a dependency, a [patch] or a [replace] entry, a target
// and a build script. The rule applies to the manifests of the path
// dependencies too. Cargo does not record the folder of a path dependency in
// Cargo.lock. A path is checked after its symbolic links are resolved.
// - the repository has no Cargo configuration file (`.cargo/config` or
//   `.cargo/config.toml`): its [patch], `paths` or [source] entries can
//   take code from outside a package.
// - no Cargo.toml is in a folder above a package folder: it can make a
//   parent workspace with its own Cargo.lock and [patch] entries.
// A pass stays true: a crate only gets older. Usage: check-cargo-lock-age.mjs

const days = 7
const cratesIo = new Set([
  "registry+https://github.com/rust-lang/crates.io-index",
  "sparse+https://index.crates.io/",
])
// crates.io asks each client for a User-Agent, and at most one API request
// each second (its data access policy).
const headers = {
  "User-Agent": "ctxpipe-ci (https://github.com/ctxpipe-ai/ctxpipe)",
}

// Git without its stderr: `git show` of a new file fails, and the check
// catches that failure.
const git = (root, ...args) =>
  execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "ignore"],
  })

// The [[package]] entries of a Cargo.lock.
const parseLock = (text) => parseToml(text).package ?? []

// Each path of a parsed Cargo.toml: each string value of a `path` key in any
// table (dependencies, [patch], [replace], [lib], [[bin]] and the other
// targets), with `package.build` and `package.workspace`.
function manifestPaths(manifest) {
  const paths = []
  const walk = (value) => {
    if (Array.isArray(value)) value.forEach(walk)
    else if (value && typeof value === "object")
      for (const [key, item] of Object.entries(value))
        if (key === "path" && typeof item === "string") paths.push(item)
        else walk(item)
  }
  walk(manifest)
  for (const key of ["build", "workspace"])
    if (typeof manifest.package?.[key] === "string")
      paths.push(manifest.package[key])
  return paths
}

// The problems of the paths of the Cargo.toml in `folder` (repo-relative),
// and of the manifests of its path dependencies: each path must be inside
// `folder`.
function pathProblems(root, folder) {
  const problems = []
  // The real path: a symbolic link inside the package can point outside it.
  // A path that does not exist gets the real path of its nearest folder.
  const real = (path) => {
    const missing = []
    while (!existsSync(path)) {
      missing.unshift(basename(path))
      path = dirname(path)
    }
    return join(realpathSync(path), ...missing)
  }
  const package_ = real(resolve(root, folder))
  const seen = new Set()
  const visit = (directory) => {
    if (seen.has(directory)) return
    seen.add(directory)
    const file = join(directory, "Cargo.toml")
    for (const path of manifestPaths(parseToml(readFileSync(file, "utf8")))) {
      const target = real(resolve(directory, path))
      const inside = relative(package_, target)
      // Only a ".." component goes out: "..cache" is a folder name.
      if (
        inside.split(sep)[0] === ".." ||
        resolve(package_, inside) !== target
      )
        problems.push(
          `${relative(real(root), file)}: the path "${path}" is outside ${folder}`,
        )
      else if (existsSync(join(target, "Cargo.toml"))) visit(target)
    }
  }
  visit(package_)
  return problems
}

// The paths of the files in a .crate archive (a gzipped tar), with the text
// of its Cargo.toml.
function crateFiles(bytes) {
  const tar = gunzipSync(bytes)
  const files = []
  let manifest = ""
  let longName
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const text = (start, length) =>
      header
        .subarray(start, start + length)
        .toString("utf8")
        .replace(/\0.*$/s, "")
    const size = parseInt(text(124, 12).trim() || "0", 8)
    const type = text(156, 1)
    const body = tar.subarray(offset + 512, offset + 512 + size)
    const prefix = text(345, 155)
    const name =
      longName ?? (prefix ? `${prefix}/${text(0, 100)}` : text(0, 100))
    longName = undefined
    if (type === "x")
      longName = body.toString("utf8").match(/\d+ path=([^\n]*)\n/)?.[1]
    else if (type === "L")
      longName = body.toString("utf8").replace(/\0.*$/s, "")
    else if (type === "0" || type === "") {
      files.push(name)
      if (/^[^/]+\/Cargo\.toml$/.test(name)) manifest = body.toString("utf8")
    }
    offset += 512 + Math.ceil(size / 512) * 512
  }
  return { files, manifest }
}

// Why a crate runs code at build time, or undefined.
function buildTimeCode({ files, manifest }) {
  const reasons = []
  const { package: package_ = {}, lib = {} } = parseToml(manifest)
  if (
    package_.build === undefined
      ? files.some((file) => /^[^/]+\/build\.rs$/.test(file))
      : package_.build !== false
  )
    reasons.push("build script")
  if (lib["proc-macro"] === true || lib.proc_macro === true)
    reasons.push("procedural macro")
  return reasons.length ? reasons.join(", ") : undefined
}

const fetchOk = async (url) => {
  const response = await fetch(url, { headers })
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
  return response
}

// Checks each tracked Cargo.lock that differs from `base`. Returns the
// problems and the added crates that run code at build time. `delayMs` is
// the wait between two API requests.
export async function check({ root, base, now = Date.now(), delayMs = 1000 }) {
  const problems = []
  const buildTime = []
  const tracked = (pattern) =>
    git(root, "ls-files", "-z", "--", `:(glob)${pattern}`)
      .split("\0")
      .filter(Boolean)
  for (const config of [
    ...tracked("**/.cargo/config"),
    ...tracked("**/.cargo/config.toml"),
  ])
    problems.push(
      `${config}: a Cargo configuration file can take code from outside a package; the repository has none`,
    )
  const locks = tracked("**/Cargo.lock")
  // A Cargo.toml above a package folder can make a parent workspace: Cargo
  // then uses its Cargo.lock and its [patch] entries for the package.
  const manifests = new Set(tracked("**/Cargo.toml"))
  for (const lock of locks) {
    const parts = dirname(lock).split("/")
    for (let index = 0; index < parts.length; index++) {
      const file = [...parts.slice(0, index), "Cargo.toml"].join("/")
      if (manifests.has(file))
        problems.push(
          `${file}: a Cargo.toml above ${dirname(lock)} can make a parent workspace; each Cargo package is its own workspace`,
        )
    }
  }
  let requests = 0
  for (const lock of locks) {
    const text = readFileSync(join(root, lock), "utf8")
    let before = ""
    try {
      before = git(root, "show", `${base}:${lock}`)
    } catch {
      // A new Cargo.lock: each entry is new.
    }
    problems.push(...pathProblems(root, dirname(lock)))
    if (text === before) continue
    // The source is part of the identity: a path dependency that becomes a
    // crates.io crate of the same name and version is a new crate.
    const identity = ({ name, version, source }) =>
      `${name}@${version} ${source ?? "path"}`
    const known = new Set(parseLock(before).map(identity))
    for (const entry of parseLock(text)) {
      const id = `${entry.name}@${entry.version}`
      if (typeof entry.name !== "string" || typeof entry.version !== "string") {
        problems.push(`${lock}: an entry has no name or no version`)
        continue
      }
      if (entry.source !== undefined && !cratesIo.has(entry.source)) {
        problems.push(
          `${lock}: ${id} comes from ${entry.source}, not from crates.io, so it has no publish date`,
        )
        continue
      }
      if (!entry.source || known.has(identity(entry))) continue
      if (requests++ > 0) await new Promise((done) => setTimeout(done, delayMs))
      const api = `https://crates.io/api/v1/crates/${entry.name}/${entry.version}`
      const { version } = await (await fetchOk(api)).json()
      const age = (now - Date.parse(version.created_at)) / 86_400_000
      if (age < days)
        problems.push(
          `${lock}: ${id} was published on ${version.created_at}, ${age.toFixed(1)} days ago; a new crate version must be on crates.io for ${days} days`,
        )
      const bytes = Buffer.from(
        await (await fetchOk(`${api}/download`)).arrayBuffer(),
      )
      const sha = createHash("sha256").update(bytes).digest("hex")
      if (sha !== entry.checksum) {
        problems.push(
          `${lock}: the download of ${id} has the SHA-256 ${sha}, not the checksum of the lockfile`,
        )
        continue
      }
      const reason = buildTimeCode(crateFiles(bytes))
      if (reason) buildTime.push(`${lock}: ${id} (${reason})`)
    }
  }
  return { problems, buildTime }
}

async function main() {
  const root = git(process.cwd(), "rev-parse", "--show-toplevel").trim()
  let base
  try {
    base = git(root, "merge-base", "HEAD", "origin/main").trim()
  } catch {
    console.log("No merge base with origin/main. Run: git fetch origin main")
    return 1
  }
  const { problems, buildTime } = await check({ root, base })
  if (buildTime.length) {
    console.log(
      "Added crates that run code at build time (read them in the review):",
    )
    for (const line of buildTime) console.log(`  ${line}`)
  }
  for (const line of problems) console.log(line)
  return problems.length ? 1 : 0
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  process.exitCode = await main()
