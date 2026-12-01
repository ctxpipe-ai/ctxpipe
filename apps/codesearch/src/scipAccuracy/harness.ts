/**
 * The pyrefly accuracy harness (ADR-078, decision 6). It indexes public
 * Python repositories with scip-python 0.6.8 (the oracle), the pinned
 * pyrefly and the candidate pyrefly, compares each pyrefly index with the
 * oracle through `scip_diff` (packages/scip-diff), applies the bar, and
 * writes the report.
 *
 * Usage, from the repository root on an agent host:
 *
 *   bun apps/codesearch/src/scipAccuracy/harness.ts [--report <file>] [--repos <name,...> --report <file>]
 *
 * - The candidate is the pyrefly line of apps/codesearch/release-assets.txt
 *   in the checkout. The pinned version is the line on the merge base with
 *   origin/main. Without a pinned line, or with the same line, the bar is
 *   the bar of the first switch.
 * - The candidate binary is untrusted. When its line is new, the harness
 *   runs the age check of the pins (scripts/ci/check-release-assets-age.mjs)
 *   first. It downloads each binary on the host and checks its SHA-256
 *   against its line. It refuses to run a binary that fails a check.
 * - Each indexer runs in a Linux container on the default Colima VM, one at
 *   a time, with no network, a read-only checkout and run config, and only
 *   its work folder writable. The host writes no file into the work folder
 *   and follows no symbolic link from it. The pyrefly binary is the Linux
 *   build of the pin, so the run uses the same bytes as codesearch.
 * - The checkouts are GitHub tarballs. The harness runs no code of a
 *   repository. The cache (checkouts, binaries, oracle indexes) is in
 *   ~/.cache/ctxpipe-scip-accuracy/.
 *
 * The exit code is 1 when the candidate fails the bar.
 */
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { arch, homedir, userInfo } from "node:os"
import { join, relative, resolve, sep } from "node:path"
import { parseArgs } from "node:util"

import { preparePyreflyRun } from "../domain/indexing/pyreflyRun.js"
import { flushEvlog, initEvlog, log } from "../observability/logger.js"
import {
  evaluate,
  parseDiff,
  type RepositoryResult,
  renderReport,
  type Run,
  type Version,
} from "./report.js"

const root = resolve(import.meta.dirname, "../../../..")
const cache = join(homedir(), ".cache/ctxpipe-scip-accuracy")

/** Each command of the harness gets this environment for `docker`. */
const dockerEnv = {
  ...process.env,
  // The default Colima VM. Never the VM of another benchmark, and never a
  // change of the global docker context.
  DOCKER_HOST: `unix://${homedir()}/.colima/default/docker.sock`,
}

function run(command: string, args: string[], cwd = root): string {
  return execFileSync(command, args, {
    cwd,
    env: dockerEnv,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
  })
}

/**
 * The host ran out of file handles before. Stop before a large run when
 * the open files of the host are above the limit.
 */
function checkFileHandles() {
  const open = Number(run("sysctl", ["-n", "kern.num_files"]).trim())
  if (open > 300_000)
    throw new Error(
      `The host has ${open} open files (more than 300,000). Wait until other runs end.`,
    )
}

type Pin = { name: string; sha256: string; url: string; label: string }

/** The pyrefly line of a release-assets.txt for the CPU of the host. */
function pyreflyPin(manifest: string): Pin | undefined {
  const name = `pyrefly-${arch() === "arm64" ? "arm64" : "amd64"}.tar.gz`
  const line = manifest
    .split("\n")
    .map((entry) => entry.split("\t"))
    .find(([file]) => file === name)
  if (!line) return undefined
  const [, sha256 = "", url = ""] = line
  const tag = /\/releases\/download\/([^/]+)\//.exec(url)?.[1] ?? url
  return { name, sha256, url, label: `pyrefly ${tag}` }
}

/** Downloads, checks and unpacks a pyrefly pin. Returns the binary folder. */
function fetchPyrefly(pin: Pin): string {
  const dir = join(cache, "pyrefly", pin.sha256)
  const tarball = join(dir, pin.name)
  if (!existsSync(tarball)) {
    mkdirSync(dir, { recursive: true })
    run("curl", ["-fsSL", "--retry", "3", "-o", `${tarball}.part`, pin.url])
    renameSync(`${tarball}.part`, tarball)
  }
  const sha256 = createHash("sha256")
    .update(readFileSync(tarball))
    .digest("hex")
  if (sha256 !== pin.sha256) {
    rmSync(tarball)
    throw new Error(
      `${pin.url}: the SHA-256 is ${sha256}, not ${pin.sha256} of release-assets.txt. The harness does not run it.`,
    )
  }
  const bin = join(dir, "bin")
  if (!existsSync(join(bin, "pyrefly"))) {
    mkdirSync(bin, { recursive: true })
    run("tar", ["-xzf", tarball, "-C", bin, "pyrefly"])
  }
  return bin
}

/** Downloads the tarball of a repository at a commit, once. */
function fetchCheckout(source: string, commit: string, name: string): string {
  const checkout = join(cache, "repos", `${name}-${commit}`)
  if (existsSync(checkout)) return checkout
  const part = `${checkout}.part`
  rmSync(part, { recursive: true, force: true })
  mkdirSync(part, { recursive: true })
  const tarball = `${part}.tar.gz`
  run("curl", [
    "-fsSL",
    "--retry",
    "3",
    "-o",
    tarball,
    `https://codeload.github.com/${source}/tar.gz/${commit}`,
  ])
  run("tar", ["-xzf", tarball, "-C", part, "--strip-components", "1"])
  rmSync(tarball)
  renameSync(part, checkout)
  return checkout
}

/** Builds the runner image once for each content of its files. */
function runnerImage(): string {
  const context = join(root, "apps/codesearch/src/scipAccuracy")
  const hash = createHash("sha256")
  for (const file of ["runner.Dockerfile", "measure.py"])
    hash.update(readFileSync(join(context, file)))
  const image = `ctxpipe-scip-accuracy-runner:${hash.digest("hex").slice(0, 12)}`
  const found = spawnSync("docker", ["image", "inspect", image], {
    env: dockerEnv,
    stdio: "ignore",
  })
  if (found.status !== 0)
    run("docker", [
      "build",
      "--file",
      join(context, "runner.Dockerfile"),
      "--tag",
      image,
      context,
    ])
  return image
}

/**
 * A file that the container wrote, read only when it is a regular file of
 * at most 1 GiB. The container can leave a symbolic link to a host file in
 * its folder, or a file that is too large for the host to parse (the
 * largest harness index is about 100 MB), so the host checks both first.
 */
function containerFile(path: string): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return undefined
  if (!stat.isFile())
    throw new Error(`${path} is not a regular file; the harness stops`)
  if (stat.size > 1024 ** 3)
    throw new Error(`${path} is larger than 1 GiB; the harness stops`)
  return path
}

/**
 * Runs one indexer in the runner container and returns its result. Only
 * `workDir` is writable; the checkout, the binary and `configDir` are
 * read-only. The host writes no file into `workDir`.
 */
function runIndexer(input: {
  image: string
  checkout: string
  workDir: string
  shard: string
  argv: string[]
  configDir?: string
  binDir?: string
  env?: Record<string, string>
}): Run {
  checkFileHandles()
  rmSync(input.workDir, { recursive: true, force: true })
  mkdirSync(input.workDir, { recursive: true })
  const result = join(input.workDir, "run.json")
  const { uid, gid } = userInfo()
  const args = [
    "run",
    "--rm",
    "--network",
    "none",
    "--read-only",
    "--tmpfs",
    "/tmp",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--user",
    `${uid}:${gid}`,
    "--env",
    "HOME=/tmp",
    ...Object.entries(input.env ?? {}).flatMap(([key, value]) => [
      "--env",
      `${key}=${value}`,
    ]),
    "--volume",
    `${input.checkout}:${input.checkout}:ro`,
    "--volume",
    `${input.workDir}:${input.workDir}`,
    ...(input.configDir
      ? ["--volume", `${input.configDir}:${input.configDir}:ro`]
      : []),
    ...(input.binDir ? ["--volume", `${input.binDir}:/opt/pyrefly:ro`] : []),
    "--workdir",
    input.checkout,
    input.image,
    "python3",
    "/usr/local/bin/measure.py",
    result,
    ...input.argv,
  ]
  const status = spawnSync("docker", args, {
    env: dockerEnv,
    stdio: ["ignore", "ignore", "inherit"],
  })
  const measuredFile = containerFile(result)
  if (status.status !== 0 || !measuredFile)
    throw new Error(`docker run failed (exit ${status.status})`)
  const measured = JSON.parse(readFileSync(measuredFile, "utf8")) as Omit<
    Run,
    "indexBytes"
  >
  const shard = containerFile(input.shard)
  return {
    exitCode: Number(measured.exitCode),
    wallSeconds: Number(measured.wallSeconds),
    peakRssKiB: Number(measured.peakRssKiB),
    indexBytes: shard ? statSync(shard).size : 0,
  }
}

/** The scip-python index of a checkout, from the cache when it is there. */
function oracle(image: string, checkout: string, key: string) {
  const outDir = join(cache, "oracle", `${key}-scip-python-0.6.8`)
  const workDir = join(outDir, "work")
  const shard = join(workDir, "index.scip")
  const saved = join(outDir, "oracle.json")
  if (existsSync(saved))
    return { shard, run: JSON.parse(readFileSync(saved, "utf8")) as Run }
  mkdirSync(outDir, { recursive: true })
  // The command line and the heap of codesearch before the switch.
  const result = runIndexer({
    image,
    checkout,
    workDir,
    shard,
    argv: ["scip-python", "index", ".", "--output", shard],
    env: { NODE_OPTIONS: "--max-old-space-size=16000" },
  })
  if (result.exitCode === 0)
    writeFileSync(saved, JSON.stringify(result, null, 2))
  return { shard, run: result }
}

/** Compares two indexes with scip_diff and keeps the full output. */
function diff(
  diffBinary: string,
  reference: string,
  candidate: string,
  checkout: string,
  output: string,
  options: string[] = [],
) {
  const text = run(diffBinary, [
    reference,
    candidate,
    "--source-root",
    checkout,
    "--characters",
    "--fallback-locals",
    "--causes",
    "python",
    ...options,
  ])
  writeFileSync(output, text)
  return parseDiff(text)
}

async function main() {
  const { values } = parseArgs({
    options: {
      report: { type: "string" },
      repos: { type: "string" },
    },
  })
  // The public repositories at fixed commits. Large and of different
  // kinds, from the gortex benchmark set.
  const repositories = [
    {
      name: "zulip",
      source: "zulip/zulip",
      commit: "f6470bb378888dc5f274aafd426ee79880550dc5",
    },
    {
      name: "django",
      source: "django/django",
      commit: "7028aa69a2319c1898a025815c5b7871d462fc3d",
    },
    // Three packages in one repository, each in a folder of its own name.
    {
      name: "python-zulip-api",
      source: "zulip/python-zulip-api",
      commit: "b172347594a4634517f925f9e30522fe987dbb9c",
    },
    // A Django project in a `src/` layout.
    {
      name: "thunderbird-accounts",
      source: "thunderbird/thunderbird-accounts",
      commit: "6284f2ce4f4e863d472cb764587222b60c89955d",
    },
    // A service with its own `stubs/` folder.
    {
      name: "sygnal",
      source: "element-hq/sygnal",
      commit: "77630cff61fc9664cad3a2041c756aa94b90f60b",
    },
  ]
  const chosen = values.repos?.split(",")
  const unknown = chosen?.filter(
    (name) => !repositories.some((repository) => repository.name === name),
  )
  if (unknown?.length)
    throw new Error(`--repos: no harness repository ${unknown.join(", ")}`)
  if (chosen && !values.report)
    throw new Error(
      "--repos needs --report <file>: a partial run does not replace the report of the pin",
    )
  const selected = repositories.filter(
    ({ name }) => !chosen || chosen.includes(name),
  )

  const manifestPath = "apps/codesearch/release-assets.txt"
  const candidatePin = pyreflyPin(
    readFileSync(join(root, manifestPath), "utf8"),
  )
  if (!candidatePin)
    throw new Error(`${manifestPath} has no pyrefly line for this CPU`)
  const base = run("git", ["merge-base", "HEAD", "origin/main"]).trim()
  let pinnedPin: Pin | undefined
  try {
    pinnedPin = pyreflyPin(run("git", ["show", `${base}:${manifestPath}`]))
  } catch {
    pinnedPin = undefined
  }
  if (
    pinnedPin?.url === candidatePin.url &&
    pinnedPin.sha256 === candidatePin.sha256
  )
    pinnedPin = undefined
  else {
    // A new candidate line: the age check of the pins, before any download.
    // Without the age check in the checkout, the harness fails closed.
    if (!existsSync(join(root, "scripts/ci/check-release-assets-age.mjs")))
      throw new Error(
        "The age check of the pins (scripts/ci/check-release-assets-age.mjs) is missing, so the harness does not run a new candidate.",
      )
    // The GitHub API limits calls without a token, so the check gets the
    // token of the GitHub CLI when GITHUB_TOKEN is not set.
    const token =
      process.env.GITHUB_TOKEN ??
      spawnSync("gh", ["auth", "token"], { encoding: "utf8" }).stdout?.trim()
    const age = spawnSync("node", ["scripts/ci/check-release-assets-age.mjs"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, ...(token && { GITHUB_TOKEN: token }) },
    })
    if (age.status !== 0)
      throw new Error(
        `The age check of the release pins failed, so the harness does not run the candidate:\n${age.stdout}${age.stderr}`,
      )
  }

  const candidateBin = fetchPyrefly(candidatePin)
  const pinnedBin = pinnedPin && fetchPyrefly(pinnedPin)
  checkFileHandles()
  run(
    "cargo",
    ["build", "--release", "--locked"],
    join(root, "packages/scip-diff"),
  )
  const diffBinary = join(root, "packages/scip-diff/target/release/scip_diff")
  const image = runnerImage()
  const info = run("docker", [
    "info",
    "--format",
    "{{.NCPU}} CPUs and {{.MemTotal}} bytes of memory, {{.Architecture}}",
  ]).trim()
  const environment = `a Linux container (${image}) on the default Colima VM of an agent host (${info}), not the bare host. Each run has no CPU or memory limit of its own, and the runs are one at a time.`

  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const results: RepositoryResult[] = []
  let argv: string[] = []
  for (const repository of selected) {
    const key = `${repository.name}-${repository.commit}`
    log.info({ step: "scip-accuracy.oracle", repository: repository.name })
    const checkout = fetchCheckout(
      repository.source,
      repository.commit,
      repository.name,
    )
    const reference = oracle(image, checkout, key)
    const runDir = join(cache, "runs", stamp, repository.name)
    const index = async (
      pin: Pin,
      binDir: string,
    ): Promise<Version & { shard: string }> => {
      log.info({
        step: "scip-accuracy.pyrefly",
        repository: repository.name,
        version: pin.label,
      })
      // The host writes the diffs into `outDir`, the run config into
      // `configDir` (read-only in the container), and the container writes
      // only into `workDir`.
      const outDir = join(runDir, pin.label.replace(/\W+/g, "-"))
      const configDir = join(outDir, "config")
      const workDir = join(outDir, "work")
      mkdirSync(configDir, { recursive: true })
      const shard = join(workDir, "index.scip")
      // Threads: the CPU share of one SCIP slot in production (two vCPUs,
      // two slots), as `slotCpuShare` of codesearch gives it.
      argv = await preparePyreflyRun({
        checkoutPath: checkout,
        shardPath: shard,
        runDir: configDir,
        threads: 1,
        pyrefly: "/opt/pyrefly/pyrefly",
      })
      const searchPath = /^search-path = (.*)$/m.exec(
        readFileSync(join(configDir, "pyrefly.toml"), "utf8"),
      )?.[1]
      const result = runIndexer({
        image,
        checkout,
        workDir,
        shard,
        argv,
        configDir,
        binDir,
      })
      if (
        reference.run.exitCode !== 0 ||
        result.exitCode !== 0 ||
        result.indexBytes === 0
      )
        return { label: pin.label, run: result, shard }
      // The adjustments of ADR-078 decision 7. The two indexers can read
      // another project name or version (class 5): scip-python takes the
      // Git commit when `pyproject.toml` gives no version, and it reads no
      // name from a file that its TOML parser refuses. Each search root of
      // the run config below the checkout (for example `<checkout>/src`)
      // gives a module prefix (class 7): pyrefly names a module below it by
      // its import name (`pkg.mod`), scip-python by its path from the
      // checkout (`src.pkg.mod`).
      const real = realpathSync(checkout)
      const prefixes = (JSON.parse(searchPath ?? "[]") as string[])
        .filter((path) => path.startsWith(`${real}/`))
        .map((path) => `${relative(real, path).split(sep).join(".")}.`)
      const adjusted = diff(
        diffBinary,
        reference.shard,
        shard,
        checkout,
        join(outDir, "diff.txt"),
        [
          "--ignore-project-package",
          ...prefixes.flatMap((prefix) => ["--strip-module-prefix", prefix]),
        ],
      )
      const packages = adjusted.projectPackages
      const adjustments = [
        ...(packages && packages.reference !== packages.candidate
          ? [
              `class 5, project package: scip-python \`${packages.reference}\`, pyrefly \`${packages.candidate}\`; both compare as \`. .\``,
            ]
          : []),
        ...(prefixes.length > 0
          ? [
              `class 7, search roots below the checkout: scip_diff removes the scip-python module prefixes ${prefixes.map((p) => `\`${p}\``).join(", ")}`,
            ]
          : []),
      ]
      if (adjustments.length === 0)
        return { label: pin.label, run: result, diff: adjusted, shard }
      const raw = diff(
        diffBinary,
        reference.shard,
        shard,
        checkout,
        join(outDir, "diff-raw.txt"),
      )
      return {
        label: pin.label,
        run: result,
        diff: adjusted,
        adjustments,
        rawDiff: raw,
        shard,
      }
    }
    const pinned =
      pinnedPin && pinnedBin ? await index(pinnedPin, pinnedBin) : undefined
    const candidate = await index(candidatePin, candidateBin)
    const bothIndexed =
      pinned && pinned.run.indexBytes > 0 && candidate.run.indexBytes > 0
    results.push({
      ...repository,
      oracle: reference.run,
      pinned,
      candidate,
      candidateVersusPinned: bothIndexed
        ? diff(
            diffBinary,
            pinned.shard,
            candidate.shard,
            checkout,
            join(runDir, "candidate-against-pinned.txt"),
          )
        : undefined,
    })
  }

  const failures = evaluate(results)
  const report =
    values.report ?? join(root, "apps/codesearch/PYREFLY-ACCURACY.md")
  writeFileSync(
    report,
    renderReport({
      date: new Date().toISOString().slice(0, 10),
      pinnedLabel: pinnedPin?.label,
      candidateLabel: candidatePin.label,
      // The paths of this host are not in the report.
      argv: argv.map((part) =>
        part.startsWith(cache)
          ? `<${part.endsWith(".toml") ? "run config" : "shard"}>`
          : part,
      ),
      environment,
      results,
      failures,
      partial: selected.length < repositories.length,
    }),
  )
  log.info({
    step: "scip-accuracy.report",
    report,
    diffs: join(cache, "runs", stamp),
    failures,
  })
  return failures.length === 0 ? 0 : 1
}

try {
  initEvlog()
} catch {
  // A host without the service env (AUTH_SECRET) keeps the evlog defaults.
}
let code = 1
try {
  code = await main()
} catch (error) {
  log.error({
    step: "scip-accuracy.failed",
    error: error instanceof Error ? error.message : String(error),
  })
}
await flushEvlog()
process.exitCode = code
