// The Merge gate of the version PR (CTX-1736). The changesets action pushes
// the version PR with GITHUB_TOKEN, and GitHub starts no workflow for that
// push. So the job version_pr_gate of deploy.yaml runs this script on the PR
// head, and writes its output as the required `Merge gate` check run on that
// commit. The version PR gets no critics. Its three checks:
// 1. The diff only releases versions: a package.json that changes only its
//    `version`, a CHANGELOG.md, and a removed changeset.
// 2. The CHANGELOG.md of @ctxpipe/aws-cdk has a section for its new version.
// 3. The result store has a pass of the release test (CTX-1746) for the head:
//    the record of `factory check --cache-only` (`--lookup`). Without that
//    file, the lookup failed.
// Any git error stops the script, so the job writes no check run, and the
// version PR stays blocked.
// Usage: version-pr-gate.mjs --base <commit> --head <commit>
//   --release-test <check id> --lookup <file> --config <merge-gate.json>
// It prints the check run as JSON, for `gh api --input`.
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

const regular = "100644"

// The entries of `git diff --raw -z --no-renames`: the modes, the status and
// the path of each changed file.
export function rawChanges(raw) {
  const parts = raw.split("\0").filter(Boolean)
  const changes = []
  for (let i = 0; i < parts.length; i += 2) {
    const [oldMode, newMode, , , status] = parts[i].slice(1).split(" ")
    changes.push({ oldMode, newMode, status, path: parts[i + 1] })
  }
  return changes
}

// Why the diff does more than release versions, or undefined. `read(side,
// path)` gives the text of a file at `base` or `head`.
export function versionOnly(changes, read) {
  if (changes.length === 0) return "the diff is empty"
  for (const { oldMode, newMode, status, path } of changes) {
    if (/(?:^|\/)CHANGELOG\.md$/.test(path)) {
      if (!["A", "M"].includes(status) || newMode !== regular)
        return `${path} is not a new or changed regular file`
    } else if (/^\.changeset\/[^/]+\.md$/.test(path) && path !== ".changeset/README.md") {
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
      if (typeof after?.version !== "string" || rest(before) !== rest(after))
        return `${path} changes more than its version`
    } else return `${path} is not a version, a release note or a removed changeset`
  }
  return undefined
}

// Why the release notes of @ctxpipe/aws-cdk have no section for its new
// version, or undefined.
export function changelogSection(read) {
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

// Why the result store has no pass of the release test for the head, or
// undefined. `lookup` is the first record of `factory check --cache-only
// --json`. A pass of the CI class counts, and an agent pass when the merge
// gate accepts it (`acceptAgentResults`).
export function releaseTestPass(lookup, id, config) {
  if (!lookup) return "the lookup of the result store failed"
  if (!lookup.selected?.some((check) => check.id === id))
    return `the lookup did not select the release test ${id}`
  const sources = ["ci", ...(config.acceptAgentResults ? ["agent"] : [])]
  if (
    lookup.cache?.hits?.some(
      (hit) => hit.id === id && sources.includes(hit.source),
    )
  )
    return undefined
  return `the result store has no pass of the release test ${id} for this commit. Run it on a host: factory check on the version-PR branch (examples/aws-cdk-self-host/README.md, "Release test")`
}

// The check run of the three checks.
export function checkRun(head, failures) {
  const names = [
    "The diff only releases versions",
    "The release notes of @ctxpipe/aws-cdk have the new section",
    "The result store has a pass of the release test",
  ]
  const lines = names.map(
    (name, i) =>
      `${i + 1}. ${name}: ${failures[i] ? `**fail**: ${failures[i]}.` : "pass."}`,
  )
  const failed = failures.filter(Boolean).length
  return {
    name: "Merge gate",
    head_sha: head,
    status: "completed",
    conclusion: failed ? "failure" : "success",
    output: {
      title: failed
        ? `Version PR: ${failed} of 3 checks failed`
        : "Version PR: 3 checks passed",
      summary: `The job version_pr_gate of deploy.yaml checks the version PR (CTX-1736). It gets no critics.\n\n${lines.join("\n")}\n`,
    },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = {}
  const args = process.argv.slice(2)
  for (let i = 0; i < args.length; i += 2)
    options[args[i].replace(/^--/, "")] = args[i + 1]
  const git = (...argv) =>
    execFileSync("git", argv, { encoding: "utf8", maxBuffer: 1 << 28 })
  const commits = { base: options.base, head: options.head }
  const read = (side, path) => git("cat-file", "blob", `${commits[side]}:${path}`)
  const changes = rawChanges(
    git("diff", "--raw", "-z", "--no-renames", "--no-abbrev", commits.base, commits.head),
  )
  const config = JSON.parse(readFileSync(options.config, "utf8"))
  const lookup = existsSync(options.lookup)
    ? JSON.parse(readFileSync(options.lookup, "utf8").split("\n")[0])
    : undefined
  const only = versionOnly(changes, read)
  const failures = [
    only,
    // The section check reads the files that the first check judged.
    only ? "not checked, because the diff does more than release versions" : changelogSection(read),
    releaseTestPass(lookup, options["release-test"], config),
  ]
  process.stdout.write(`${JSON.stringify(checkRun(commits.head, failures))}\n`)
}
