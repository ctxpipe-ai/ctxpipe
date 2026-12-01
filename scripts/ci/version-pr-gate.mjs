// The Merge gate of the version PR (CTX-1736). The changesets action pushes
// the version PR with GITHUB_TOKEN, and GitHub starts no workflow for that
// push. So the job version_pr_gate of deploy.yaml runs this script on the PR
// head, and writes its output as the required `Merge gate` check run on that
// commit. The version PR gets no critics. Its two checks:
// 1. The diff only releases versions. The head is one commit on the base,
//    and it changes only these files: a package.json that changes only its
//    `version`, a CHANGELOG.md, and a removed changeset.
// 2. The CHANGELOG.md of @ctxpipe/aws-cdk has a section for its new version.
// The release test (CTX-1746) is a step of the release, not of this gate
// (.changeset/README.md). Any git error stops the script, so the job writes
// no check run, and the version PR stays blocked.
// Usage: version-pr-gate.mjs --base <commit> --head <commit>
// It prints the check run as JSON, for `gh api --input`.
import { execFileSync } from "node:child_process"
import { parseArgs } from "node:util"

const required = ["base", "head"]
const { values: options } = parseArgs({
  strict: true,
  options: Object.fromEntries(required.map((name) => [name, { type: "string" }])),
})
for (const name of required)
  if (!options[name]) throw new Error(`--${name} is missing`)

const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 })
const commits = { base: options.base, head: options.head }
const read = (side, path) => git("cat-file", "blob", `${commits[side]}:${path}`)
const regular = "100644"

// Why the diff does more than release versions, or undefined.
function notVersionOnly() {
  const parents = git("rev-list", "--parents", "-n", "1", commits.head)
    .trim()
    .split(" ")
    .slice(1)
  if (parents.join(" ") !== commits.base)
    return `the head is not one commit on ${commits.base}`
  // The entries of `git diff --raw -z --no-renames`: the modes, the status
  // and the path of each changed file.
  const parts = git(
    "diff",
    "--raw",
    "-z",
    "--no-renames",
    "--no-abbrev",
    commits.base,
    commits.head,
  )
    .split("\0")
    .filter(Boolean)
  if (parts.length === 0) return "the diff is empty"
  for (let i = 0; i < parts.length; i += 2) {
    const [oldMode, newMode, , , status] = parts[i].slice(1).split(" ")
    const path = parts[i + 1]
    if (/(?:^|\/)CHANGELOG\.md$/.test(path)) {
      if (!["A", "M"].includes(status) || newMode !== regular)
        return `${path} is not a new or changed regular file`
    } else if (
      /^\.changeset\/[^/]+\.md$/.test(path) &&
      path !== ".changeset/README.md"
    ) {
      if (status !== "D" || oldMode !== regular)
        return `${path} is a changeset that the diff does not remove`
    } else if (/(?:^|\/)package\.json$/.test(path)) {
      const before =
        status === "M" && oldMode === regular && newMode === regular
          ? JSON.parse(read("base", path))
          : undefined
      const after = before && JSON.parse(read("head", path))
      // The key order counts too: the order of the `exports` conditions
      // decides the file that Node loads.
      const rest = (pkg) => JSON.stringify({ ...pkg, version: null })
      if (
        typeof after?.version !== "string" ||
        after.version === before.version ||
        rest(before) !== rest(after)
      )
        return `${path} does not change only its version`
    } else
      return `${path} is not a version, a release note or a removed changeset`
  }
  return undefined
}

// Why the release notes of @ctxpipe/aws-cdk have no section for its new
// version, or undefined.
function noChangelogSection() {
  const version = (side) =>
    JSON.parse(read(side, "packages/aws-cdk/package.json")).version
  const next = version("head")
  if (next === version("base"))
    return "the version of @ctxpipe/aws-cdk does not change"
  const notes = read("head", "packages/aws-cdk/CHANGELOG.md")
  if (!notes.split("\n").includes(`## ${next}`))
    return `packages/aws-cdk/CHANGELOG.md has no section "## ${next}"`
  return undefined
}

const notOnly = notVersionOnly()
const failures = [
  notOnly,
  // The section check reads the files that the first check judged.
  notOnly
    ? "not checked, because the diff does more than release versions"
    : noChangelogSection(),
]
const names = [
  "The diff only releases versions",
  "The release notes of @ctxpipe/aws-cdk have the new section",
]
const lines = names.map(
  (name, i) =>
    `${i + 1}. ${name}: ${failures[i] ? `**fail**: ${failures[i]}.` : "pass."}`,
)
const failed = failures.filter(Boolean).length
process.stdout.write(
  `${JSON.stringify({
    name: "Merge gate",
    head_sha: commits.head,
    status: "completed",
    conclusion: failed ? "failure" : "success",
    output: {
      title: failed
        ? `Version PR: ${failed} of 2 checks failed`
        : "Version PR: 2 checks passed",
      summary: `The job version_pr_gate of deploy.yaml checks the version PR (CTX-1736). It gets no critics.\n\n${lines.join("\n")}\n`,
    },
  })}\n`,
)
