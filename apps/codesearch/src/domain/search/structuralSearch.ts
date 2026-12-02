import { realpath } from "node:fs/promises"
import { isAbsolute, relative, resolve, sep } from "node:path"

import { spawnBroker } from "../../utils/brokerSpawn.js"
import { withSandboxJob } from "../indexing/indexerProcessSemaphore.js"
import {
  hasGitSegment,
  resolveContainedRealPath,
} from "../repositories/paths.js"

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

/**
 * The ast-grep rules of one search, one for each language, as the stdin of
 * `ast-grep scan --rule /dev/stdin`: a YAML stream. Each rule is JSON, which
 * YAML reads as it is, so no character of the pattern needs quoting.
 */
function astGrepRules(
  pattern: string,
  languages: readonly string[],
): Uint8Array {
  return new TextEncoder().encode(
    languages
      .map((language) =>
        JSON.stringify({
          id: "structural-search",
          language,
          rule: { pattern },
        }),
      )
      .join("\n---\n"),
  )
}

/**
 * The argv of `ast-grep scan` with the rules on stdin. The rules hold the
 * pattern, so it is never in argv (ADR-079, decision 7: each process can
 * read the argv of each other process).
 */
function astGrepScan(args: readonly string[]): string[] {
  // Use an empty config. Without --config, ast-grep reads an sgconfig.yml
  // from the checkout, and codesearch uses only its own config.
  return [
    "ast-grep",
    "scan",
    "--config",
    "/dev/null",
    "--rule",
    "/dev/stdin",
    ...args,
  ]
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
 * The argv of ast-grep for one search. `paths` are relative to the
 * checkout, which is the cwd, so the argv holds no org or repository id.
 * The pattern is in argv only when it is one metavariable, with a fixed
 * name; else it is in the rules on stdin.
 */
export function buildAstGrepArgv(input: {
  pattern: string
  lang?: string
  globs?: readonly string[]
  paths: readonly string[]
}): string[] {
  const args = ["--json=stream"]
  for (const glob of input.globs ?? []) {
    args.push("--globs", glob)
  }
  // A user glob skips the hidden file check. The last matching glob wins, so
  // this exclusion must come after every user glob.
  args.push("--globs", "!.git", "--", ...input.paths)
  const single = metavariable(input.pattern)
  if (!single) return astGrepScan(args)
  return [
    "ast-grep",
    "run",
    "--config",
    "/dev/null",
    "--pattern",
    single.fixed,
    ...(input.lang ? ["--lang", input.lang] : []),
    ...args,
  ]
}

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

async function readMatches(
  stream: ReadableStream<Uint8Array> | null,
  limit: number,
  checkoutPath: string,
  rename: { from: string; to: string } | undefined,
): Promise<StructuralSearchMatch[]> {
  if (!stream) return []

  const matches: StructuralSearchMatch[] = []
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let pending = ""

  while (true) {
    const { done, value } = await reader.read()
    pending += decoder.decode(value, { stream: !done })

    let newline = pending.indexOf("\n")
    while (newline >= 0) {
      const line = pending.slice(0, newline).trim()
      pending = pending.slice(newline + 1)
      if (line && matches.length < limit) {
        const match = await parseMatch(line, checkoutPath, rename)
        if (match) matches.push(match)
      }
      newline = pending.indexOf("\n")
    }

    if (done) break
  }

  const finalLine = pending.trim()
  if (finalLine && matches.length < limit) {
    const match = await parseMatch(finalLine, checkoutPath, rename)
    if (match) matches.push(match)
  }
  return matches
}

export async function runStructuralSearch(input: {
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
  const single = metavariable(input.pattern)
  let stdin: Uint8Array | "ignore" = "ignore"
  if (!single) {
    const languages = input.lang
      ? [input.lang]
      : await patternLanguages(input.pattern)
    if (languages.length === 0) return []
    stdin = astGrepRules(input.pattern, languages)
  }
  const argv = buildAstGrepArgv({
    ...input,
    paths: resolved.paths.map(
      (path) => relative(resolved.checkoutPath, path) || ".",
    ),
  })
  const rename =
    single?.name === undefined
      ? undefined
      : { from: single.fixed.replace(/^\$+/, ""), to: single.name }
  // ast-grep reads repository files: a job (ADR-079, decision 7). The job
  // side of the lock stays until ast-grep has ended.
  const [matches, stderr, exitCode] = await withSandboxJob(async () => {
    const subprocess = spawnBroker(argv, {
      cwd: resolved.checkoutPath,
      stdin,
      stdout: "pipe",
      stderr: "pipe",
    })
    const stderrText = new Response(subprocess.stderr).text()
    try {
      const found = await readMatches(
        subprocess.stdout,
        input.limit,
        resolved.checkoutPath,
        rename,
      )
      return [found, await stderrText, await subprocess.exited] as const
    } catch (error) {
      subprocess.kill("SIGKILL")
      await subprocess.exited
      throw error
    }
  })
  // `run` exits with 1 when it finds nothing.
  const noMatch = single && exitCode === 1 && stderr.trim() === ""
  if (exitCode !== 0 && !noMatch) {
    throw new Error(
      `ast-grep failed with exit code ${exitCode}${
        stderr.trim() ? `: ${stderr.trim()}` : ""
      }`,
    )
  }
  return matches
}

/**
 * The languages of ast-grep where `pattern` parses: a rule of one language
 * with a pattern that does not parse fails the whole scan. Without a
 * language, `ast-grep run` takes the language of each file from its
 * extension, and it skips a language where the pattern does not parse. Each
 * check reads no file (`/dev/null` has no language). Another failure of a
 * check fails the search.
 */
async function patternLanguages(pattern: string): Promise<string[]> {
  // The languages of ast-grep 0.51.3, the version of the image: each name
  // that `--lang` takes, without the aliases.
  const languages = [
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
  const parses = async (language: string) => {
    const subprocess = spawnBroker(astGrepScan(["/dev/null"]), {
      cwd: "/",
      stdin: astGrepRules(pattern, [language]),
      stdout: "ignore",
      stderr: "pipe",
    })
    const [stderr, exitCode] = await Promise.all([
      new Response(subprocess.stderr).text(),
      subprocess.exited,
    ])
    if (exitCode === 0) return true
    if (stderr.includes("Cannot parse rule")) return false
    throw new Error(
      `ast-grep failed with exit code ${exitCode} when it checked the pattern for ${language}`,
    )
  }
  // Eight checks at a time.
  const found: string[] = []
  for (let at = 0; at < languages.length; at += 8) {
    const batch = languages.slice(at, at + 8)
    const results = await Promise.all(batch.map(parses))
    found.push(...batch.filter((_, index) => results[index]))
  }
  return found
}
