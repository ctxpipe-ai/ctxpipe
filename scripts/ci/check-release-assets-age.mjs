import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

// The age rule of the release pins of codesearch (ADR-078, decision 5), as
// `minimumReleaseAge` in pnpm-workspace.yaml for npm and
// check-cargo-lock-age.mjs for crates. For each entry that the change adds to
// apps/codesearch/release-assets.txt (against the merge base with origin/main),
// also a known URL with a new checksum, the check reads the GitHub release and
// the entry of the pinned asset. It fails when the release (`published_at`) or
// the asset (`updated_at`) is less than 7 days old, because a release asset can
// be replaced after the release. It also fails when the SHA-256 digest that
// GitHub gives for the asset is not the pinned checksum, or GitHub gives none:
// then the age is not the age of the pinned bytes. It also fails when it cannot
// find the asset, and for a URL that is not a GitHub release download: such a
// file has no publish date. The releases of this repository
// (`codesearch-indexers-*`) are exempt, because the reviewed code of main makes
// them. The answer of GitHub can change after a pass, so the check has no
// cache (`uncached` in scripts/checks/projects.mjs).
// Usage: check-release-assets-age.mjs

const days = 7
const manifest = "apps/codesearch/release-assets.txt"

// Git without its stderr: `git show` of a new file fails, and the check
// catches that failure.
const git = (root, ...args) =>
  execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  })

// The entries of a release-assets.txt, parsed as fetch-releases.sh parses
// them (`IFS=$'\t' read -r name sha url`): a run of tabs is one separator,
// tabs at the start and the end go away, and a row whose name starts with
// `#` is a comment. A row that does not give a name, a SHA-256 and a URL is
// a problem, so that no row that the downloader reads skips the check. The
// key is `<sha256> <url>`: a new checksum of a known URL is a new asset,
// because an asset can be replaced.
function entries(text) {
  const rows = []
  const malformed = []
  for (const line of text.split("\n")) {
    const [name = "", sha = "", ...rest] = line
      .replace(/^\t+|\t+$/g, "")
      .split(/\t+/)
    if (name === "" || name.startsWith("#")) continue
    const url = rest.join("\t")
    if (!/^[0-9a-f]{64}$/.test(sha) || url === "") malformed.push(line)
    else rows.push({ sha, url, key: `${sha} ${url}` })
  }
  return { rows, malformed }
}

// The GitHub token: GITHUB_TOKEN or GH_TOKEN, else the `gh` login of the
// host. Without a token, GitHub allows few API requests from one address.
function githubToken() {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN
  if (token) return token
  try {
    return execFileSync("gh", ["auth", "token"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
  } catch {
    return undefined
  }
}

// Checks each entry that is not in `base`: a new URL, or a known URL with a
// new checksum. Returns the problems.
export async function check({ root, base, now = Date.now(), token }) {
  let before = ""
  try {
    before = git(root, "show", `${base}:${manifest}`)
  } catch {
    // A new manifest: each URL is new.
  }
  const known = new Set(entries(before).rows.map(({ key }) => key))
  const { rows, malformed } = entries(
    readFileSync(join(root, manifest), "utf8"),
  )
  const added = rows
    .filter(({ key, url }) => !known.has(key) && !/^https:\/\/github\.com\/ctxpipe-ai\/ctxpipe\/releases\/download\/codesearch-indexers-[^/]+\/[^/]+$/.test(url))
    .map(({ sha, url }) => ({ sha, url }))
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "ctxpipe-ci (https://github.com/ctxpipe-ai/ctxpipe)",
    ...(token && { Authorization: `Bearer ${token}` }),
  }
  const problems = malformed.map(
    (line) =>
      `${manifest}: the row ${JSON.stringify(line)} has no name, SHA-256 and URL`,
  )
  const ageProblems = (label, date) => {
    const age = (now - Date.parse(date)) / 86_400_000
    if (Number.isNaN(age)) return [`${label} has no publish date`]
    return age >= days
      ? []
      : [
          `${label} was published on ${date}, ${age.toFixed(1)} days ago; it must be on GitHub for ${days} days`,
        ]
  }
  for (const { sha, url } of added) {
    const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/download\/([^/]+)\/([^/]+)$/.exec(url)
    if (!match) {
      problems.push(
        `${manifest}: ${url} is not a GitHub release download, so it has no publish date`,
      )
      continue
    }
    const [, owner, repo, tag, asset] = match
    const api = `https://api.github.com/repos/${owner}/${repo}/releases/tags/${tag}`
    const response = await fetch(api, { headers })
    if (!response.ok) {
      problems.push(
        `${manifest}: ${url}: the release ${owner}/${repo} ${tag} could not be read (${api}: HTTP ${response.status})`,
      )
      continue
    }
    const release = await response.json()
    const entry = (release.assets ?? []).find(
      ({ name }) => name === decodeURIComponent(asset),
    )
    if (!entry) {
      problems.push(
        `${manifest}: ${url}: the release ${owner}/${repo} ${tag} has no asset ${asset}`,
      )
      continue
    }
    if (entry.digest !== `sha256:${sha}`) {
      problems.push(
        entry.digest
          ? `${manifest}: ${url}: GitHub gives the asset the digest ${entry.digest}, not the pinned sha256:${sha}`
          : `${manifest}: ${url}: GitHub gives the asset no digest, so its bytes cannot be compared with the pinned sha256:${sha}`,
      )
      continue
    }
    problems.push(
      ...ageProblems(
        `${manifest}: the release ${owner}/${repo} ${tag}`,
        release.published_at,
      ),
      ...ageProblems(`${manifest}: the asset ${url}`, entry.updated_at),
    )
  }
  return problems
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
  const problems = await check({ root, base, token: githubToken() })
  for (const line of problems) console.log(line)
  return problems.length ? 1 : 0
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  process.exitCode = await main()
