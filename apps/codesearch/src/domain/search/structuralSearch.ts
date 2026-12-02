import { randomUUID } from "node:crypto"
import { mkdir, realpath, writeFile } from "node:fs/promises"
import { isAbsolute, join, relative, resolve, sep } from "node:path"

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
  runInCheckoutSandbox,
  type SandboxRunner,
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

/** The files that a search reads, as the `files` and `ignores` of its rule. */
type RuleScope = { files?: string[]; ignores: string[] }

/**
 * The scope of the rule of a search. The user globs go to `files` (a glob)
 * and `ignores` (a `!glob`). Without a user glob, the requested paths go to
 * `files`; with one, the broker keeps only the matches in the paths
 * (`inPaths`). The `.git` folders are always left out.
 */
function ruleScope(
  globs: readonly string[],
  paths: readonly string[],
): RuleScope {
  const files = globs.filter((glob) => !glob.startsWith("!"))
  const ignores = [
    ...globs
      .filter((glob) => glob.startsWith("!"))
      .map((glob) => glob.slice(1)),
    ".git/**",
    "**/.git/**",
  ]
  if (files.length > 0) return { files, ignores }
  if (paths.includes(".")) return { ignores }
  // A path names one file or a folder; its glob characters are literal.
  const literal = (path: string) => path.replaceAll(/[*?[\]{}\\]/g, "\\$&")
  return {
    files: paths.flatMap((path) => [literal(path), `${literal(path)}/**`]),
    ignores,
  }
}

/**
 * The ast-grep rule of one language, as one line. It is JSON, which YAML
 * reads as it is, so no character of the pattern or of a glob needs quoting.
 */
function astGrepRule(
  pattern: string,
  language: string,
  scope: RuleScope,
): string {
  const rule = {
    id: "structural-search",
    language,
    rule: { pattern },
    ...scope,
  }
  return `${JSON.stringify(rule)}\n`
}

/**
 * For a pattern of one metavariable (`$NAME`, `$$$ARGS`, `$$$`): the same
 * kind of metavariable with a fixed name, and the requested name. It matches
 * any node, and a `scan` rule must name a node kind, so only `run` takes it,
 * with the pattern in argv. The requester chooses the name, so argv gets the
 * fixed name (ADR-079, decision 7), and each match gets its capture back
 * under the requested name. Undefined for each other pattern.
 */
function isMetavariable(pattern: string): boolean {
  return /^(\$\$\$|\$(\$\$)?[A-Z_][A-Z0-9_]*)$/.test(pattern)
}

/**
 * The argv of ast-grep for one search, in the checkout (the cwd). Each
 * process can read the argv of each other process (ADR-079, decision 7), so
 * it holds no text of the request: the pattern, the globs and the paths are
 * in the rules file `rules`. Only a pattern of one metavariable, which holds
 * no text of a tenant, goes to `run` in argv.
 */
export function buildAstGrepArgv(input: {
  pattern: string
  lang?: string
  rules: string
}): string[] {
  // Use an empty config. Without --config, ast-grep reads an sgconfig.yml
  // from the checkout, and codesearch uses only its own config.
  if (!isMetavariable(input.pattern))
    return [
      "ast-grep",
      "scan",
      "--config",
      "/dev/null",
      "--rule",
      input.rules,
      "--json=stream",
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
    ".",
  ]
}

/**
 * A search of one metavariable with globs, paths or an unknown language:
 * they would be in argv.
 */
export class StructuralSearchInputError extends Error {}

async function parseMatch(
  line: string,
  checkoutPath: string,
  rename: { from: string; to: string } | undefined,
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
  // `scan` adds the fields of its rule; the match is the one of `run`. The
  // argv gives relative paths, so give `file` as the path in the checkout,
  // as before.
  const match: StructuralSearchMatch = {
    ...(value as StructuralSearchMatch),
    file,
  }
  for (const key of ["ruleId", "severity", "note", "message", "labels"])
    delete match[key]
  const captures = match["metaVariables"] as
    | Record<string, Record<string, unknown> | undefined>
    | undefined
  if (rename && captures)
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
 * matches to `<job>/matches.json`, with at most MAX_MATCH_FILE_BYTES.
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
exec "$@" >"$job/matches.json"
`

async function readMatches(
  path: string,
  limit: number,
  checkoutPath: string,
  paths: readonly string[],
): Promise<StructuralSearchMatch[]> {
  const inPaths = (file: string) =>
    paths.includes(".") ||
    paths.some((dir) => {
      const inside = relative(join(checkoutPath, dir), file)
      return inside === "" || !(inside.startsWith("..") || isAbsolute(inside))
    })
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
    const match = await parseMatch(line, checkoutPath)
    if (match && inPaths(String(match.file))) matches.push(match)
  }
  return matches
}

/**
 * Runs one structural search as one job of the checkout sandbox: the
 * pattern checks, then the search. The job reads the checkout, writes only
 * its job folder, and gets an empty env.
 */
export async function runStructuralSearch(input: {
  orgId: string
  repoId: string
  /** The start path of the job: `runInCheckoutSandbox`, or a test stand-in. */
  sandbox?: SandboxRunner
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
  // a search of one metavariable takes no globs and no paths (the whole
  // checkout), and only a language name of ast-grep: no request text goes
  // into argv (ADR-079, decision 7).
  const metavariable = isMetavariable(input.pattern)
  if (metavariable && (input.globs?.length || paths.some((p) => p !== ".")))
    throw new StructuralSearchInputError(
      "A pattern of one metavariable takes no globs and no paths",
    )
  if (
    metavariable &&
    input.lang !== undefined &&
    !(AST_GREP_LANGUAGES as readonly string[]).includes(input.lang)
  )
    throw new StructuralSearchInputError(
      `A pattern of one metavariable takes only one of these languages: ${AST_GREP_LANGUAGES.join(", ")}`,
    )
  const scopeGid = await prepareRepositoryScope(input.orgId, input.repoId)
  // The job cannot replace the job folder: its parent is root's.
  const jobDir = join(
    repositoryJobsDir(input.orgId, input.repoId),
    randomUUID(),
  )
  await mkdir(jobDir)
  try {
    if (!metavariable && input.lang) {
      await writeFile(
        join(jobDir, "rules.yml"),
        astGrepRule(
          input.pattern,
          input.lang,
          ruleScope(input.globs ?? [], paths),
        ),
      )
    } else if (!metavariable) {
      const scope = ruleScope(input.globs ?? [], paths)
      await mkdir(join(jobDir, "check"))
      for (const language of AST_GREP_LANGUAGES)
        await writeFile(
          join(jobDir, "check", `${language}.yml`),
          astGrepRule(input.pattern, language, scope),
        )
    }
    const argv = buildAstGrepArgv({
      ...input,
      rules: join(jobDir, "rules.yml"),
    })
    // ast-grep reads repository files: a job (ADR-079, decision 7).
    const result = await withSandboxJob(() =>
      (input.sandbox ?? runInCheckoutSandbox)({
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
    // `run` exits with 1 when it finds nothing. A search at the file size
    // limit ends with SIGXFSZ: its matches up to the limit count.
    const noMatch =
      metavariable && result.exitCode === 1 && result.stderr.trim() === ""
    const fileFull = result.exitCode === 128 + 25
    if (result.exitCode !== 0 && !noMatch && !fileFull) {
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
      paths,
    )
  } finally {
    await removeTree(jobDir)
  }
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
