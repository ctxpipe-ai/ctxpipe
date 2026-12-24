import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, afterEach, before, test } from "node:test"

import { http, HttpResponse } from "msw"
import { setupServer } from "msw/node"

import { check } from "../ci/check-release-assets-age.mjs"

// GitHub is an outside service: msw answers its HTTP calls. An unhandled
// request fails the test, so a test also proves which releases the check
// asks for.
const server = setupServer()
before(() => server.listen({ onUnhandledRequest: "error" }))
afterEach(() => server.resetHandlers())
after(() => server.close())

const now = Date.parse("2026-12-01T00:00:00Z")
const daysAgo = (days) => new Date(now - days * 86_400_000).toISOString()
const manifest = "apps/codesearch/release-assets.txt"
const download = (repo, tag, asset) =>
  `https://github.com/${repo}/releases/download/${tag}/${asset}`
const entry = (name, url, sha = "0".repeat(64)) => `${name}\t${sha}\t${url}\n`

function git(dir, ...args) {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim()
}

/** A repository whose base commit pins `before`; the work tree pins `after`. */
function repository(before, after) {
  const dir = mkdtempSync(join(tmpdir(), "ctxpipe-release-assets-age-"))
  git(dir, "init", "--quiet", "--initial-branch=main")
  git(dir, "config", "user.email", "ci@example.test")
  git(dir, "config", "user.name", "CI")
  mkdirSync(dirname(join(dir, manifest)), { recursive: true })
  writeFileSync(join(dir, manifest), `# file  sha256  url\n${before}`)
  git(dir, "add", "--all")
  git(dir, "commit", "--quiet", "-m", "base")
  const base = git(dir, "rev-parse", "HEAD")
  writeFileSync(join(dir, manifest), `# file  sha256  url\n${after}`)
  return { dir, base, done: () => rmSync(dir, { recursive: true }) }
}

/**
 * GitHub serves the release `tag` of `repo`, with these assets. Each asset
 * has the SHA-256 digest `sha`, the default checksum of `entry`.
 */
function onGitHub(repo, tag, published, assets, sha = "0".repeat(64)) {
  server.use(
    http.get(
      `https://api.github.com/repos/${repo}/releases/tags/${tag}`,
      () =>
        HttpResponse.json({
          tag_name: tag,
          published_at: published,
          assets: Object.entries(assets).map(([name, updated]) => ({
            name,
            updated_at: updated,
            digest: `sha256:${sha}`,
          })),
        }),
    ),
  )
}

const tool = download("example/tool", "1.0.0", "tool-linux-arm64.tar.gz")
const kept = entry("kept", download("example/kept", "v2", "kept.tar.gz"))

test("passes a pin whose release and asset are 7 days old, and asks only for added URLs", async () => {
  const repo = repository(kept, kept + entry("tool-arm64.tar.gz", tool))
  onGitHub("example/tool", "1.0.0", daysAgo(12), {
    "tool-linux-x86_64.tar.gz": daysAgo(1),
    "tool-linux-arm64.tar.gz": daysAgo(7),
  })
  try {
    assert.deepEqual(await check({ root: repo.dir, base: repo.base, now }), [])
  } finally {
    repo.done()
  }
})

test("fails a new release, and an old release with a replaced asset", async () => {
  const fresh = download("example/fresh", "2.0.0", "fresh.tar.gz")
  const repo = repository(
    "",
    entry("tool-arm64.tar.gz", tool) + entry("fresh.tar.gz", fresh),
  )
  onGitHub("example/tool", "1.0.0", daysAgo(30), {
    "tool-linux-arm64.tar.gz": daysAgo(2),
  })
  onGitHub("example/fresh", "2.0.0", daysAgo(3), {
    "fresh.tar.gz": daysAgo(3),
  })
  try {
    assert.deepEqual(await check({ root: repo.dir, base: repo.base, now }), [
      `${manifest}: the asset ${tool} was published on ${daysAgo(2)}, 2.0 days ago; it must be on GitHub for 7 days`,
      `${manifest}: the release example/fresh 2.0.0 was published on ${daysAgo(3)}, 3.0 days ago; it must be on GitHub for 7 days`,
      `${manifest}: the asset ${fresh} was published on ${daysAgo(3)}, 3.0 days ago; it must be on GitHub for 7 days`,
    ])
  } finally {
    repo.done()
  }
})

test("fails a missing asset, a missing release and a URL that is not a release download", async () => {
  const gone = download("example/gone", "0.1.0", "gone.tar.gz")
  const plain = "https://example.test/files/tool.tar.gz"
  const repo = repository(
    "",
    entry("tool", tool) + entry("gone", gone) + entry("plain", plain),
  )
  onGitHub("example/tool", "1.0.0", daysAgo(30), {
    "tool-linux-x86_64.tar.gz": daysAgo(30),
  })
  server.use(
    http.get(
      "https://api.github.com/repos/example/gone/releases/tags/0.1.0",
      () => new HttpResponse(null, { status: 404 }),
    ),
  )
  try {
    assert.deepEqual(await check({ root: repo.dir, base: repo.base, now }), [
      `${manifest}: ${tool}: the release example/tool 1.0.0 has no asset tool-linux-arm64.tar.gz`,
      `${manifest}: ${gone}: the release example/gone 0.1.0 could not be read (https://api.github.com/repos/example/gone/releases/tags/0.1.0: HTTP 404)`,
      `${manifest}: ${plain} is not a GitHub release download, so it has no publish date`,
    ])
  } finally {
    repo.done()
  }
})

test("checks a known URL again when only its checksum changes", async () => {
  // The asset was replaced in an old release; the PR takes the new checksum.
  const repo = repository(
    entry("tool-arm64.tar.gz", tool),
    entry("tool-arm64.tar.gz", tool, "1".repeat(64)),
  )
  onGitHub(
    "example/tool",
    "1.0.0",
    daysAgo(60),
    { "tool-linux-arm64.tar.gz": daysAgo(1) },
    "1".repeat(64),
  )
  try {
    assert.deepEqual(await check({ root: repo.dir, base: repo.base, now }), [
      `${manifest}: the asset ${tool} was published on ${daysAgo(1)}, 1.0 days ago; it must be on GitHub for 7 days`,
    ])
  } finally {
    repo.done()
  }
})

test("reads rows as the downloader does, and rejects a row it cannot read", async () => {
  // fetch-releases.sh joins repeated tabs and drops tabs at the ends, so it
  // downloads this asset: the check must see it too.
  const sha = "2".repeat(64)
  const repo = repository(
    "",
    `\ttool-arm64.tar.gz\t\t${sha}\t\t${tool}\t\n` +
      "\t# a comment after a tab\n" +
      "broken\tnot-a-checksum\thttps://example.test/x\n" +
      `nourl\t${sha}\n`,
  )
  onGitHub(
    "example/tool",
    "1.0.0",
    daysAgo(2),
    { "tool-linux-arm64.tar.gz": daysAgo(2) },
    sha,
  )
  try {
    assert.deepEqual(await check({ root: repo.dir, base: repo.base, now }), [
      `${manifest}: the row "broken\\tnot-a-checksum\\thttps://example.test/x" has no name, SHA-256 and URL`,
      `${manifest}: the row "nourl\\t${sha}" has no name, SHA-256 and URL`,
      `${manifest}: the release example/tool 1.0.0 was published on ${daysAgo(2)}, 2.0 days ago; it must be on GitHub for 7 days`,
      `${manifest}: the asset ${tool} was published on ${daysAgo(2)}, 2.0 days ago; it must be on GitHub for 7 days`,
    ])
  } finally {
    repo.done()
  }
})

test("fails an asset whose SHA-256 on GitHub is not the pinned one, or that has none", async () => {
  // The pin names a checksum, but GitHub serves other bytes: a pass would
  // check the age of an asset that the image build does not download.
  const other = download("example/other", "1.0.0", "other.tar.gz")
  const repo = repository(
    "",
    entry("tool-arm64.tar.gz", tool) + entry("other.tar.gz", other),
  )
  onGitHub(
    "example/tool",
    "1.0.0",
    daysAgo(30),
    { "tool-linux-arm64.tar.gz": daysAgo(30) },
    "3".repeat(64),
  )
  server.use(
    http.get(
      "https://api.github.com/repos/example/other/releases/tags/1.0.0",
      () =>
        HttpResponse.json({
          published_at: daysAgo(30),
          assets: [{ name: "other.tar.gz", updated_at: daysAgo(30) }],
        }),
    ),
  )
  try {
    assert.deepEqual(await check({ root: repo.dir, base: repo.base, now }), [
      `${manifest}: ${tool}: GitHub gives the asset the digest sha256:${"3".repeat(64)}, not the pinned sha256:${"0".repeat(64)}`,
      `${manifest}: ${other}: GitHub gives the asset no digest, so its bytes cannot be compared with the pinned sha256:${"0".repeat(64)}`,
    ])
  } finally {
    repo.done()
  }
})

test("exempts the indexer releases of this repository", async () => {
  const own = download(
    "ctxpipe-ai/ctxpipe",
    "codesearch-indexers-0123456789ab",
    "scip-ruby-linux-arm64",
  )
  const repo = repository("", entry("scip-ruby-arm64", own))
  try {
    // No handler: a request to GitHub fails the test.
    assert.deepEqual(await check({ root: repo.dir, base: repo.base, now }), [])
  } finally {
    repo.done()
  }
})

test("sends the token to GitHub when there is one", async () => {
  const repo = repository("", entry("tool-arm64.tar.gz", tool))
  let authorization
  server.use(
    http.get(
      "https://api.github.com/repos/example/tool/releases/tags/1.0.0",
      ({ request }) => {
        authorization = request.headers.get("authorization")
        return HttpResponse.json({
          published_at: daysAgo(10),
          assets: [
            {
              name: "tool-linux-arm64.tar.gz",
              updated_at: daysAgo(10),
              digest: `sha256:${"0".repeat(64)}`,
            },
          ],
        })
      },
    ),
  )
  try {
    assert.deepEqual(
      await check({ root: repo.dir, base: repo.base, now, token: "t0ken" }),
      [],
    )
    assert.equal(authorization, "Bearer t0ken")
  } finally {
    repo.done()
  }
})
