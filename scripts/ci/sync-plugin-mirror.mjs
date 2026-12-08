// Copies the Claude plugin (plugins/ctxpipe) and the LICENSE of this
// repository to the read-only mirror ctxpipe-ai/claude-plugin. The Claude
// plugin directory tracks the mirror: it downloads the archive of the
// repository that it tracks and refuses an archive larger than 50 MiB, and
// the archive of this repository is larger. The plugin files go to the root
// of the mirror, and the LICENSE goes beside them.
//
// The script writes one commit on the default branch of the mirror, as a
// fast-forward, and only when the files changed. It uses only the GitHub REST
// API and reads the blobs of the HEAD commit. It gets no other commit and runs no
// package, so the deploy job that holds the publisher token runs no other
// code (scripts/ci/check-secret-jobs.mjs).
//
// Usage: GH_TOKEN=<token with Contents write on the mirror> node scripts/ci/sync-plugin-mirror.mjs
// The deploy job plugin_mirror (.github/workflows/deploy.yaml) runs it on each
// push to main. The mirror must have a first commit: the git data API of
// GitHub refuses an empty repository.

import { execFileSync } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"

export async function syncPluginMirror({
  root,
  token,
  mirror = "ctxpipe-ai/claude-plugin",
  api = "https://api.github.com",
}) {
  const call = async (method, path, body) => {
    const response = await fetch(`${api}/repos/${mirror}${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: body && JSON.stringify(body),
    })
    if (!response.ok)
      throw new Error(
        `${method} ${mirror}${path}: HTTP ${response.status} ${await response.text()}`,
      )
    return response.json()
  }
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" })

  // Each file of the plugin in the HEAD commit, with its mode and blob, and
  // the LICENSE. The script reads each blob from git by its id and never the
  // file on disk: a symlink stays its link text and cannot make the script
  // read and publish a file of the runner.
  const plugin = "plugins/ctxpipe/"
  const files = git("ls-tree", "-r", "-z", "HEAD", "--", plugin, "LICENSE")
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      // A path can hold a tab: only the first tab ends the info part.
      const tab = line.indexOf("\t")
      const info = line.slice(0, tab)
      const path = line.slice(tab + 1)
      const [mode, type, blob] = info.split(" ")
      if (type !== "blob")
        throw new Error(`${path} is a ${type}, not a file: the mirror holds files only.`)
      return {
        mode,
        blob,
        target: path.startsWith(plugin) ? path.slice(plugin.length) : path,
      }
    })
  if (!files.some(({ target }) => target === ".claude-plugin/plugin.json"))
    throw new Error(`${plugin}.claude-plugin/plugin.json is not tracked.`)

  const { default_branch: branch } = await call("GET", "")
  let head
  try {
    head = (await call("GET", `/git/ref/heads/${branch}`)).object.sha
  } catch (error) {
    throw new Error(
      `The mirror ${mirror} has no commit on ${branch}. Create it with a README, then run the sync again. (${error.message})`,
    )
  }
  const headTree = (await call("GET", `/git/commits/${head}`)).tree.sha

  const tree = []
  for (const { mode, blob, target } of files) {
    const { sha } = await call("POST", "/git/blobs", {
      content: execFileSync("git", ["cat-file", "blob", blob], {
        cwd: root,
      }).toString("base64"),
      encoding: "base64",
    })
    tree.push({ path: target, mode, type: "blob", sha })
  }
  // Without base_tree, the new tree holds only these files: a file removed
  // from the plugin leaves the mirror too.
  const { sha: treeSha } = await call("POST", "/git/trees", { tree })
  const source = git("rev-parse", "HEAD").trim()
  if (treeSha === headTree)
    return { changed: false, commit: head, source }

  const { sha: commit } = await call("POST", "/git/commits", {
    message: `Sync the plugin from ctxpipe-ai/ctxpipe@${source}\n\nThis repository is a read-only mirror of plugins/ctxpipe in\nhttps://github.com/ctxpipe-ai/ctxpipe. Change the plugin there.`,
    tree: treeSha,
    parents: [head],
  })
  // `force: false`: when the branch moved after the read, GitHub refuses the
  // update, and the next run syncs again.
  await call("PATCH", `/git/refs/heads/${branch}`, { sha: commit, force: false })
  return { changed: true, commit, source }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  if (!process.env.GH_TOKEN) throw new Error("Set GH_TOKEN.")
  const result = await syncPluginMirror({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    token: process.env.GH_TOKEN,
  })
  console.log(
    result.changed
      ? `The mirror is now ${result.commit}, the plugin of ${result.source}.`
      : `The mirror already holds the plugin of ${result.source}.`,
  )
}
