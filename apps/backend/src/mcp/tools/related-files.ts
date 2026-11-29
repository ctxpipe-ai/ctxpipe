import { globCheckoutFiles } from "../../domain/codeIngestion/codesearchClient.js"
import { log } from "../../observability/logger.js"
import { languageOfPath } from "../framework/languages.js"
import { type CodeRepository, searchCodeText } from "../framework/org-code.js"
import { formatRef } from "../framework/refs.js"
import type { CallOrg } from "../framework/tool-org.js"

/**
 * The time for all lookups of one call. A lookup that takes longer gives
 * no `related` field, and the tool result does not wait for it.
 */
const RELATED_BUDGET_MS = 1_500

/** Folder names that hold tests in the usual layouts of each language. */
const TEST_FOLDERS = new Set(["test", "tests", "__tests__", "spec", "specs"])

/**
 * A test file name and the stem of the file that it tests: `test_<stem>`,
 * `<stem>_test`, `<stem>_spec`, `<stem>Test`, `<stem>Tests`, `<stem>Spec`
 * (with any extension), or `<stem>.test.*` and `<stem>.spec.*`.
 */
const TEST_NAME =
  /^(?:test_([^.]+)|([^.]+?)(?:_test|_spec|Tests?|Spec)|([^.]+)\.(?:test|spec))\./

/** Stems that name their folder as a module, such as `index.ts`. */
const FOLDER_MODULES = new Set(["index", "__init__", "mod", "main"])

type FileName = {
  /** The stem of the tested file (the stem of the file itself for a non-test). */
  subject: string
  /** The test name conventions or a test folder say that this is a test. */
  isTest: boolean
  folders: string[]
  family: string
}

/** The parts of a path that the test match uses, or null for no stem. */
function fileName(path: string): FileName | null {
  const parts = path.split("/")
  const name = parts.pop() ?? ""
  const test = TEST_NAME.exec(name)
  const subject = test
    ? (test[1] ?? test[2] ?? test[3])
    : name.slice(0, name.indexOf(".") < 0 ? undefined : name.indexOf("."))
  // A stem with glob characters cannot go into the brace pattern.
  if (!subject || !/^[\w-]+$/.test(subject)) return null
  const language = languageOfPath(path)
  return {
    subject,
    isTest:
      test !== null ||
      parts.some((part) => TEST_FOLDERS.has(part.toLowerCase())),
    folders: parts,
    // A JavaScript test can test a TypeScript file.
    family:
      language === "TypeScript" || language === "JavaScript"
        ? "js"
        : (language ?? name.slice(name.lastIndexOf(".") + 1)),
  }
}

/** The folders of `source` that `other` has too: the nearest files share most. */
function nearness(source: FileName, other: FileName): number {
  const folders = new Set(other.folders)
  return source.folders.filter((folder) => folders.has(folder)).length
}

/** The test files (and, for a test, the tested file) of each path. */
async function testFiles(
  org: CallOrg,
  repository: CodeRepository,
  paths: readonly string[],
  perFile: number,
): Promise<Map<string, string[]>> {
  const sources = paths.flatMap((path) => {
    const name = fileName(path)
    return name ? [{ path, name }] : []
  })
  const subjects = [...new Set(sources.map(({ name }) => name.subject))]
  const related = new Map<string, string[]>()
  if (subjects.length === 0) return related
  // One glob for all paths: the file of each stem, and each test name of it.
  // The glob request takes at most 512 characters.
  const head = "**/{test_,}{"
  const tail = "}{_test,_spec,Test,Tests,Spec,}.*"
  const fitted: string[] = []
  let length = head.length + tail.length
  for (const subject of subjects) {
    length += subject.length + 1
    if (length > 512) break
    fitted.push(subject)
  }
  const found = await globCheckoutFiles({
    repositoryId: repository.repositoryId,
    orgId: org.id,
    sha: repository.sha,
    request: {
      pattern: `${head}${fitted.join(",")}${tail}`,
      onlyFiles: true,
      dot: false,
      limit: 500,
    },
  })
  const candidates = found.entries.flatMap((entry) => {
    const name = entry.type === "file" ? fileName(entry.path) : null
    return name ? [{ path: entry.path, name }] : []
  })
  for (const source of sources) {
    const matches = candidates
      .filter(
        ({ path, name }) =>
          path !== source.path &&
          name.subject === source.name.subject &&
          name.family === source.name.family &&
          // A non-test file gets its tests. A test gets the tested file and
          // the other tests of it.
          (source.name.isTest || name.isTest),
      )
      .map((candidate) => ({
        ...candidate,
        // For a test, the tested file comes first. Then the nearest files.
        rank:
          (candidate.name.isTest ? 0 : 1_000) +
          nearness(source.name, candidate.name),
      }))
      .sort(
        (a, b) =>
          b.rank - a.rank ||
          a.path.length - b.path.length ||
          a.path.localeCompare(b.path),
      )
      .slice(0, perFile)
    if (matches.length)
      related.set(
        source.path,
        matches.map(({ path }) =>
          formatRef({ kind: "file", handle: repository.handle, path }),
        ),
      )
  }
  return related
}

/**
 * A few files of the repository that import the file at `path`: a regex
 * search for an import line that names its module. Test files are left
 * out. Files whose import line also names the parent folder come first.
 */
async function importers(
  org: CallOrg,
  repository: CodeRepository,
  path: string,
  limit: number,
): Promise<string[]> {
  const name = fileName(path)
  if (!name) return []
  const parent = name.folders.at(-1)
  const module = FOLDER_MODULES.has(name.subject) ? parent : name.subject
  if (!module || !/^[\w-]{3,}$/.test(module)) return []
  const answer = await searchCodeText(
    org,
    { repositories: [repository], excluded: [], skipped: [] },
    {
      query: `\\b(import|from|require|require_relative|include|use|using)\\b.*\\b${module}\\b`,
      mode: "regex",
      caseSensitive: true,
      limit: 20,
      deadlineMs: RELATED_BUDGET_MS,
    },
  )
  return answer.results
    .flatMap((file) => {
      const other = fileName(file.path)
      // The test lookup gives the tests: an importer is code that uses it.
      if (
        file.path === path ||
        !other ||
        other.isTest ||
        other.family !== name.family
      )
        return []
      const namesParent =
        parent !== undefined &&
        file.matches.some((match) => match.snippet.includes(parent))
      return [{ path: file.path, namesParent }]
    })
    .sort((a, b) => Number(b.namesParent) - Number(a.namesParent))
    .slice(0, limit)
    .map(({ path: found }) =>
      formatRef({ kind: "file", handle: repository.handle, path: found }),
    )
}

/**
 * The refs of the files that go with each repository file of a result: its
 * test files by the usual name conventions (`test_<stem>`, `<stem>_test`,
 * `<stem>.test`, `<stem>.spec`, `<stem>Test`, also in a `test/` or `tests/`
 * mirror), nearest first. With `importers`, a few files that import it come
 * after its tests. One glob of the checkout for all paths, and one code
 * search for each path with `importers`. A failed lookup gives no refs of
 * its kind. When all lookups take more than 1.5 s, the map is empty. The
 * tool result never fails for a lookup.
 */
export async function relatedFiles(
  org: CallOrg,
  repository: CodeRepository,
  paths: readonly string[],
  options: { perFile: number; importers?: number },
): Promise<Map<string, string[]>> {
  // Each lookup fails alone: the tests stay when the code search fails.
  const failed = <T>(empty: T) => {
    // The error text can echo a path. Keep it off the event.
    log.warn({
      step: "mcp.related_files.failed",
      repositoryId: repository.repositoryId,
    })
    return empty
  }
  const lookup = async () => {
    const [tests, imported] = await Promise.all([
      testFiles(org, repository, paths, options.perFile).catch(() =>
        failed(new Map<string, string[]>()),
      ),
      Promise.all(
        paths.map((path) =>
          options.importers
            ? importers(org, repository, path, options.importers).catch(() =>
                failed<string[]>([]),
              )
            : [],
        ),
      ),
    ])
    const related = new Map<string, string[]>()
    paths.forEach((path, index) => {
      // The importers are no tests, so no ref comes twice.
      const refs = [...(tests.get(path) ?? []), ...(imported[index] ?? [])]
      if (refs.length) related.set(path, refs)
    })
    return related
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      lookup(),
      new Promise<Map<string, string[]>>((resolve) => {
        timer = setTimeout(() => resolve(new Map()), RELATED_BUDGET_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
