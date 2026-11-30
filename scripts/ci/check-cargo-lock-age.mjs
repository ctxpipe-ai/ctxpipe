import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { gunzipSync } from "node:zlib"

// The age rule of the Rust crates (ADR-077, decision 2), as
// `minimumReleaseAge` in pnpm-workspace.yaml for npm. For each tracked
// Cargo.lock that the change alters (against the merge base with
// origin/main):
// - a crate version that the change adds must be on crates.io for 7 days;
// - each entry must come from crates.io: a git source or another registry
//   has no publish date. An entry without a source is the package itself or
//   a path dependency, and Cargo.toml must keep each path dependency inside
//   the package folder;
// - the check lists each added crate that has a build script or is a
//   procedural macro, so that the review sees the new code that runs at
//   build time.
// A pass stays true: a crate only gets older. Usage: check-cargo-lock-age.mjs

const crates = "https://crates.io"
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
export function parseLock(text) {
  return text
    .split(/^\[\[package\]\]$/m)
    .slice(1)
    .map((block) => {
      const field = (name) =>
        block.match(new RegExp(`^${name} = "([^"]*)"$`, "m"))?.[1]
      return {
        name: field("name"),
        version: field("version"),
        source: field("source"),
        checksum: field("checksum"),
      }
    })
}

// The `path` of each dependency in the dependency tables of a Cargo.toml.
function pathDependencies(manifest) {
  const paths = []
  let inDependencies = false
  for (const line of manifest.split("\n")) {
    const header = line.match(/^\s*\[([^\]]+)\]/)
    if (header)
      inDependencies = /(^|\.)(dev-|build-)?dependencies(\.|$)/.test(header[1])
    const path = line.match(/\bpath\s*=\s*"([^"]+)"/)
    if (inDependencies && path) paths.push(path[1])
  }
  return paths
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
  const build = manifest.match(/^build\s*=\s*(\S+)/m)?.[1]
  if (
    build
      ? build !== "false"
      : files.some((file) => /^[^/]+\/build\.rs$/.test(file))
  )
    reasons.push("build script")
  if (/^proc[-_]macro\s*=\s*true/m.test(manifest))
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
  const locks = git(root, "ls-files", "-z", "--", ":(glob)**/Cargo.lock")
    .split("\0")
    .filter(Boolean)
  let requests = 0
  for (const lock of locks) {
    const text = readFileSync(join(root, lock), "utf8")
    let before = ""
    try {
      before = git(root, "show", `${base}:${lock}`)
    } catch {
      // A new Cargo.lock: each entry is new.
    }
    if (text === before) continue
    const folder = dirname(lock)
    for (const path of pathDependencies(
      readFileSync(join(root, folder, "Cargo.toml"), "utf8"),
    )) {
      const target = relative(join(root, folder), resolve(root, folder, path))
      if (target.startsWith("..") || target === "")
        problems.push(
          `${folder}/Cargo.toml: the path dependency "${path}" is outside ${folder}`,
        )
    }
    const known = new Set(
      parseLock(before).map(({ name, version }) => `${name}@${version}`),
    )
    for (const entry of parseLock(text)) {
      const id = `${entry.name}@${entry.version}`
      if (entry.source && !cratesIo.has(entry.source)) {
        problems.push(
          `${lock}: ${id} comes from ${entry.source}, not from crates.io, so it has no publish date`,
        )
        continue
      }
      if (!entry.source || known.has(id)) continue
      if (requests++ > 0) await new Promise((done) => setTimeout(done, delayMs))
      const api = `${crates}/api/v1/crates/${entry.name}/${entry.version}`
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
