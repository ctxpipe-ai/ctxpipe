import { githubPins } from "../../models/workspace-source-state.js"
import { normalizeWorkspaceRepositoryUrl } from "../workspaces/slug.js"
import {
  type PreviousSourceRow,
  resolveSourceRows,
  type SourceFileBlob,
} from "./projection-plan.js"
import {
  BITBUCKET_ORIGIN,
  GITLAB_ORIGIN,
  gitSourceScopeUrl,
  sourceRepositoryUrls,
} from "./providers/git.js"
import { githubSourceScopeRepositories } from "./providers/github.js"
import type { RepositoryRename } from "./repository-renames.js"
import { checkSourcePath } from "./source-file.js"
import { SOURCES_FOLDER_PREFIX } from "./source-tree.js"
import { SOURCES_FILE_PATH } from "./sources-file.js"

type DeclaredGithubRepository = {
  gitUrl: string
  ref: string | null
  connectionId: string
  /** The file that declares it: `.ctxpipe/sources.yaml` or a source file. */
  path: string
}

/**
 * The linked repositories that the GitHub sources of a Workspace declare,
 * each with its ref and the connection that reads it. It reads the rows of
 * {@link resolveSourceRows}, so it has the winners of the projection: each
 * `ok` GitHub row in row order (the entries of `.ctxpipe/sources.yaml` until
 * CTX-721 T11, then the source files in byte order). When `connectionIds`
 * (the org's GitHub connections) is set, a source with another connection
 * links nothing. An invalid file or entry declares nothing; the projection
 * shows its error. A YAML entry can still name the Workspace repository;
 * the caller skips it.
 */
export function githubSourceRepositories(
  text: string | null,
  connectionIds: ReadonlySet<string> | null,
  sourceFiles: ReadonlyArray<SourceFileBlob> = [],
  options: {
    /** The rows of the previous projected revision: they decide the winners. */
    previousRows?: ReadonlyArray<PreviousSourceRow>
    workspaceUrl?: string | null
    /** The GitHub repository renames of the Workspace (CTX-1752). */
    renames?: readonly RepositoryRename[]
  } = {},
): DeclaredGithubRepository[] {
  const rows = resolveSourceRows({
    text,
    files: sourceFiles,
    connections:
      connectionIds === null
        ? null
        : new Map([...connectionIds].map((id) => [id, { id, type: "github" }])),
    previousRows: options.previousRows,
    workspaceUrl: options.workspaceUrl,
    renames: options.renames,
  })
  return declaredGithubRepositories(rows)
}

type SourceRows = ReturnType<typeof resolveSourceRows>

function declaredGithubRepositories(
  rows: SourceRows,
): DeclaredGithubRepository[] {
  const linked = new Set<string>()
  return linkingOrder(rows).flatMap((row) => {
    const connectionId = row.connectionId
    if (row.provider !== "github" || row.status !== "ok" || !connectionId)
      return []
    return githubSourceScopeRepositories(row.scope).flatMap(({ name, ref }) => {
      const gitUrl = normalizeWorkspaceRepositoryUrl(
        `https://github.com/${name}`,
      )
      if (linked.has(gitUrl)) return []
      linked.add(gitUrl)
      return [
        {
          gitUrl,
          ref,
          connectionId,
          path: row.sourceKey.startsWith(SOURCES_FOLDER_PREFIX)
            ? row.sourceKey
            : SOURCES_FILE_PATH,
        },
      ]
    })
  })
}

/**
 * Each `ok` plain git source of a Workspace revision (CTX-815): its file, and
 * its URL in the checked form, with the winners of the projection.
 */
export function plainGitSources(
  sourceFiles: ReadonlyArray<SourceFileBlob>,
  options: {
    previousRows?: ReadonlyArray<PreviousSourceRow>
    workspaceUrl?: string | null
  } = {},
): Array<{ path: string; url: string }> {
  return declaredPlainGit(
    resolveSourceRows({
      text: null,
      files: sourceFiles,
      connections: null,
      previousRows: options.previousRows,
      workspaceUrl: options.workspaceUrl,
    }),
  )
}

function declaredPlainGit(
  rows: SourceRows,
): Array<{ path: string; url: string }> {
  return rows.flatMap((row) => {
    const url =
      row.provider === "git" && row.status === "ok"
        ? gitSourceScopeUrl(row.scope)
        : null
    return url ? [{ path: row.sourceKey, url }] : []
  })
}

/**
 * The repositories of a Workspace revision, from one resolve of its sources:
 * the ones of {@link githubSourceRepositories}, and `byFile`, the repository
 * URL of each source file that names a GitHub or a plain git repository. The
 * `CHANGED` claims match `byFile`. GitLab and Bitbucket ignore the case of a
 * path, and their mirrors write the lowercase one.
 */
export function sourceFileRepositories(
  text: string | null,
  files: ReadonlyArray<SourceFileBlob>,
  options: {
    previousRows?: ReadonlyArray<PreviousSourceRow>
    workspaceUrl?: string | null
    renames?: readonly RepositoryRename[]
  },
): { github: DeclaredGithubRepository[]; byFile: Map<string, string> } {
  const rows = resolveSourceRows({ text, files, connections: null, ...options })
  const github = declaredGithubRepositories(rows)
  const byFile = new Map([
    ...github
      .filter((source) => source.path.startsWith(SOURCES_FOLDER_PREFIX))
      .map((source) => [source.path, source.gitUrl] as const),
    ...declaredPlainGit(rows)
      .filter((source) => source.path.startsWith(SOURCES_FOLDER_PREFIX))
      .map(({ path, url }) => {
        const gitUrl = normalizeWorkspaceRepositoryUrl(url)
        return [
          path,
          [GITLAB_ORIGIN, BITBUCKET_ORIGIN].some((origin) =>
            gitUrl.startsWith(`${origin}/`),
          )
            ? gitUrl.toLowerCase()
            : gitUrl,
        ] as const
      }),
  ])
  return { github, byFile }
}

/**
 * The source file path of each repository that an `ok` GitHub or plain git
 * source file row names, by normalized repository URL (ADR-050 decision 6,
 * CTX-815). The rows are the rows of the projection (stored, or from
 * {@link resolveSourceRows}), so the winner of a repository that two files
 * name is the winner of the projection. A row of `.ctxpipe/sources.yaml` has
 * no source path. Ingestion v2 writes this path into `sources` (ADR-052
 * section 3).
 */
export function repositorySourcePaths(
  rows: ReadonlyArray<{
    sourceKey: string
    provider: string | null
    status: string
    scope: unknown
  }>,
): Map<string, string> {
  const paths = new Map<string, string>()
  for (const row of rows) {
    if (row.status !== "ok" || !checkSourcePath(row.sourceKey).ok) continue
    for (const gitUrl of sourceRepositoryUrls(row))
      if (!paths.has(gitUrl)) paths.set(gitUrl, row.sourceKey)
  }
  return paths
}

/**
 * {@link repositorySourcePaths} of the source files at a revision, with the
 * stored rows of the Workspace as the previous rows of the projection.
 */
export function repositorySourcePathsAtRevision(
  sourceFiles: ReadonlyArray<SourceFileBlob>,
  previousRows: ReadonlyArray<PreviousSourceRow>,
): Map<string, string> {
  return repositorySourcePaths(
    resolveSourceRows({
      text: null,
      files: sourceFiles,
      connections: null,
      previousRows,
    }),
  )
}

/**
 * The rows in the order that links their repositories: the source files
 * first, then the YAML entries in file order. A source file that can link
 * holds its repository alone (the projection makes a second one invalid),
 * and a YAML entry skips a repository that a file or an earlier entry links.
 */
export function linkingOrder<T extends { sourceKey: string }>(
  rows: readonly T[],
): T[] {
  const isFile = (row: T) => row.sourceKey.startsWith(SOURCES_FOLDER_PREFIX)
  return [...rows.filter(isFile), ...rows.filter((row) => !isFile(row))]
}

/**
 * The source file path of the GitHub source row that pins `gitUrl`, or null
 * when no row with a source path does (for example a row of the YAML dual
 * read). The pull request mirror stamps it into each file.
 */
export function githubSourcePathOf(
  rows: ReadonlyArray<{
    id: string
    provider: string | null
    state: unknown
    sourceKey: string
  }>,
  gitUrl: string,
): string | null {
  const target = normalizeWorkspaceRepositoryUrl(gitUrl)
  const row = rows.find(
    (candidate) =>
      checkSourcePath(candidate.sourceKey).ok &&
      githubPins(candidate).some(
        (pin) => normalizeWorkspaceRepositoryUrl(pin.gitUrl) === target,
      ),
  )
  return row?.sourceKey ?? null
}
