import { z } from "zod"

import type { KnowledgeHit } from "../../knowledge-reader/knowledge-reader.js"
import { servedKnowledgeHead } from "../../knowledge-reader/knowledge-reader.js"
import {
  orderLinkedItems,
  pathKey,
} from "../../knowledge-reader/linked-items.js"
import {
  planeKnowledgeReader,
  queryWords,
  wordStart,
} from "../../knowledge-reader/plane-reader.js"
import { knowledgeViewKey } from "../../models/knowledge-state.js"
import { fitPage, truncateText } from "../framework/budget.js"
import {
  requireServed,
  resolveCallWorkspaceOrOnly,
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
  servedSchema,
  workspaceArgument,
} from "../framework/schemas.js"
import { defineMcpReadTool, scoredResult } from "../framework/tool-registry.js"
import { MAX_READ_REFS } from "./read-file.js"

const hitSchema = z.object({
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
 * The last line of a page: the refs to open, with the Workspace and the
 * branch of the search once, in groups of the refs that one read_file call
 * takes.
 */
function nextLine(
  refs: readonly string[],
  workspace: string,
  branch: string | undefined,
): string | undefined {
  if (refs.length === 0) return undefined
  const groups = Array.from(
    { length: Math.ceil(refs.length / MAX_READ_REFS) },
    (_, index) =>
      `refs ${JSON.stringify(refs.slice(index * MAX_READ_REFS, (index + 1) * MAX_READ_REFS))}`,
  )
  // A search of a branch reads that branch; read_file needs it too.
  const where = `workspace ${workspace}${branch === undefined ? "" : ` branch ${branch}`}`
  // No cut: a cut could break a ref, and `fitPage` measures the line.
  return `The snippets are previews. Open the hits that you rely on with read_file (${where}; ${groups.join("; ")}), and their linked items the same way.`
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
  /** The one Workspace that the search read (ADR-051 section 12). */
  workspace: {
    slug: string
    served: z.infer<typeof servedSchema>
  }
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
  // The line comes first in the text that the agent reads.
  const lead = input.noRelevantMatch
    ? { noRelevantMatch: input.noRelevantMatch }
    : {}
  const served = { workspace: input.workspace.slug, ...input.workspace.served }
  const annotations = {
    ...(input.partialReason
      ? { partial: true, partialReason: input.partialReason }
      : {}),
    ...(input.notices?.length ? { notices: input.notices } : {}),
  }
  const build = (page: typeof items) => {
    const next = nextLine(
      page.map((hit) => hit.ref),
      input.workspace.slug,
      input.branch,
    )
    return {
      ...lead,
      served,
      hits: page,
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
  /** The slug of the Workspace that the search read. */
  searched: string
  filters: readonly string[]
  /** Knowledge that the search did not read. */
  incomplete: boolean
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
  // At most 400 characters of what was searched, also with 50 kinds and
  // 50 sources: the line must fit the page budget.
  const where = truncateText(
    `Workspace ${input.searched}${
      input.filters.length ? ` with ${input.filters.join(", ")}` : ""
    }`,
    400,
  )
  const incompleteAdvice = input.incomplete
    ? "The notices name what the search did not read."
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
  description: (searchable) =>
    `${searchable} Start here for a question about this codebase or this organization: a change to make, a bug, a decision, an owner, an earlier attempt. Then check the code. One search gives ranked passages to answer from, each with a ref and its linked items: the links between an issue, its pull request and its discussion, which local files do not give. read_file opens the rest of a unit or a linked item. Write a short question or the key terms in query, under 25 words, with exact identifiers (an error text, a function name, an issue number) as they are, not the full task. One search reads one Workspace. When the passages do not answer, search again with other words, or open the linked items. A noRelevantMatch line says when no passage is likely to answer.`,
  alwaysLoad: true,
  workspaceContent: true,
  org: "one",
  inputShape: {
    query: z
      .string()
      .trim()
      .min(1)
      .max(4_000)
      .describe(
        "A short question or the key terms, under 25 words. Not the full task.",
      ),
    workspace: workspaceArgument
      .optional()
      .describe(
        "Workspace slug from list_workspaces. One search reads one Workspace. Omit it when the org has one Workspace.",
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
    served: servedSchema
      .extend({ workspace: z.string() })
      .describe("The Workspace that the search read, with its branch and SHA."),
    hits: z.array(hitSchema),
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
    // One search reads one Workspace (ADR-051 section 12): the named one,
    // else the only Workspace of the org.
    const resolved = await resolveCallWorkspaceOrOnly(org, input.workspace)
    const head = await servedKnowledgeHead(org.id, resolved.id, input.branch)
    // The plane serves the SHA of its last full run of the branch.
    const workspace = {
      ...resolved,
      served: {
        branch: input.branch ?? requireServed(resolved).branch,
        sha: head.sha,
      },
      head,
    }
    const heads = new Map([[workspace.id, head]])
    const reader = planeKnowledgeReader({ heads })
    const request = {
      orgId: org.id,
      workspaceIds: [workspace.id],
      query: input.query,
      pathPrefix: input.pathPrefix,
      updatedAfter: input.updatedAfter
        ? new Date(input.updatedAfter)
        : undefined,
      limit: 50,
    }
    const { hits, partialReason } = await reader.search({
      ...request,
      kinds: input.kinds,
      sources: input.sources,
    })
    // The query matches units, but the kinds or sources filter removed each
    // of them: say which values the units have.
    const unfiltered =
      hits.length === 0 &&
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
      workspaceId: workspace.id,
      scope: JSON.stringify(["search_knowledge", parameters]),
      // The view of the head: a new knowledge run gives another key.
      sha: knowledgeViewKey(workspace.head),
    }
    const offset = cursor ? decodeCursor(cursor, binding) : 0
    const notices = legacyKnowledgeNotices([workspace])
    return searchKnowledgePage({
      hits,
      query: input.query,
      branch: input.branch,
      workspace,
      partialReason,
      notices,
      noRelevantMatch:
        offset === 0
          ? noRelevantMatch({
              hits,
              partial: partialReason !== undefined,
              searched: workspace.slug,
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
              incomplete: notices.length > 0,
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
