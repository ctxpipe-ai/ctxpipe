import { z } from "zod"

import {
  CHUNK_CHARACTER_CAP,
  chunkSection,
} from "../../domain/workspaces/knowledge-chunks.js"
import {
  type KnowledgeHit,
  needsOpening,
  servedKnowledgeHead,
} from "../../knowledge-reader/knowledge-reader.js"
import { withReasons } from "../../knowledge-reader/link-reasons.js"
import {
  orderLinkedItems,
  pathKey,
} from "../../knowledge-reader/linked-items.js"
import {
  planeKnowledgeReader,
  queryWords,
  wordStart,
} from "../../knowledge-reader/plane-reader.js"
import type {
  ChunkLines,
  KnowledgeReadScope,
} from "../../knowledge-store/knowledge-store.js"
import { knowledgeViewKey } from "../../models/knowledge-state.js"
import {
  fitPage,
  fitsBudget,
  HARD_CAP_CHARS,
  truncateText,
} from "../framework/budget.js"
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
  addReasons,
  branchArgument,
  documentTimesOutput,
  documentTimesShape,
  linkedOutput,
  linkedSchema,
  servedSchema,
  withoutReasons,
  workspaceArgument,
} from "../framework/schemas.js"
import {
  defineMcpReadTool,
  NAMES_RULE,
  SCOPE_RULE,
  scoredResult,
  START_RULE,
} from "../framework/tool-registry.js"

const hitSchema = z.object({
  ref: z.string(),
  title: z.string().nullable(),
  kind: z.string().nullable(),
  // The day of each time is enough to compare sources, and it is short.
  ...documentTimesShape,
  lines: z.string().describe("The file lines of the passages, before a cut."),
  text: z
    .string()
    .describe(
      "The passages of the source that match. […] marks text that is left out.",
    ),
  score: z.number(),
  linked: linkedSchema.optional().describe("At most 3 for each hit."),
})

/** The hits of a page when the call gives no `limit`. */
export const SEARCH_PAGE_LIMIT = 6

/** The mark of text that a hit leaves out. */
const CUT = "[…]"

/**
 * At most `room` characters of `text`, cut between words: from its start, or
 * from before the first query word when that word comes late. The kept text
 * fills the room, also when the match is at the end.
 */
function cutText(text: string, room: number, words: readonly string[]) {
  if (text.length <= room) return { text, cutBefore: false, cutAfter: false }
  const lower = text.toLowerCase()
  const matches = words
    .map((word) => wordStart(lower, word))
    .filter((at) => at >= 0)
  const match = matches.length ? Math.min(...matches) : 0
  const from = Math.min(match - Math.floor(room / 2), text.length - room)
  const start =
    from <= 0
      ? 0
      : Math.min(match, from + Math.max(0, text.slice(from).search(/\s/)) + 1)
  const rest = text.slice(start)
  if (rest.length <= room)
    return { text: rest, cutBefore: true, cutAfter: false }
  const kept = truncateText(rest, room).slice(0, -1)
  // A long run with no space (a URL, Chinese text) is cut in the run.
  const end = kept.search(/\s\S*$/)
  return {
    text: (end > room / 2 ? kept.slice(0, end) : kept).trimEnd(),
    cutBefore: start > 0,
    cutAfter: true,
  }
}

/**
 * The text of a hit in about `room` characters, in file order, and the file
 * lines of its passages. The best passage comes first in the budget. `[…]`
 * is at each place where the text leaves out a part of the unit, also
 * before its first passage and after its last one.
 */
function textOf(hit: KnowledgeHit, room: number, words: readonly string[]) {
  const [best] = hit.passages
  const parts: (ReturnType<typeof cutText> & { passage: ChunkLines })[] = []
  let left = room
  for (const passage of hit.passages) {
    const section = chunkSection(passage.text, hit.title)
    // The start of the unit says what a short best passage is about, so it
    // has some room also in a low hit. Another passage in so little room
    // says nothing.
    const opening =
      passage !== best && passage.ordinal === 0 && needsOpening(best, hit.title)
    if (parts.length > 0 && left < 200 && !opening) break
    const part = opening
      ? cutText(section, Math.max(200, left), [])
      : cutText(section, left, words)
    parts.push({ ...part, passage })
    left -= part.text.length
  }
  parts.sort((a, b) => a.passage.ordinal - b.passage.ordinal)
  let text = ""
  for (const [index, part] of parts.entries()) {
    const before = parts[index - 1]
    const next = before ? before.passage.ordinal + 1 : 0
    if (part.cutBefore || before?.cutAfter || part.passage.ordinal > next)
      text += `${before ? "\n\n" : ""}${CUT}\n\n`
    // Two parts of one split paragraph have a line in common.
    else if (before && before.passage.endLine < part.passage.startLine)
      text += "\n\n"
    text += part.text
  }
  const last = parts.at(-1)
  if (
    last?.cutAfter ||
    (last && hit.chunkCount && last.passage.ordinal + 1 < hit.chunkCount)
  )
    text += `\n\n${CUT}`
  return {
    text,
    lines: parts
      .map(({ passage }) => `${passage.startLine}-${passage.endLine}`)
      .join(", "),
  }
}

/**
 * The texts of the hits of one page. They share 4,500 characters (ADR-051
 * section 12): the hit at place n has the weight 1/n, and what a hit does
 * not use goes to the hits after it. The first hit has room for a full
 * chunk, and each other hit for a few lines, so a page of many hits has
 * more text: `fitPage` keeps the page in its budget.
 */
function pageTexts(hits: readonly KnowledgeHit[], words: readonly string[]) {
  let left = 4_500
  return hits.map((hit, index) => {
    const weights = hits.slice(index).map((_, after) => 1 / (index + after + 1))
    const share = 1 / (index + 1) / weights.reduce((sum, one) => sum + one, 0)
    const least = index === 0 ? CHUNK_CHARACTER_CAP : 300
    const result = textOf(hit, Math.max(least, left * share), words)
    left = Math.max(0, left - result.text.length)
    return { hit, ...result }
  })
}

/** A score with 2 decimals, rounded down: never at a cutoff that it is under. */
const shownScore = (score: number) => Math.floor(score * 100 + 1e-9) / 100

/** The last line of a page: when read_file still helps, and its arguments. */
function nextLine(workspace: string, branch: string | undefined): string {
  // A search of a branch reads that branch; read_file needs it too.
  const where = `workspace ${workspace}${branch === undefined ? "" : `, branch ${branch}`}`
  return `Cite the refs. Use read_file (${where}) for the rest of a long unit or for a linked item.`
}

/**
 * `hits` with the linked items that the page from `offset` shows: at most 3
 * for each of its hits (ADR-051 section 12), each with its reason.
 */
export async function withPageLinks(
  scope: KnowledgeReadScope,
  hits: readonly KnowledgeHit[],
  { offset, limit }: { offset: number; limit: number },
): Promise<KnowledgeHit[]> {
  const page = hits.slice(offset, offset + limit)
  // A linked item that is a hit of the page goes last in its group: the
  // agent sees that hit already. The page is the hits before the budget
  // cut, so a hit that the cut leaves out counts as shown too.
  const shown = new Set(page.map((hit) => pathKey(hit.workspaceId, hit.path)))
  const linked = await withReasons(
    scope,
    page.map((hit) => ({
      ...hit,
      docKey: hit.unitId,
      linked: orderLinkedItems(hit.linked, (item) =>
        shown.has(pathKey(hit.workspaceId, item.path)),
      ).slice(0, 3),
    })),
  )
  return hits.map((hit, index) => ({
    ...hit,
    linked: linked[index - offset] ?? hit.linked,
  }))
}

/**
 * One page of the search hits from `offset`, as the tool gives it: at most
 * `limit` hits that fit the token budget, with the cursor of `cursorOf` when
 * hits are left. The knowledge eval measures the first page with this
 * function too.
 */
export function searchKnowledgePage(input: {
  /** The hits of the search, from `withPageLinks`. */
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
  const pageHits = input.hits.slice(input.offset, input.offset + input.limit)
  const texts = pageTexts(pageHits, queryWords(input.query))
  const items = texts.map(({ hit, text, lines }) => {
    const linked = linkedOutput(hit.linked, 3)
    const times = documentTimesOutput(hit)
    return {
      ref: hit.path,
      title: hit.title,
      kind: hit.kind,
      createdAt: times.createdAt?.slice(0, 10) ?? null,
      updatedAt: times.updatedAt?.slice(0, 10) ?? null,
      ...(times.expiresAt ? { expiresAt: times.expiresAt.slice(0, 10) } : {}),
      lines,
      text,
      score: shownScore(hit.score),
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
    return {
      ...lead,
      served,
      hits: page,
      ...annotations,
      ...(page.length
        ? { next: nextLine(input.workspace.slug, input.branch) }
        : {}),
    }
  }
  const { page, nextOffset, truncated } = fitPage(items.map(withoutReasons), {
    limit: input.limit,
    maxTokens: 4_000,
    result: build,
  })
  const { next, ...fields } = build(
    addReasons(page, items, (filled) =>
      fitsBudget(build(filled), { maxTokens: 4_000, maxChars: HARD_CAP_CHARS }),
    ),
  )
  const end = input.offset + (nextOffset ?? items.length)
  // The cursor and `truncated` come before the last line of the text that
  // the agent reads.
  return {
    ...fields,
    ...(end < input.hits.length && input.cursorOf
      ? { cursor: input.cursorOf(end) }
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
  return `No relevant match: the best hit in ${where} has p(answers) ${shownScore(top)}, under ${cutoff}, so no hit is likely to answer. The hits below are the closest units. Read one before you rely on it${incompleteAdvice ? `. ${incompleteAdvice}` : ", or say that the knowledge has no answer."}`
}

/** Register this tool at the seven-tool cutover (ADR-051). */
export const searchKnowledgeTool = defineMcpReadTool({
  name: "search_knowledge",
  title: "Search knowledge",
  description: (searchable) =>
    `${searchable} ${START_RULE} ${SCOPE_RULE} It returns ranked hits, each with a ref, the full passages that match, and its linked items. Use read_file for the rest of a long unit. The linked items join an issue, its pull request and its discussion, which local files do not do. Write a short question or the key terms in query, under 25 words, with exact identifiers (an error text, a function name, an issue number) as they are, not the full task. One search reads one Workspace. When the hits do not answer, search again with other words, or open the linked items. A noRelevantMatch line says when no hit is likely to answer. ${NAMES_RULE}`,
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
    next: z
      .string()
      .optional()
      .describe("When read_file still helps, as one line."),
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
      openings: true,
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
      hits: await withPageLinks(
        { orgId: org.id, heads: [{ workspaceId: workspace.id, ...head }] },
        hits,
        { offset, limit: input.limit },
      ),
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
