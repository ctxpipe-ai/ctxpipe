import { z } from "zod"

import {
  type SearchHit,
  selectKnowledgeReader,
} from "../../knowledge-reader/knowledge-reader.js"
import { knowledgeViewKey } from "../../models/knowledge-state.js"
import { fitPage, shrinkItem, truncateText } from "../framework/budget.js"
import {
  listOrgWorkspaceSlugs,
  requireServed,
  resolveCallWorkspace,
} from "../framework/call-workspace.js"
import { decodeCursor, encodeCursor } from "../framework/cursor.js"
import {
  type KnowledgeNotice,
  knowledgeNoticesSchema,
  legacyKnowledgeNotices,
} from "../framework/legacy-knowledge.js"
import {
  branchArgument,
  documentTimesOutput,
  documentTimesShape,
  type Skipped,
  servedSchema,
  skippedSchema,
} from "../framework/schemas.js"
import { queryWords, snippetAround } from "../framework/snippet.js"
import { McpToolError } from "../framework/tool-errors.js"
import { defineMcpReadTool, scoredResult } from "../framework/tool-registry.js"

/** Workspaces one call searches when it names none (ADR-051 §4). */
const MAX_DEFAULT_WORKSPACES = 8

const hitSchema = z.object({
  workspace: z.string(),
  ref: z.string(),
  title: z.string().nullable(),
  kind: z.string().nullable(),
  source: z.string(),
  ...documentTimesShape,
  startLine: z.number().int(),
  endLine: z.number().int(),
  score: z.number(),
  claims: z
    .string()
    .nullable()
    .describe(
      "The claims of the unit: predicate and target, at most five. Null: none.",
    ),
  snippet: z
    .string()
    .describe(
      "The heading path of the chunk, then its text around the words of the query.",
    ),
  linked: z
    .object({
      documents: z.array(
        z.object({
          ref: z.string(),
          title: z.string().nullable(),
          predicate: z.string(),
          direction: z
            .enum(["out", "in"])
            .describe(
              "out: the hit states the relation. in: the linked document states it.",
            ),
        }),
      ),
      expand: z
        .string()
        .describe("The get_related call that walks on from the hit."),
    })
    .optional()
    .describe(
      "Only on the first hits: the documents that one relation links to the hit and that are relevant to the query (issues, pull requests, chat topics, tests, callers), best first.",
    ),
})

/** The `get_related` call that walks on from a hit, as one line. */
function expandCall(input: {
  org: string
  workspace: string
  ref: string
  query: string
  branch?: string
}): string {
  const args = {
    org: input.org,
    workspace: input.workspace,
    ...(input.branch === undefined ? {} : { branch: input.branch }),
    seeds: [input.ref],
    // A query has at most 4,000 characters. Each of the first 3 hits gives
    // the line, so a long query must not fill the page budget.
    query: truncateText(input.query, 200),
  }
  return `get_related(${JSON.stringify(args)})`
}

/**
 * The snippet of a hit: the context line of its chunk, a blank line, then
 * at most 360 characters of the chunk text around the place with the most
 * words of the query. The chunk text starts with the title and the heading
 * path on one line, then a blank line (`knowledgeChunkRows`). The snippet
 * keeps that form, so that the eval checks read its context line. With a
 * heading path, the context line leaves out the title: the hit gives it.
 */
function hitSnippet(hit: SearchHit, words: readonly string[]): string {
  const width = 360
  const split = hit.text.indexOf("\n\n")
  const line = split > 0 ? hit.text.slice(0, split) : ""
  if (!line || line.includes("\n")) return snippetAround(hit.text, words, width)
  const context =
    hit.title && line.startsWith(`${hit.title} > `)
      ? line.slice(hit.title.length + 3)
      : line
  return `${context}\n\n${snippetAround(hit.text.slice(split + 2), words, width)}`
}

/**
 * The claims of a unit on one line: at most five `PREDICATE target` pairs,
 * then the number of the others. Undefined when the unit has no claim.
 */
function claimSummary(
  claims: readonly { predicate: string | null; to: string }[],
): string | undefined {
  if (claims.length === 0) return undefined
  const shown = claims
    .slice(0, 5)
    .map(({ predicate, to }) => (predicate ? `${predicate} ${to}` : to))
  const more = claims.length - shown.length
  return truncateText(
    [...shown, ...(more > 0 ? [`+${more} more`] : [])].join("; "),
    300,
  )
}

/**
 * The hits of a page when the call gives no `limit`. The evals read recall
 * at 5; a later hit comes with the cursor.
 */
export const SEARCH_PAGE_LIMIT = 5

/**
 * One page of the search hits from `offset`, as the tool gives it without
 * the cursor, and the offset of the next page: at most `limit` hits that fit
 * the token budget. The knowledge eval measures the first page with this
 * function too.
 */
export function searchKnowledgePage(input: {
  hits: readonly SearchHit[]
  /**
   * The org slug, query and branch of the call. The snippet of each hit is
   * the text around the words of the query; the `expand` call of a hit
   * names all three.
   */
  org: string
  query: string
  branch?: string
  workspaces: readonly {
    id: string
    slug: string
    served: z.infer<typeof servedSchema>
  }[]
  skipped: Skipped[]
  partialReason?: string
  /** The Workspaces whose main-era knowledge the hits do not include. */
  notices?: KnowledgeNotice[]
  /** The line of `noRelevantMatch`, first in the page. */
  noRelevantMatch?: string
  offset: number
  limit: number
}) {
  const words = queryWords(input.query)
  // Each hit has the same keys, so that the TOON text is one table with one
  // header. The exceptions are rare: an `expiresAt`, and the `linked` block
  // of the first hits on the knowledge plane.
  const items = input.hits.map((hit) => {
    const workspace = input.workspaces.find((w) => w.id === hit.workspaceId)
    if (!workspace) throw new Error("Search returned an unknown Workspace")
    return {
      workspace: workspace.slug,
      ref: hit.path,
      title: hit.title,
      kind: hit.kind,
      source: hit.source,
      ...documentTimesOutput(hit),
      startLine: hit.startLine,
      endLine: hit.endLine,
      score: Number(hit.score.toPrecision(2)),
      claims: claimSummary(hit.claims) ?? null,
      snippet: hitSnippet(hit, words),
      ...(hit.linked?.length
        ? {
            linked: {
              documents: hit.linked.map((link) => ({
                ref: link.path,
                title: link.title && truncateText(link.title, 100),
                predicate: link.predicate,
                direction: link.direction,
              })),
              expand: expandCall({
                org: input.org,
                workspace: workspace.slug,
                ref: hit.path,
                query: input.query,
                branch: input.branch,
              }),
            },
          }
        : {}),
    }
  })
  // The provenance is once for each Workspace with a hit: the reader serves
  // one SHA for each Workspace in a call (the active projection, or the
  // plane head). It lists the Workspaces of the hits of the page.
  const servedOf = (fitted: readonly { workspace: string }[]) =>
    input.workspaces.flatMap((workspace) => {
      const hit = input.hits.find((one) => one.workspaceId === workspace.id)
      return hit && fitted.some((item) => item.workspace === workspace.slug)
        ? [
            {
              workspace: workspace.slug,
              branch: workspace.served.branch,
              sha: hit.projectionSha,
            },
          ]
        : []
    })
  const { skipped } = input
  // The line comes first in the text that the agent reads.
  const lead = input.noRelevantMatch
    ? { noRelevantMatch: input.noRelevantMatch }
    : {}
  const annotations = {
    ...(input.partialReason
      ? { partial: true, partialReason: input.partialReason }
      : {}),
    ...(input.notices?.length ? { notices: input.notices } : {}),
  }
  const { page, nextOffset, truncated } = fitPage(items, {
    offset: input.offset,
    limit: input.limit,
    maxTokens: 4_000,
    // A hit that does not fit alone first loses its linked documents: they
    // are optional context, and the hit must stay on the page.
    shrink: ({ linked, ...hit }) => (linked ? hit : shrinkItem(hit)),
    result: (fitted) => ({
      ...lead,
      served: servedOf(fitted),
      hits: fitted,
      skipped,
      ...annotations,
    }),
  })
  return {
    page: {
      ...lead,
      served: servedOf(page),
      hits: page,
      skipped,
      ...annotations,
      ...(truncated ? { truncated } : {}),
    },
    nextOffset,
  }
}

/**
 * The line that says the search found nothing relevant, or undefined
 * (CTX-1665). It never removes a hit, so recall does not change. It comes
 * when an ended search has no hit, or when the top hit of the plane has a
 * p(answers) under the cutoff. `scoresAreAnswerProbabilities`: the stack gives the
 * p(answers) of Jev in score order (the plane). A partial result has the
 * search order, so it gets no line. ADR-051 section 11 gives the reason for
 * the cutoff.
 */
function noRelevantMatch(input: {
  hits: readonly { score: number }[]
  scoresAreAnswerProbabilities: boolean
  partial: boolean
  searched: readonly string[]
  filters: readonly string[]
  /** Workspaces or knowledge that the search did not read. */
  incomplete: boolean
  skipped: readonly Skipped[]
}): string | undefined {
  const cutoff = 0.35
  if (input.partial) return undefined
  if (input.searched.length === 0)
    return input.skipped.length
      ? `No relevant match: no Workspace was ready to search (skipped: ${truncateText(
          input.skipped
            .map(
              (entry) =>
                `${entry.workspace ?? entry.repository} ${entry.reason}`,
            )
            .join(", "),
          300,
        )}).`
      : "No relevant match: the org has no Workspace to search."
  // At most 400 characters of what was searched, also with 50 kinds and
  // 50 sources: the line must fit the page budget.
  const where = truncateText(
    `Workspaces ${input.searched.join(", ")}${
      input.filters.length ? ` with ${input.filters.join(", ")}` : ""
    }`,
    400,
  )
  const incompleteAdvice = input.incomplete
    ? "The skipped Workspaces and the notices name what the search did not read."
    : undefined
  const top = input.hits[0]?.score
  if (top === undefined)
    return `No relevant match: no unit in ${where} matches the query. Try other words or fewer filters. ${incompleteAdvice ?? "If none matches, the knowledge has no answer."}`
  if (!input.scoresAreAnswerProbabilities || top >= cutoff) return undefined
  // Rounded down, so that the score in the text is under the cutoff too.
  return `No relevant match: the best hit in ${where} has p(answers) ${Math.floor(top * 100 + 1e-9) / 100}, under ${cutoff}, so no hit is likely to answer. The hits below are the closest units. Read one before you rely on it${incompleteAdvice ? `. ${incompleteAdvice}` : ", or say that the knowledge has no answer."}`
}

/** Register this tool at the seven-tool cutover (ADR-051). */
export const searchKnowledgeTool = defineMcpReadTool({
  name: "search_knowledge",
  title: "Search knowledge",
  description:
    "Use when the question is about more than literal code text: why, who decided, conventions, standards, ADRs, issues, PRs, chat discussions, docs, owners, or how a feature works. Search it first, and before a design choice. It searches the organization knowledge: issues, PRs, chat, docs, ADRs, and the knowledge about the code that ctxpipe writes. Returns the best chunk of each matching unit with a file ref and its lines, and the served branch@sha of each Workspace once. On the knowledge plane, the first hits also give their linked documents: the issues, pull requests, chat topics, tests and callers that one relation links to the hit and that are relevant to the query, with the get_related call that walks on. Read them before you decide that a hit is the full answer. A noRelevantMatch line says when no hit is likely to answer; the hits stay. Send independent calls in parallel.",
  org: "required",
  inputShape: {
    query: z.string().trim().min(1).max(4_000),
    workspaces: z
      .array(z.string().min(1).max(64))
      .min(1)
      .max(MAX_DEFAULT_WORKSPACES)
      .optional()
      .describe(
        "Workspace slugs from list_workspaces. Omit it to search all Workspaces of the org (at most 8; Workspaces that are not ready are skipped).",
      ),
    branch: branchArgument,
    kinds: z
      .array(z.string().min(1))
      .max(50)
      .optional()
      .describe("Only units of these kinds."),
    pathPrefix: z
      .string()
      .max(1_024)
      .optional()
      .describe("Only units whose path starts with this prefix."),
    sources: z
      .array(z.string().min(1))
      .max(50)
      .optional()
      .describe("Only units from these sources."),
    updatedAfter: z.iso
      .datetime({ offset: true })
      .optional()
      .describe(
        "Only units whose updatedAt is after this time (ISO 8601): the units that changed in their source since then.",
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(20)
      .default(SEARCH_PAGE_LIMIT)
      .describe("Hits in one page. Default 5, at most 20."),
    cursor: z
      .string()
      .max(2_048)
      .optional()
      .describe("The cursor of the last result, for the next page."),
  },
  outputSchema: z.object({
    noRelevantMatch: z
      .string()
      .optional()
      .describe(
        "Set on the first page when the search found no unit, or when no hit is likely to answer (a low p(answers)). The hits stay.",
      ),
    served: z
      .array(z.object({ workspace: z.string(), ...servedSchema.shape }))
      .describe("The revision of each Workspace that the hits come from."),
    hits: z.array(hitSchema),
    skipped: z.array(skippedSchema),
    cursor: z.string().optional(),
    truncated: z.boolean().optional(),
    partial: z
      .boolean()
      .optional()
      .describe("True when the hits are in the search order only."),
    partialReason: z.string().optional(),
    notices: knowledgeNoticesSchema,
  }),
  describeResult: ({ hits }) => scoredResult(hits),
  async run(input, { org }) {
    const named = input.workspaces !== undefined
    const slugs = [
      ...new Set(input.workspaces ?? (await listOrgWorkspaceSlugs(org))),
    ].sort()
    if (!named && slugs.length > MAX_DEFAULT_WORKSPACES) {
      throw new McpToolError(
        "invalid_argument",
        `The org has ${slugs.length} Workspaces; a call searches at most ${MAX_DEFAULT_WORKSPACES}. Name them in workspaces.`,
        { arguments: ["workspaces"] },
      )
    }
    const resolved = await Promise.all(
      slugs.map((slug) => resolveCallWorkspace(org, slug)),
    )
    const skipped: Skipped[] = []
    const servedWorkspaces = resolved.flatMap((workspace) => {
      if (workspace.served) return [{ ...workspace, served: workspace.served }]
      if (named) requireServed(workspace)
      skipped.push({ workspace: workspace.slug, reason: "not_ready" })
      return []
    })
    const { reader, planeHeads } = await selectKnowledgeReader(
      org.id,
      servedWorkspaces.map((workspace) => workspace.id),
      input.branch,
    )
    // The plane serves the SHA of its last full run of the branch.
    const workspaces = servedWorkspaces.map((workspace) => {
      const head = planeHeads.get(workspace.id)
      return head
        ? {
            ...workspace,
            served: {
              branch: input.branch ?? workspace.served.branch,
              sha: head.sha,
            },
          }
        : workspace
    })
    const { hits, partialReason } =
      workspaces.length === 0
        ? { hits: [], partialReason: undefined }
        : await reader.search({
            orgId: org.id,
            workspaceIds: workspaces.map((w) => w.id),
            query: input.query,
            kinds: input.kinds,
            pathPrefix: input.pathPrefix,
            sources: input.sources,
            updatedAfter: input.updatedAfter
              ? new Date(input.updatedAfter)
              : undefined,
            limit: 50,
            // Only the first page shows the first hits.
            linked: input.cursor === undefined,
          })
    const { cursor, ...parameters } = input
    const binding = {
      orgId: org.id,
      workspaceId: null,
      stack: reader.stack,
      scope: JSON.stringify(["search_knowledge", parameters]),
      sha: JSON.stringify([
        workspaces.map((workspace) => {
          const head = planeHeads.get(workspace.id)
          return [
            workspace.id,
            head ? knowledgeViewKey(head) : workspace.served.sha,
          ]
        }),
        [
          ...new Set(
            hits.map((hit) => `${hit.workspaceId}:${hit.projectionSha}`),
          ),
        ].sort(),
      ]),
    }
    const offset = cursor ? decodeCursor(cursor, binding) : 0
    const notices = legacyKnowledgeNotices(workspaces, planeHeads)
    const { page, nextOffset } = searchKnowledgePage({
      query: input.query,
      hits,
      workspaces,
      skipped,
      partialReason,
      notices,
      noRelevantMatch:
        offset === 0
          ? noRelevantMatch({
              hits,
              scoresAreAnswerProbabilities: reader.stack === "plane",
              partial: partialReason !== undefined,
              searched: workspaces.map((workspace) => workspace.slug),
              filters: (
                [
                  "branch",
                  "kinds",
                  "pathPrefix",
                  "sources",
                  "updatedAfter",
                ] as const
              ).flatMap((name) =>
                input[name] === undefined
                  ? []
                  : [
                      `${name} ${truncateText(JSON.stringify(input[name]), 120)}`,
                    ],
              ),
              incomplete: skipped.length > 0 || notices.length > 0,
              skipped,
            })
          : undefined,
      org: org.slug,
      branch: input.branch,
      offset,
      limit: input.limit,
    })
    // The cursor comes before `truncated`, as in each page of the tool.
    const { truncated, ...fields } = page
    return {
      ...fields,
      ...(nextOffset === null
        ? {}
        : { cursor: encodeCursor({ ...binding, offset: nextOffset }) }),
      ...(truncated ? { truncated } : {}),
    }
  },
})
