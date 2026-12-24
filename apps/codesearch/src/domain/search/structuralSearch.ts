import { randomUUID } from "node:crypto"
import { mkdir, realpath, stat, writeFile } from "node:fs/promises"
import { isAbsolute, join, relative, resolve, sep } from "node:path"

import picomatch from "picomatch"

import { repositoryJobsDir } from "../../config/paths.js"
import { childArgv } from "../indexing/childArgv.js"
import { removeTree } from "../indexing/indexerCache.js"
import { withSandboxJob } from "../indexing/indexerProcessSemaphore.js"
import {
  hasGitSegment,
  readJobOutputFile,
  resolveContainedRealPath,
} from "../repositories/paths.js"
import { prepareRepositoryScope } from "../repositories/scopeLayout.js"
import {
  startSandboxJob,
  type SandboxResult,
} from "../sandbox/checkoutSandbox.js"

type StructuralSearchMatch = Record<string, unknown>

function assertWithinCheckout(
  checkoutPath: string,
  candidatePath: string,
): void {
  const relativePath = relative(checkoutPath, candidatePath)
  if (
    relativePath === ".." ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  ) {
    throw new Error("Structural search path escapes checkout")
  }
}

export async function resolveStructuralSearchPaths(
  checkoutPath: string,
  paths: readonly string[],
): Promise<{ checkoutPath: string; paths: string[] }> {
  const [resolvedCheckoutPath, ...resolvedPaths] = await Promise.all([
    realpath(checkoutPath),
    ...paths.map((path) => resolveContainedRealPath(checkoutPath, path)),
  ])
  return { checkoutPath: resolvedCheckoutPath as string, paths: resolvedPaths }
}

/** The files that the rule reads, as its `files` and `ignores`. */
type RuleScope = { files?: string[]; ignores: string[] }

/**
 * The globs of one user glob, which matches as a line of .gitignore does, as
 * `--globs` did: a glob with no slash matches a name at any depth, a leading
 * slash anchors it to the checkout, and a negative glob that matches a
 * folder also matches each file in it.
 */
function globsOf(glob: string): string[] {
  const negative = glob.startsWith("!")
  const body = (negative ? glob.slice(1) : glob).replace(/\/$/, "")
  const anchored = body.startsWith("/") || body.includes("/")
  const path = body.replace(/^\//, "")
  const names = anchored ? [path] : [path, `**/${path}`]
  return negative ? names.flatMap((name) => [name, `${name}/**`]) : names
}

/**
 * The program of the job that keeps only the matches of the requested paths
 * and of the files that the user globs keep (`<job>/filter.cjs`, see
 * SEARCH_SCRIPT). A path is a file, or a folder with each file below it. The
 * last glob that matches a file decides, as for `--globs`: the file is kept
 * when that glob is positive, and with a positive glob, a file that no glob
 * matches is not kept. A match in a `.git` folder, in any letter case, is
 * never kept, so such matches cannot fill the match file. picomatch compiles
 * the globs here, so `*` and `?` do not match a slash. A line that is not a
 * match with a file goes through.
 * Undefined when the request names the whole checkout and no glob.
 */
function matchFilterProgram(
  paths: ReadonlyArray<{ path: string; folder: boolean }>,
  globs: readonly string[],
): string | undefined {
  if (paths.length === 0 && globs.length === 0) return undefined
  const tests = globs.map((glob) => [
    glob.startsWith("!"),
    globsOf(glob).map((path) => picomatch.makeRe(path, { dot: true }).source),
  ])
  return [
    `const paths = ${JSON.stringify(paths)}`,
    `const tests = ${JSON.stringify(tests)}.map(([negative, sources]) => [negative, sources.map((source) => new RegExp(source))])`,
    "const positive = tests.some(([negative]) => !negative)",
    "const keep = (path) => {",
    '  if (path.split("/").some((part) => part.toLowerCase() === ".git")) return false',
    '  if (paths.length > 0 && !paths.some((p) => (p.folder ? path.startsWith(p.path + "/") : path === p.path))) return false',
    "  const last = tests.findLast(([, res]) => res.some((re) => re.test(path)))",
    "  return last ? !last[0] : !positive",
    "}",
    'require("node:readline").createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {',
    "  let file",
    "  try { file = JSON.parse(line).file } catch {}",
    '  if (typeof file !== "string" || keep(file.replace(/^\\.\\//, ""))) process.stdout.write(line + "\\n")',
    "})",
    "",
  ].join("\n")
}

/**
 * The scope of the rule of a search: the files that the user globs can keep.
 * In an ast-grep glob, `*` and `?` also match a slash, so the scope can hold
 * more files, and `matchFilterProgram` decides each match. The rule ignores a
 * negative glob after the last positive glob only when ast-grep matches it
 * as `matchFilterProgram` does: no `*` but a `**` folder, no `?`, `[` or `{`. The
 * `.git` folders are always left out.
 */
function ruleScope(globs: readonly string[]): RuleScope {
  const last = globs.findLastIndex((glob) => !glob.startsWith("!"))
  const exact = (glob: string) =>
    !/[*?[{]/.test(glob.replace(/(^|\/)\*\*(?=\/|$)/g, "$1"))
  return {
    ...(last >= 0 && {
      files: globs.filter((glob) => !glob.startsWith("!")).flatMap(globsOf),
    }),
    ignores: [
      ...globs
        .slice(last + 1)
        .filter(exact)
        .flatMap(globsOf),
      ".git/**",
      "**/.git/**",
    ],
  }
}

/**
 * The ast-grep rule of one language, in one line. A rule is JSON, which YAML
 * reads as it is, so no character of the pattern or of a glob needs quoting.
 */
function astGrepRule(
  pattern: string,
  language: string,
  scope: RuleScope,
): string {
  return `${JSON.stringify({ id: "structural-search", language, rule: { pattern }, ...scope })}\n`
}

/**
 * For a pattern of one metavariable (`$NAME`, `$$$ARGS`, `$$$`): the same
 * kind of metavariable with a fixed name, and the requested name. It matches
 * any node, and a `scan` rule must name a node kind, so only `run` takes it,
 * with the pattern in argv. The requester chooses the name, so argv gets the
 * fixed name (ADR-079, decision 7), and each match gets its capture back
 * under the requested name. Undefined for each other pattern.
 */
function metavariable(
  pattern: string,
): { fixed: string; name: string | undefined } | undefined {
  if (pattern === "$$$") return { fixed: "$$$", name: undefined }
  const match = /^(\$(?:\$\$)?)([A-Z_][A-Z0-9_]*)$/.exec(pattern)
  if (!match) return undefined
  const [, prefix = "", name = ""] = match
  // A name that starts with `_` captures nothing.
  return { fixed: `${prefix}${name.startsWith("_") ? "_A" : "A"}`, name }
}

/**
 * The argv of ast-grep for one search, in the checkout (the cwd). Each
 * process can read the argv of each other process (ADR-079, decision 7), so
 * it holds no text of the request: the pattern is in the rules file `rules`,
 * and the globs and the paths are in the rules file and the filter of the
 * job. Only a pattern of one metavariable goes to `run` in argv, with a
 * fixed name. `noIgnore` "hidden" also scans the hidden files and folders,
 * for a request that names a path: the filter of the job then selects the
 * files. "all" also reads no ignore file, for a positive glob: as with
 * `--globs`, the globs alone select the files.
 */
export function buildAstGrepArgv(input: {
  pattern: string
  lang?: string
  rules: string
  noIgnore?: "hidden" | "all"
}): string[] {
  // Use an empty config. Without --config, ast-grep reads an sgconfig.yml
  // from the checkout, and codesearch uses only its own config.
  const single = metavariable(input.pattern)
  const noIgnore =
    input.noIgnore === undefined
      ? []
      : (input.noIgnore === "all"
          ? ["hidden", "dot", "exclude", "global", "parent", "vcs"]
          : ["hidden"]
        ).flatMap((kind) => ["--no-ignore", kind])
  if (!single)
    return [
      "ast-grep",
      "scan",
      "--config",
      "/dev/null",
      "--rule",
      input.rules,
      "--json=stream",
      ...noIgnore,
      ".",
    ]
  return [
    "ast-grep",
    "run",
    "--config",
    "/dev/null",
    "--pattern",
    single.fixed,
    ...(input.lang ? ["--lang", input.lang] : []),
    "--json=stream",
    ...noIgnore,
    ".",
  ]
}

/** A search of one metavariable with an unknown language: it would be in argv. */
export class StructuralSearchInputError extends Error {}

/** The fixed capture name of a metavariable search, and the requested one. */
type Rename = { from: string; to: string }

async function parseMatch(
  line: string,
  checkoutPath: string,
  rename: Rename | undefined,
): Promise<StructuralSearchMatch | undefined> {
  const value: unknown = JSON.parse(line)
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("ast-grep returned an invalid JSON match")
  }
  if (typeof (value as StructuralSearchMatch).file !== "string") {
    throw new Error("ast-grep returned a match without a file path")
  }
  const file = resolve(
    checkoutPath,
    (value as StructuralSearchMatch).file as string,
  )
  const matchPath = await realpath(file)
  assertWithinCheckout(checkoutPath, matchPath)
  // Drop a .git match, because .git/config can hold a clone token.
  if (hasGitSegment(relative(checkoutPath, matchPath))) return undefined
  // `scan` adds the fields of its rule; the match is the one of `run`.
  // `file` is the path in the checkout: a result holds no path of the cache,
  // so it does not show the scope folder of the repository.
  const match: StructuralSearchMatch = {
    ...(value as StructuralSearchMatch),
    file: relative(checkoutPath, file),
  }
  for (const key of ["ruleId", "severity", "note", "message", "labels"])
    delete match[key]
  const captures = match["metaVariables"] as
    | Record<string, Record<string, unknown> | undefined>
    | undefined
  // `$A` has the fixed name already: nothing to rename.
  if (rename && rename.from !== rename.to && captures)
    for (const kind of Object.values(captures))
      if (kind && rename.from in kind) {
        kind[rename.to] = kind[rename.from]
        delete kind[rename.from]
      }
  return match
}

/** The largest match file that a search reads. */
const MAX_MATCH_FILE_BYTES = 64 * 1024 * 1024

/**
 * The script of a structural search job (ADR-079). The argv after the job
 * folder is the search. Without a language, the search first checks the
 * pattern in each language: each file in `<job>/check/` is the rule of one
 * language, and a check reads no file (`/dev/null` has no language). The
 * rules of the languages where the pattern parses go to `<job>/rules.yml`.
 * A rule of a language where the pattern does not parse fails a whole scan,
 * and another failure of a check fails the search. The search writes its
 * matches to `<job>/matches.json`, with at most MAX_MATCH_FILE_BYTES. With
 * `<job>/filter.cjs`, node keeps only the matches of the requested paths and
 * globs (`matchFilterProgram`), so that the other matches do not fill the
 * file. `cat` writes the file: node does not stop at SIGXFSZ. The exit code
 * is the one of the search, or 128 + SIGXFSZ when the file is full.
 */
const SEARCH_SCRIPT = `set -u
job=$1
shift
if [ -d "$job/check" ]; then
  n=0
  for rule in "$job"/check/*.yml; do
    (
      ast-grep scan --config /dev/null --rule "$rule" /dev/null >/dev/null 2>"$rule.err"
      echo $? >"$rule.code"
    ) &
    n=$((n + 1))
    # Eight checks at a time.
    if [ $((n % 8)) -eq 0 ]; then wait; fi
  done
  wait
  for rule in "$job"/check/*.yml; do
    code=$(cat "$rule.code")
    if [ "$code" -eq 0 ]; then
      if [ -s "$job/rules.yml" ]; then echo "---" >>"$job/rules.yml"; fi
      cat "$rule" >>"$job/rules.yml"
    elif ! grep -q "Cannot parse rule" "$rule.err"; then
      language=\${rule##*/}
      echo "ast-grep failed with exit code $code when it checked the pattern for \${language%.yml}" >&2
      exit 3
    fi
  done
  [ -s "$job/rules.yml" ] || exit 0
fi
ulimit -f ${MAX_MATCH_FILE_BYTES / 512}
if [ -s "$job/filter.cjs" ]; then
  { "$@"; echo $? >"$job/search.code"; } | node "$job/filter.cjs" | cat >"$job/matches.json"
  code=$?
  if [ "$code" -gt 128 ]; then exit "$code"; fi
  exit "$(cat "$job/search.code")"
fi
exec "$@" >"$job/matches.json"
`

async function readMatches(
  path: string,
  limit: number,
  checkoutPath: string,
  rename: Rename | undefined,
): Promise<StructuralSearchMatch[]> {
  const text = (
    await readJobOutputFile(path, MAX_MATCH_FILE_BYTES).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return Buffer.alloc(0)
        throw error
      },
    )
  ).toString("utf8")
  // A search at the file size limit stops in a line: drop that line.
  const lines = text.split("\n").slice(0, -1)
  const matches: StructuralSearchMatch[] = []
  for (const line of lines) {
    if (matches.length >= limit) break
    if (!line.trim()) continue
    const match = await parseMatch(line, checkoutPath, rename)
    if (match) matches.push(match)
  }
  return matches
}

/** The requested paths, for `matchFilterProgram`: none for the checkout. */
async function requestedPaths(
  checkoutPath: string,
  paths: readonly string[],
): Promise<Array<{ path: string; folder: boolean }>> {
  if (paths.includes(".")) return []
  return Promise.all(
    paths.map(async (path) => ({
      path,
      folder: (await stat(join(checkoutPath, path))).isDirectory(),
    })),
  )
}

/**
 * Runs one structural search as one job of the checkout sandbox: the
 * pattern checks, then the search. The job reads the checkout, writes only
 * its job folder, and gets an empty env.
 */
export async function runStructuralSearch(input: {
  orgId: string
  repoId: string
  checkoutPath: string
  pattern: string
  lang?: string
  globs?: readonly string[]
  paths: readonly string[]
  limit: number
}): Promise<StructuralSearchMatch[]> {
  const resolved = await resolveStructuralSearchPaths(
    input.checkoutPath,
    input.paths,
  )
  const paths = resolved.paths.map(
    (path) => relative(resolved.checkoutPath, path) || ".",
  )
  // `run` takes the pattern and the language in argv, and no rules file. So
  // a search of one metavariable takes only a language name of ast-grep: no
  // request text goes into argv (ADR-079, decision 7). It searches the whole
  // checkout, and the filter of the job keeps the paths and the globs.
  const single = metavariable(input.pattern)
  // A name or an alias of ast-grep goes into argv as its own canonical name.
  const lang =
    input.lang === undefined
      ? undefined
      : (astGrepLanguage(input.lang) ?? input.lang)
  if (single && input.lang !== undefined && !astGrepLanguage(input.lang))
    throw new StructuralSearchInputError(
      `A pattern of one metavariable takes only one of these languages, or an alias of ast-grep for one: ${AST_GREP_LANGUAGES.join(", ")}`,
    )
  const scopeGid = await prepareRepositoryScope(input.orgId, input.repoId)
  // The job cannot replace the job folder: its parent is root's.
  const jobDir = join(
    repositoryJobsDir(input.orgId, input.repoId),
    randomUUID(),
  )
  await mkdir(jobDir)
  const rename =
    single?.name === undefined
      ? undefined
      : { from: single.fixed.replace(/^\$+/, ""), to: single.name }
  try {
    const scope = ruleScope(input.globs ?? [])
    if (!single && lang) {
      await writeFile(
        join(jobDir, "rules.yml"),
        astGrepRule(input.pattern, lang, scope),
      )
    } else if (!single) {
      await mkdir(join(jobDir, "check"))
      for (const language of AST_GREP_LANGUAGES)
        await writeFile(
          join(jobDir, "check", `${language}.yml`),
          astGrepRule(input.pattern, language, scope),
        )
    }
    const requested = await requestedPaths(resolved.checkoutPath, paths)
    const filter = matchFilterProgram(requested, input.globs ?? [])
    if (filter) await writeFile(join(jobDir, "filter.cjs"), filter)
    const argv = buildAstGrepArgv({
      ...input,
      lang,
      rules: join(jobDir, "rules.yml"),
      noIgnore: (input.globs ?? []).some((glob) => !glob.startsWith("!"))
        ? "all"
        : requested.length > 0
          ? "hidden"
          : undefined,
    })
    // `run` exits with 1 when it finds nothing. A search at the file size
    // limit ends with SIGXFSZ: its matches up to the limit count.
    const failed = ({ exitCode, stderr }: SandboxResult) =>
      exitCode !== 0 &&
      !(single && exitCode === 1 && stderr.trim() === "") &&
      exitCode !== 128 + 25
    // ast-grep reads repository files: a job (ADR-079, decision 7).
    const result = await withSandboxJob(() =>
      startSandboxJob({
        kind: "astgrep",
        orgId: input.orgId,
        scopeGid,
        read: [resolved.checkoutPath],
        write: [jobDir],
        argv: childArgv(["sh", "-c", SEARCH_SCRIPT, "sh", jobDir, ...argv], {
          ...input,
          cwd: resolved.checkoutPath,
        }),
        cwd: resolved.checkoutPath,
        env: {},
      }),
    )
    if (failed(result)) {
      const stderr = result.stderr.trim()
      throw new Error(
        stderr.startsWith("ast-grep failed")
          ? stderr
          : `ast-grep failed with exit code ${result.exitCode}${stderr ? `: ${stderr}` : ""}`,
      )
    }
    return await readMatches(
      join(jobDir, "matches.json"),
      input.limit,
      resolved.checkoutPath,
      rename,
    )
  } finally {
    await removeTree(jobDir)
  }
}

/**
 * The canonical name of a language of ast-grep 0.51.3, the version of the
 * image, for a name or an alias in any letter case, as `--lang` takes them.
 */
function astGrepLanguage(name: string): string | undefined {
  const lower = name.toLowerCase()
  if ((AST_GREP_LANGUAGES as readonly string[]).includes(lower)) return lower
  return Object.hasOwn(AST_GREP_ALIASES, lower)
    ? AST_GREP_ALIASES[lower]
    : undefined
}

/** The aliases that ast-grep 0.51.3 takes for `--lang` (probed in the image). */
const AST_GREP_ALIASES: Record<string, string> = {
  cc: "cpp",
  "c++": "cpp",
  cxx: "cpp",
  cs: "csharp",
  ex: "elixir",
  golang: "go",
  hs: "haskell",
  js: "javascript",
  jsx: "javascript",
  kt: "kotlin",
  md: "markdown",
  py: "python",
  rb: "ruby",
  rs: "rust",
  sol: "solidity",
  ts: "typescript",
  yml: "yaml",
}

/**
 * The languages of ast-grep 0.51.3, the version of the image: each name that
 * `--lang` takes, without the aliases.
 */
const AST_GREP_LANGUAGES = [
  "bash",
  "c",
  "cpp",
  "csharp",
  "css",
  "dart",
  "elixir",
  "go",
  "haskell",
  "hcl",
  "html",
  "java",
  "javascript",
  "json",
  "kotlin",
  "lua",
  "markdown",
  "nix",
  "php",
  "python",
  "ruby",
  "rust",
  "scala",
  "solidity",
  "swift",
  "tsx",
  "typescript",
  "yaml",
  "zig",
]
