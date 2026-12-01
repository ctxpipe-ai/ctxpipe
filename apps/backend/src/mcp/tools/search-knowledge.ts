import { z } from "zod"

import type { KnowledgeHit } from "../../knowledge-reader/knowledge-reader.js"
import { servedKnowledgeHeads } from "../../knowledge-reader/knowledge-reader.js"
import {
  orderLinkedItems,
  pathKey,
} from "../../knowledge-reader/linked-items.js"
import {
  planeKnowledgeReader,
  queryWords,
  wordStart,
} from "../../knowledge-reader/plane-reader.js"
import {
  knowledgeViewKey,
  readyKnowledgeHeads,
} from "../../models/knowledge-state.js"
import { fitPage, truncateText } from "../framework/budget.js"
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
  linkedOutput,
  linkedSchema,
  type Skipped,
  servedSchema,
  skippedSchema,
} from "../framework/schemas.js"
import { McpToolError } from "../framework/tool-errors.js"
import { defineMcpReadTool, scoredResult } from "../framework/tool-registry.js"
import { MAX_READ_REFS } from "./read-file.js"

/** Workspaces one call searches when it names none (ADR-051 §4). */
const MAX_DEFAULT_WORKSPACES = 8

const hitSchema = z.object({
  workspace: z
    .string()
    .optional()
    .describe("Set only when the search covers more than one Workspace."),
  ref: z.string(),
  title: z.string().nullable(),
  kind: z.string().nullable(),
  source: z.string(),
  ...documentTimesShape,
  snippet: z
    .string()
    .describe("A preview of the best chunk, not the source: open the ref."),
  startLine: z.number().int(),
  endLine: z.number().int(),
  score: z.number(),
  linked: linkedSchema.optional().describe("At most 3 for each hit."),
})

/** The hits of a page when the call gives no `limit`. */
export const SEARCH_PAGE_LIMIT = 6

/** Characters of a snippet (ADR-051 section 12). */
const SNIPPET_CHARS = 300

/**
 * At most 300 characters of `text` around the first query word in it, else
 * from its start. A cut at either end is marked with `…`.
 */
function snippetOf(text: string, words: readonly string[]): string {
  if (text.length <= SNIPPET_CHARS) return text
  const lower = text.toLowerCase()
  // The first query word at the start of a word of the text.
  const first = Math.min(
    ...words.map((word) => {
      const at = wordStart(lower, word)
      return at >= 0 ? at : Number.POSITIVE_INFINITY
    }),
  )
  // Some text before the match, from the start of a word, and never past
  // the match.
  let start = Number.isFinite(first) ? Math.max(0, first - 80) : 0
  if (start > 0) start += text.slice(start).search(/\s/) + 1
  if (Number.isFinite(first)) start = Math.min(start, first)
  start = Math.min(start, text.length - (SNIPPET_CHARS - 1))
  const lead = start > 0 ? "…" : ""
  return lead + truncateText(text.slice(start), SNIPPET_CHARS - lead.length)
}

/**
 * The last line of a page: the refs to open, for each Workspace when the
 * hits name their Workspace. Undefined for a page with no hit.
 */
function nextLine(
  hits: readonly { workspace?: string; ref: string }[],
  branch: string | undefined,
): string | undefined {
  if (hits.length === 0) return undefined
  const byWorkspace = new Map<string | undefined, string[]>()
  for (const hit of hits)
    byWorkspace.set(hit.workspace, [
      ...(byWorkspace.get(hit.workspace) ?? []),
      hit.ref,
    ])
  // One read_file call takes at most MAX_READ_REFS refs.
  const calls = [...byWorkspace].flatMap(([workspace, refs]) =>
    Array.from(
      { length: Math.ceil(refs.length / MAX_READ_REFS) },
      (_, index) => {
        const group = JSON.stringify(
          refs.slice(index * MAX_READ_REFS, (index + 1) * MAX_READ_REFS),
        )
        // A search of a branch reads that branch; read_file needs it too.
        return `${workspace === undefined ? "" : `workspace ${workspace} `}${branch === undefined ? "" : `branch ${branch} `}refs ${group}`
      },
    ),
  )
  // No cut: a cut could break a ref, and `fitPage` measures the line.
  return `The snippets are previews. Open the hits that you rely on with read_file (${calls.join("; ")}), and their linked items the same way.`
}

/**
 * One page of the search hits from `offset`, as the tool gives it: at most
 * `limit` hits that fit the token budget, with the cursor of `cursorOf` when
 * hits are left. The knowledge eval measures the first page with this
 * function too.
 */
export function searchKnowledgePage(input: {
  hits: readonly KnowledgeHit[]
  query: string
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
  /** The cursor of the next page, from its offset. */
  cursorOf?: (offset: number) => string
  /** The branch that the call names, if any. */
  branch?: string
}) {
  const words = queryWords(input.query)
  const several = input.workspaces.length > 1
  const slugOf = (id: string) => {
    const workspace = input.workspaces.find((w) => w.id === id)
    if (!workspace) throw new Error("Search returned an unknown Workspace")
    return workspace.slug
  }
  // A linked item that is a hit of the page goes last in its group: the
  // agent sees that hit already. The page is the hits before the budget
  // cut, so a hit that the cut leaves out counts as shown too.
  const shown = new Set(
    input.hits
      .slice(input.offset, input.offset + input.limit)
      .map((hit) => pathKey(hit.workspaceId, hit.path)),
  )
  const items = input.hits.map((hit) => {
    // At most 3 linked items for each hit (ADR-051 section 12).
    const linked = linkedOutput(
      orderLinkedItems(hit.linked, (item) =>
        shown.has(pathKey(hit.workspaceId, item.path)),
      ),
      3,
    )
    return {
      ...(several ? { workspace: slugOf(hit.workspaceId) } : {}),
      ref: hit.path,
      title: hit.title,
      kind: hit.kind,
      source: hit.source,
      ...documentTimesOutput(hit),
      snippet: snippetOf(hit.text, words),
      startLine: hit.startLine,
      endLine: hit.endLine,
      score: hit.score,
      ...(linked.length ? { linked } : {}),
    }
  })
  const { skipped } = input
  // The line comes first in the text that the agent reads.
  const lead = input.noRelevantMatch
    ? { noRelevantMatch: input.noRelevantMatch }
    : {}
  const served = input.workspaces.map((workspace) => ({
    workspace: workspace.slug,
    ...workspace.served,
  }))
  const annotations = {
    ...(input.partialReason
      ? { partial: true, partialReason: input.partialReason }
      : {}),
    ...(input.notices?.length ? { notices: input.notices } : {}),
  }
  const build = (page: typeof items) => {
    // The line always names the Workspace: read_file needs it when the org
    // has more than one, also when the search read only one of them.
    const next = nextLine(
      page.map((hit) => ({
        ref: hit.ref,
        workspace: hit.workspace ?? input.workspaces[0]?.slug,
      })),
      input.branch,
    )
    return {
      ...lead,
      served,
      hits: page,
      skipped,
      ...annotations,
      ...(next ? { next } : {}),
    }
  }
  const { page, nextOffset, truncated } = fitPage(items, {
    offset: input.offset,
    limit: input.limit,
    maxTokens: 4_000,
    result: build,
  })
  const { next, ...fields } = build(page)
  // The cursor and `truncated` come before the last line of the text that
  // the agent reads.
  return {
    ...fields,
    ...(nextOffset !== null && input.cursorOf
      ? { cursor: input.cursorOf(nextOffset) }
      : {}),
    ...(truncated ? { truncated } : {}),
    ...(next ? { next } : {}),
  }
}

/**
 * The line that says the search found nothing relevant, or undefined
 * (CTX-1665). It never removes a hit, so recall does not change. It comes
 * when an ended search has no hit, or when the top hit has a p(answers)
 * under the cutoff. The plane gives the p(answers) of Jev in score order. A
 * partial result has the search order, so it gets no line. ADR-051 section 11 gives the reason for
 * the cutoff.
 */
function noRelevantMatch(input: {
  hits: readonly { score: number }[]
  partial: boolean
  searched: readonly string[]
  filters: readonly string[]
  /** Workspaces or knowledge that the search did not read. */
  incomplete: boolean
  skipped: readonly Skipped[]
  /** True when the call sends pathPrefix. */
  hasPathPrefix: boolean
  /**
   * The kinds and sources of the units that the query matches without the
   * kinds and sources filters. Set only when those filters removed each hit.
   */
  unfiltered?: { kinds: readonly string[]; sources: readonly string[] }
}): string | undefined {
  const cutoff = 0.35
  if (input.partial) return undefined
  // An agent often sends a folder of a linked repository as pathPrefix.
  const pathAdvice = input.hasPathPrefix
    ? " pathPrefix filters the paths of knowledge units, not the files of a linked repository: for those, use search_code with pathGlob, or list_files with repository."
    : ""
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
        )}).${pathAdvice}`
      : `No relevant match: the org has no Workspace to search.${pathAdvice}`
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
  // An agent often guesses a kind or a source that no unit has.
  const filterAdvice = input.unfiltered
    ? truncateText(
        ` Without the kinds and sources filters, the query matches units of kinds ${JSON.stringify(input.unfiltered.kinds)} and sources ${JSON.stringify(input.unfiltered.sources)}: use these values, or send no kinds and no sources.`,
        300,
      )
    : ""
  if (top === undefined)
    return `No relevant match: no unit in ${where} matches the query.${pathAdvice}${filterAdvice} Try other words or fewer filters. ${incompleteAdvice ?? (input.unfiltered ? "" : "If none matches, the knowledge has no answer.")}`.trimEnd()
  if (top >= cutoff) return undefined
  // Rounded down, so that the score in the text is under the cutoff too.
  return `No relevant match: the best hit in ${where} has p(answers) ${Math.floor(top * 100 + 1e-9) / 100}, under ${cutoff}, so no hit is likely to answer. The hits below are the closest units. Read one before you rely on it${incompleteAdvice ? `. ${incompleteAdvice}` : ", or say that the knowledge has no answer."}`
}

/** Register this tool at the seven-tool cutover (ADR-051). */
export const searchKnowledgeTool = defineMcpReadTool({
  name: "search_knowledge",
  title: "Search knowledge",
  description:
    "Search knowledge before a design choice. Returns the best chunk of each matching unit with a file ref. A noRelevantMatch line says when no hit is likely to answer; the hits stay. Send independent calls in parallel.",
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
      .describe("Hits in one page. Default 6, at most 20."),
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
      .array(servedSchema.extend({ workspace: z.string() }))
      .describe("The branch and SHA of each Workspace that the search read."),
    hits: z.array(hitSchema),
    skipped: z.array(skippedSchema),
    partial: z
      .boolean()
      .optional()
      .describe("True when the hits are in the search order only."),
    partialReason: z.string().optional(),
    notices: knowledgeNoticesSchema,
    cursor: z.string().optional(),
    truncated: z.boolean().optional(),
    next: z.string().optional().describe("The refs to open next, as one line."),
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
    // A call over the default Workspaces of the org skips each one that the
    // plane does not serve yet. A named Workspace gives `workspace_not_ready`.
    const ids = servedWorkspaces.map((workspace) => workspace.id)
    const heads =
      named || input.branch !== undefined
        ? await servedKnowledgeHeads(org.id, ids, input.branch)
        : await readyKnowledgeHeads(org.id, ids)
    // The plane serves the SHA of its last full run of the branch.
    const workspaces = servedWorkspaces.flatMap((workspace) => {
      const head = heads.get(workspace.id)
      if (head)
        return [
          {
            ...workspace,
            served: {
              branch: input.branch ?? workspace.served.branch,
              sha: head.sha,
            },
            head,
          },
        ]
      skipped.push({ workspace: workspace.slug, reason: "not_ready" })
      return []
    })
    const reader = planeKnowledgeReader({ heads })
    const request = {
      orgId: org.id,
      workspaceIds: workspaces.map((w) => w.id),
      query: input.query,
      pathPrefix: input.pathPrefix,
      updatedAfter: input.updatedAfter
        ? new Date(input.updatedAfter)
        : undefined,
      limit: 50,
    }
    const { hits, partialReason } =
      workspaces.length === 0
        ? { hits: [], partialReason: undefined }
        : await reader.search({
            ...request,
            kinds: input.kinds,
            sources: input.sources,
          })
    // The query matches units, but the kinds or sources filter removed each
    // of them: say which values the units have.
    const unfiltered =
      hits.length === 0 &&
      workspaces.length > 0 &&
      partialReason === undefined &&
      !input.cursor &&
      (input.kinds !== undefined || input.sources !== undefined)
        ? await reader.search(request).then(({ hits: found }) =>
            found.length === 0
              ? undefined
              : {
                  kinds: [
                    ...new Set(found.flatMap((hit) => hit.kind ?? [])),
                  ].sort(),
                  sources: [...new Set(found.map((hit) => hit.source))].sort(),
                },
          )
        : undefined
    const { cursor, ...parameters } = input
    const binding = {
      orgId: org.id,
      workspaceId: null,
      scope: JSON.stringify(["search_knowledge", parameters]),
      sha: JSON.stringify([
        workspaces.map((workspace) => [
          workspace.id,
          knowledgeViewKey(workspace.head),
        ]),
        [
          ...new Set(
            hits.map((hit) => `${hit.workspaceId}:${hit.projectionSha}`),
          ),
        ].sort(),
      ]),
    }
    const offset = cursor ? decodeCursor(cursor, binding) : 0
    const notices = legacyKnowledgeNotices(workspaces)
    return searchKnowledgePage({
      hits,
      query: input.query,
      branch: input.branch,
      workspaces,
      skipped,
      partialReason,
      notices,
      noRelevantMatch:
        offset === 0
          ? noRelevantMatch({
              hits,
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
              hasPathPrefix: input.pathPrefix !== undefined,
              unfiltered,
            })
          : undefined,
      offset,
      limit: input.limit,
      cursorOf: (next) => encodeCursor({ ...binding, offset: next }),
    })
  },
})
