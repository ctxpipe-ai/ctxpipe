import { realpath } from "node:fs/promises"
import { isAbsolute, relative, resolve, sep } from "node:path"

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
 * The languages of ast-grep 0.51
 * (https://ast-grep.github.io/reference/languages.html). Without a language,
 * `ast-grep run` takes the language of each file from its extension, and it
 * skips a language where the pattern does not parse.
 */
const AST_GREP_LANGUAGES = [
  "bash",
  "c",
  "cpp",
  "csharp",
  "css",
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
]

/**
 * The ast-grep rules of one search, one for each language, in the YAML
 * stream that `ast-grep scan --rule` reads. Each rule is JSON, which YAML
 * reads as it is, so no character of the pattern needs quoting.
 */
export function astGrepRules(pattern: string, languages: readonly string[]) {
  return languages
    .map((language) =>
      JSON.stringify({
        id: "structural-search",
        language,
        rule: { pattern },
      }),
    )
    .join("\n---\n")
}

/**
 * The argv of ast-grep for one search. The rules, which hold the pattern,
 * come on stdin and never in argv (ADR-079, decision 7: each process can
 * read the argv of each other process). `paths` are relative to the checkout,
 * which is the cwd, so the argv holds no org or repository id.
 */
export function buildAstGrepArgv(input: {
  globs?: readonly string[]
  paths: readonly string[]
}): string[] {
  // Use an empty config. Without --config, ast-grep reads an sgconfig.yml
  // from the checkout, and codesearch uses only its own config.
  const argv = [
    "ast-grep",
    "scan",
    "--config",
    "/dev/null",
    "--rule",
    "/dev/stdin",
    "--json=stream",
  ]
  for (const glob of input.globs ?? []) {
    argv.push("--globs", glob)
  }
  // A user glob skips the hidden file check. The last matching glob wins, so
  // this exclusion must come after every user glob.
  argv.push("--globs", "!.git", "--", ...input.paths)
  return argv
}

async function parseMatch(
  line: string,
  checkoutPath: string,
): Promise<StructuralSearchMatch | undefined> {
  const value: unknown = JSON.parse(line)
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("ast-grep returned an invalid JSON match")
  }
  if (typeof (value as StructuralSearchMatch).file !== "string") {
    throw new Error("ast-grep returned a match without a file path")
  }
  const matchPath = await realpath(
    resolve(checkoutPath, (value as StructuralSearchMatch).file as string),
  )
  assertWithinCheckout(checkoutPath, matchPath)
  // Drop a .git match, because .git/config can hold a clone token.
  if (hasGitSegment(relative(checkoutPath, matchPath))) return undefined
  // `scan` adds the fields of its rule; the match is the one of `run`. The
  // argv gives relative paths, so give `file` as the path in the checkout,
  // as before.
  const match: StructuralSearchMatch = {
    ...(value as StructuralSearchMatch),
    file: resolve(
      checkoutPath,
      (value as StructuralSearchMatch).file as string,
    ),
  }
  for (const key of ["ruleId", "severity", "note", "message", "labels"])
    delete match[key]
  return match
}

async function readMatches(
  stream: ReadableStream<Uint8Array> | null,
  limit: number,
  checkoutPath: string,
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
        const match = await parseMatch(line, checkoutPath)
        if (match) matches.push(match)
      }
      newline = pending.indexOf("\n")
    }

    if (done) break
  }

  const finalLine = pending.trim()
  if (finalLine && matches.length < limit) {
    const match = await parseMatch(finalLine, checkoutPath)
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
  const languages = input.lang
    ? [input.lang]
    : await patternLanguages(input.pattern)
  if (languages.length === 0) return []
  const argv = buildAstGrepArgv({
    globs: input.globs,
    paths: resolved.paths.map(
      (path) => relative(resolved.checkoutPath, path) || ".",
    ),
  })
  const subprocess = Bun.spawn(argv, {
    cwd: resolved.checkoutPath,
    stdin: new TextEncoder().encode(astGrepRules(input.pattern, languages)),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [matches, stderr, exitCode] = await Promise.all([
    readMatches(subprocess.stdout, input.limit, resolved.checkoutPath),
    new Response(subprocess.stderr).text(),
    subprocess.exited,
  ])
  if (exitCode !== 0) {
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
 * with a pattern that does not parse fails the whole scan. Each check reads
 * no file (`/dev/null` has no language).
 */
async function patternLanguages(pattern: string): Promise<string[]> {
  const parses = await Promise.all(
    AST_GREP_LANGUAGES.map(async (language) => {
      const subprocess = Bun.spawn(
        [
          "ast-grep",
          "scan",
          "--config",
          "/dev/null",
          "--rule",
          "/dev/stdin",
          "/dev/null",
        ],
        {
          cwd: "/",
          stdin: new TextEncoder().encode(astGrepRules(pattern, [language])),
          stdout: "ignore",
          stderr: "ignore",
        },
      )
      return (await subprocess.exited) === 0
    }),
  )
  return AST_GREP_LANGUAGES.filter((_, index) => parses[index])
}
