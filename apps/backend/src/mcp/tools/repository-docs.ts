import { log } from "../../observability/logger.js"
import { zoektLiteralQuery } from "../../retrieval/services/codeSearch.js"
import { listOrgRepositoryLinks } from "../framework/call-workspace.js"
import { resolveCodeScope, searchCodeText } from "../framework/org-code.js"
import { RepositoryHandles } from "../framework/repository-handles.js"
import type { CallOrg } from "../framework/tool-org.js"
import { codeFileRef } from "./code-results.js"

/** A Markdown doc of a linked repository, in the shape of a knowledge hit. */
export type RepositoryDocHit = {
  workspace: string
  ref: string
  title: string
  kind: "doc"
  source: "repository"
  createdAt: null
  updatedAt: null
  snippet: string
  startLine: number
  endLine: number
  score: number
  served: { branch: string; sha: string }
}

/**
 * Words that do not identify a topic. A question about docs names the docs
 * ("which docs say"), so the doc words are in the list too: the search reads
 * only docs.
 */
const STOPWORDS = new Set(
  `a about above after all also an and any are as at be been before being
  but by can could did do does doing doc docs document documentation documented
  documents each file files find for from get gets give gives has have how
  i if in into is it its list me must my need needs no not of on one or our
  out over repo repos repository say says see shall should show so some such
  tell than that the their them then there these they this those to under
  up us use used uses using want was we were what when where which while who
  why will with would you your`.split(/\s+/),
)

/**
 * The topic words of a question, at most eight: lower case, without stop
 * words, with a plain suffix cut. Codesearch matches a substring, so the
 * stem "design" also finds "designed" and "designs".
 */
function docQueryTerms(query: string): string[] {
  const terms = new Set<string>()
  for (const word of query.toLowerCase().split(/[^a-z0-9]+/)) {
    if (word.length < 3 || STOPWORDS.has(word)) continue
    const stem = word.replace(/(ing|ed|es|s)$/, "")
    terms.add(stem.length >= 4 ? stem : word)
    if (terms.size === 8) break
  }
  return [...terms]
}

/** A folder or file name that holds docs: `docs/`, `guides/`, `README.md`. */
const DOCS_PATH =
  /(^|\/)(docs?|documentation|guides?|handbook|wiki|adrs?|rfcs?|processes|runbooks?)\/|(^|\/)readme\.[a-z]+$/i

/**
 * The score of one doc: for each term, 1 for a hit in the path, 0.75 for a
 * hit in a matched heading line, 0.5 for a hit in a matched text line, as a
 * mean over the terms. A doc in a docs folder gets 0.1 more, at most 1.
 */
function docScore(
  path: string,
  lines: readonly string[],
  terms: readonly string[],
): number {
  const lowerPath = path.toLowerCase()
  const lower = lines.map((line) => line.toLowerCase())
  const headings = lower.filter((line) => /^\s*#/.test(line))
  let sum = 0
  for (const term of terms) {
    if (lowerPath.includes(term)) sum += 1
    else if (headings.some((line) => line.includes(term))) sum += 0.75
    else if (lower.some((line) => line.includes(term))) sum += 0.5
  }
  const boost = DOCS_PATH.test(path) ? 0.1 : 0
  return Math.min(1, sum / terms.length + boost)
}

/**
 * The best Markdown docs of the repositories that the searched Workspaces
 * link, for the topic words of `query`. One codesearch request with a hard
 * time limit. A doc must score 0.5 or more: the mean term hit of a doc that
 * has each term in its text. On a failure the result is empty, so that the
 * knowledge search never fails because of the docs.
 */
export async function searchRepositoryDocs(
  org: CallOrg,
  workspaces: readonly { id: string; slug: string }[],
  query: string,
  options: { limit: number; deadlineMs: number },
): Promise<RepositoryDocHit[]> {
  const terms = docQueryTerms(query)
  if (terms.length === 0 || workspaces.length === 0) return []
  try {
    const links = await listOrgRepositoryLinks(org)
    const handles = RepositoryHandles.from(links.map((link) => link.gitUrl))
    // Each repository gets the first searched Workspace that links it.
    const workspaceOf = new Map<string, string>()
    for (const workspace of workspaces)
      for (const link of links)
        if (link.workspaceId === workspace.id) {
          let handle: string
          try {
            handle = handles.resolve(link.gitUrl).handle
          } catch {
            continue // A stored URL that does not parse has no docs.
          }
          if (!workspaceOf.has(handle)) workspaceOf.set(handle, workspace.slug)
        }
    const scope = await resolveCodeScope(org, { excludeRepositories: [] })
    const repositories = scope.repositories.filter((repository) =>
      workspaceOf.has(repository.handle),
    )
    if (repositories.length === 0) return []
    // In "regex" mode with no path glob, searchCodeText sends the query to
    // Zoekt as it is, so the query can use the file atoms and "or".
    const answer = await searchCodeText(
      org,
      { repositories, excluded: [], skipped: [] },
      {
        query: [
          String.raw`file:\.(md|mdx|markdown|rst|adoc)$`,
          String.raw`-file:(changelog|node_modules/|vendor/)`,
          `(${terms.map(zoektLiteralQuery).join(" or ")})`,
        ].join(" "),
        mode: "regex",
        limit: 50,
        deadlineMs: options.deadlineMs,
      },
    )
    const hits = answer.results.flatMap((file): RepositoryDocHit[] => {
      const repository = repositories.find(
        (entry) => entry.handle === file.repository,
      )
      const workspace = workspaceOf.get(file.repository)
      if (!repository || !workspace) return []
      const ref = codeFileRef(repository, file.path)
      const path = ref.slice(repository.handle.length + 1)
      // Zoekt gives a match in the file name as line 0.
      const lines = file.matches.filter((match) => (match.line ?? 0) > 0)
      const score = docScore(
        path,
        lines.map((match) => match.snippet),
        terms,
      )
      if (score < 0.5) return []
      const heading = lines.find((match) => /^\s*#/.test(match.snippet))
      return [
        {
          workspace,
          ref,
          title: heading
            ? heading.snippet.replace(/^\s*#+\s*/, "").trim()
            : (path.split("/").at(-1) ?? path),
          kind: "doc",
          source: "repository",
          createdAt: null,
          updatedAt: null,
          snippet: lines.map((match) => match.snippet.trim()).join("\n"),
          startLine: lines[0]?.line ?? 1,
          endLine: lines.at(-1)?.line ?? 1,
          score: Math.round(score * 100) / 100,
          served: { branch: repository.branch, sha: repository.sha },
        },
      ]
    })
    return hits
      .sort((a, b) => b.score - a.score || a.ref.length - b.ref.length)
      .slice(0, options.limit)
  } catch {
    log.warn({ step: "mcp.search_knowledge.docs_failed", orgId: org.id })
    return []
  }
}
