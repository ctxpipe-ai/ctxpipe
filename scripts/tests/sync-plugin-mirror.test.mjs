import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, afterEach, before, test } from "node:test"

import { http, HttpResponse } from "msw"
import { setupServer } from "msw/node"

import { syncPluginMirror } from "../ci/sync-plugin-mirror.mjs"

// GitHub is an outside service: msw answers the calls of its git data API
// with an in-memory mirror repository.
const server = setupServer()
before(() => server.listen({ onUnhandledFrame: "error" }))
afterEach(() => server.resetHandlers())
after(() => server.close())

const api = "https://api.github.example.test"
const mirror = "ctxpipe-ai/claude-plugin"
const token = "test-token"

// A checkout with the plugin, the LICENSE, and a file outside the plugin.
function checkout() {
  const dir = mkdtempSync(join(tmpdir(), "ctxpipe-mirror-"))
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      { cwd: dir, encoding: "utf8" },
    ).trim()
  const files = {
    "LICENSE": "MIT License\n",
    "README.md": "# The monorepo\n",
    "plugins/ctxpipe/.claude-plugin/plugin.json": '{ "name": "ctxpipe" }\n',
    "plugins/ctxpipe/README.md": "# ctxpipe plugin\n",
    "plugins/ctxpipe/skills/ctxpipe-context/SKILL.md": "---\nname: x\n---\n",
    "plugins/ctxpipe/bin/run.sh": "#!/bin/sh\n",
  }
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  chmodSync(join(dir, "plugins/ctxpipe/bin/run.sh"), 0o755)
  git("init", "-q")
  git("add", "-A")
  git("commit", "-q", "-m", "first")
  return { dir, git }
}

// The mirror: content-addressed blobs, trees and commits, and one branch.
// A tree's sha comes from its entries, so the same files give the same tree.
function fakeMirror({ empty = false } = {}) {
  const sha = (value) =>
    createHash("sha1").update(JSON.stringify(value)).digest("hex")
  const blobs = new Map()
  const trees = new Map()
  const commits = new Map()
  const state = { head: null, writes: 0, authorized: true }
  if (!empty) {
    const readme = sha("readme")
    blobs.set(readme, "# placeholder\n")
    const tree = [{ path: "README.md", mode: "100644", type: "blob", sha: readme }]
    const treeSha = sha(tree)
    trees.set(treeSha, tree)
    state.head = sha({ tree: treeSha, parents: [] })
    commits.set(state.head, { tree: treeSha, parents: [], message: "Initial" })
  }
  const base = `${api}/repos/${mirror}`
  const auth = (request) => {
    if (request.headers.get("authorization") !== `Bearer ${token}`)
      state.authorized = false
  }
  server.use(
    http.get(base, ({ request }) => {
      auth(request)
      return HttpResponse.json({ default_branch: "main" })
    }),
    http.get(`${base}/git/ref/heads/main`, () =>
      state.head
        ? HttpResponse.json({ object: { sha: state.head } })
        : HttpResponse.json({ message: "Git Repository is empty." }, { status: 409 }),
    ),
    http.get(`${base}/git/commits/:sha`, ({ params }) =>
      HttpResponse.json({ tree: { sha: commits.get(params.sha).tree } }),
    ),
    http.post(`${base}/git/blobs`, async ({ request }) => {
      auth(request)
      const { content, encoding } = await request.json()
      assert.equal(encoding, "base64")
      const text = Buffer.from(content, "base64").toString("utf8")
      const blob = sha(text)
      blobs.set(blob, text)
      return HttpResponse.json({ sha: blob }, { status: 201 })
    }),
    http.post(`${base}/git/trees`, async ({ request }) => {
      const { tree, base_tree } = await request.json()
      assert.equal(base_tree, undefined)
      const sorted = [...tree].sort((a, b) => a.path.localeCompare(b.path))
      const treeSha = sha(sorted)
      trees.set(treeSha, sorted)
      return HttpResponse.json({ sha: treeSha }, { status: 201 })
    }),
    http.post(`${base}/git/commits`, async ({ request }) => {
      const commit = await request.json()
      const commitSha = sha(commit)
      commits.set(commitSha, commit)
      return HttpResponse.json({ sha: commitSha }, { status: 201 })
    }),
    http.patch(`${base}/git/refs/heads/main`, async ({ request }) => {
      auth(request)
      const { sha: next, force } = await request.json()
      assert.equal(force, false)
      // A fast-forward only: the new commit has the old head as its parent.
      if (!commits.get(next).parents.includes(state.head))
        return HttpResponse.json({ message: "Update is not a fast forward" }, { status: 422 })
      state.head = next
      state.writes += 1
      return HttpResponse.json({ object: { sha: next } })
    }),
  )
  // The files of the head commit, with their mode and text.
  const files = () =>
    Object.fromEntries(
      trees
        .get(commits.get(state.head).tree)
        .map(({ path, mode, sha: blob }) => [path, { mode, text: blobs.get(blob) }]),
    )
  return { state, commits, files }
}

test("the first sync puts the plugin at the root of the mirror, with the LICENSE and the file modes", async () => {
  const { dir, git } = checkout()
  const mirrorRepo = fakeMirror()
  const before = mirrorRepo.state.head
  const result = await syncPluginMirror({ root: dir, token, mirror, api })

  assert.equal(result.changed, true)
  assert.equal(result.source, git("rev-parse", "HEAD"))
  assert.equal(mirrorRepo.state.authorized, true)
  assert.deepEqual(mirrorRepo.files(), {
    ".claude-plugin/plugin.json": { mode: "100644", text: '{ "name": "ctxpipe" }\n' },
    "LICENSE": { mode: "100644", text: "MIT License\n" },
    "README.md": { mode: "100644", text: "# ctxpipe plugin\n" },
    "bin/run.sh": { mode: "100755", text: "#!/bin/sh\n" },
    "skills/ctxpipe-context/SKILL.md": { mode: "100644", text: "---\nname: x\n---\n" },
  })
  const commit = mirrorRepo.commits.get(mirrorRepo.state.head)
  assert.deepEqual(commit.parents, [before])
  assert.match(commit.message, new RegExp(`ctxpipe-ai/ctxpipe@${result.source}`))
})

test("a sync without a plugin change writes no commit", async () => {
  const { dir, git } = checkout()
  const mirrorRepo = fakeMirror()
  await syncPluginMirror({ root: dir, token, mirror, api })
  const synced = mirrorRepo.state.head

  // A change outside the plugin is not a plugin change.
  writeFileSync(join(dir, "README.md"), "# Changed\n")
  git("commit", "-q", "-am", "outside")
  const result = await syncPluginMirror({ root: dir, token, mirror, api })

  assert.equal(result.changed, false)
  assert.equal(mirrorRepo.state.head, synced)
  assert.equal(mirrorRepo.state.writes, 1)
})

test("a file removed from the plugin leaves the mirror, in a fast-forward commit", async () => {
  const { dir, git } = checkout()
  const mirrorRepo = fakeMirror()
  await syncPluginMirror({ root: dir, token, mirror, api })
  const synced = mirrorRepo.state.head

  rmSync(join(dir, "plugins/ctxpipe/bin/run.sh"))
  git("commit", "-q", "-am", "remove")
  const result = await syncPluginMirror({ root: dir, token, mirror, api })

  assert.equal(result.changed, true)
  assert.equal("bin/run.sh" in mirrorRepo.files(), false)
  assert.deepEqual(mirrorRepo.commits.get(mirrorRepo.state.head).parents, [synced])
})

test("an empty mirror fails with the step that fixes it", async () => {
  const { dir } = checkout()
  fakeMirror({ empty: true })
  await assert.rejects(
    syncPluginMirror({ root: dir, token, mirror, api }),
    /has no commit on main\. Create it with a README/,
  )
})

// A symlink in the plugin is published as its link text (mode 120000), never
// as the file it points to: a link to a runner file such as /proc/self/environ
// must not upload that file into the public mirror.
test("a symlink is synced as its link text, not as the file it points to", async () => {
  const { dir, git } = checkout()
  const outside = join(dir, "outside-secret.txt")
  writeFileSync(outside, "GH_TOKEN=do-not-publish\n")
  symlinkSync(outside, join(dir, "plugins/ctxpipe/link"))
  git("add", "plugins/ctxpipe/link")
  git("commit", "-q", "-m", "link")
  const mirrorRepo = fakeMirror()
  await syncPluginMirror({ root: dir, token, mirror, api })

  assert.deepEqual(mirrorRepo.files().link, { mode: "120000", text: outside })
  assert.equal(
    Object.values(mirrorRepo.files()).some(({ text }) => text.includes("do-not-publish")),
    false,
  )
})

test("a file name with a tab keeps its whole name in the mirror", async () => {
  const { dir, git } = checkout()
  writeFileSync(join(dir, "plugins/ctxpipe/a\tb.md"), "tab\n")
  git("add", "-A")
  git("commit", "-q", "-m", "tab")
  const mirrorRepo = fakeMirror()
  await syncPluginMirror({ root: dir, token, mirror, api })

  assert.deepEqual(mirrorRepo.files()["a\tb.md"], { mode: "100644", text: "tab\n" })
  assert.equal("a" in mirrorRepo.files(), false)
})
