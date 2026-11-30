import { z } from "zod"

import type { KnowledgeHit } from "../../domain/workspaces/knowledge-search.js"
import { selectKnowledgeReader } from "../../knowledge-reader/knowledge-reader.js"
import { knowledgeViewKey } from "../../models/knowledge-state.js"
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
  type Skipped,
  servedSchema,
  skippedSchema,
} from "../framework/schemas.js"
import { McpToolError } from "../framework/tool-errors.js"
import { defineMcpReadTool, scoredResult } from "../framework/tool-registry.js"
import { readFileByRef } from "./read-file.js"

/** Workspaces one call searches when it names none (ADR-051 §4). */
const MAX_DEFAULT_WORKSPACES = 8

const hitSchema = z.object({
  workspace: z.string(),
  ref: z.string(),
  title: z.string().nullable(),
  kind: z.string().nullable(),
  source: z.string(),
  ...documentTimesShape,
  snippet: z.string(),
  startLine: z.number().int(),
  endLine: z.number().int(),
  score: z.number(),
  claims: z
    .string()
    .optional()
    .describe("The claims of the unit: predicate and target, at most five."),
  served: servedSchema,
})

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

/** The hits of a page when the call gives no `limit`. */
export const SEARCH_PAGE_LIMIT = 8

/**
 * One page of the search hits from `offset`, as the tool gives it without
 * the cursor, and the offset of the next page: at most `limit` hits that fit
 * the token budget. The knowledge eval measures the first page with this
 * function too.
 */
export function searchKnowledgePage(input: {
  hits: readonly KnowledgeHit[]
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
  const items = input.hits.map((hit) => {
    const workspace = input.workspaces.find((w) => w.id === hit.workspaceId)
    if (!workspace) throw new Error("Search returned an unknown Workspace")
    const claims = claimSummary(hit.claims)
    return {
      workspace: workspace.slug,
      ref: hit.path,
      title: hit.title,
      kind: hit.kind,
      source: hit.source,
      ...documentTimesOutput(hit),
      snippet: truncateText(hit.text, 600),
      startLine: hit.startLine,
      endLine: hit.endLine,
      score: hit.score,
      ...(claims ? { claims } : {}),
      served: { ...workspace.served, sha: hit.projectionSha },
    }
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
    result: (fitted) => ({ ...lead, hits: fitted, skipped, ...annotations }),
  })
  return {
    page: {
      ...lead,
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
  /** True when the call sends pathPrefix. */
  pathPrefix: boolean
  /**
   * The kinds and sources of the units that the query matches without the
   * kinds and sources filters. Set only when those filters removed each hit.
   */
  unfiltered?: { kinds: readonly string[]; sources: readonly string[] }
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
  // An agent often sends a folder of a linked repository as pathPrefix.
  const pathAdvice = input.pathPrefix
    ? " pathPrefix filters the paths of knowledge units, not the files of a linked repository: for those, use search_code with pathGlob, or list_files with repository."
    : ""
  // An agent often guesses a kind or a source that no unit has.
  const filterAdvice = input.unfiltered
    ? truncateText(
        ` Without the kinds and sources filters, the query matches units of kinds ${JSON.stringify(input.unfiltered.kinds)} and sources ${JSON.stringify(input.unfiltered.sources)}: use these values, or send no kinds and no sources.`,
        300,
      )
    : ""
  if (top === undefined)
    return `No relevant match: no unit in ${where} matches the query.${pathAdvice}${filterAdvice} Try other words or fewer filters. ${incompleteAdvice ?? (input.unfiltered ? "" : "If none matches, the knowledge has no answer.")}`.trimEnd()
  if (!input.scoresAreAnswerProbabilities || top >= cutoff) return undefined
  // Rounded down, so that the score in the text is under the cutoff too.
  return `No relevant match: the best hit in ${where} has p(answers) ${Math.floor(top * 100 + 1e-9) / 100}, under ${cutoff}, so no hit is likely to answer. The hits below are the closest units. Read one before you rely on it${incompleteAdvice ? `. ${incompleteAdvice}` : ", or say that the knowledge has no answer."}`
}

/**
 * The text of a chunk without its heading path, its heading lines and its
 * images: the words that a reader of the snippet gets.
 */
function chunkWords(text: string): string {
  return text
    .replace(/^[^\n]*\n\n/, "")
    .replace(/^#+ .*$/gm, "")
    .replace(/<img[^>]*>|!\[[^\]]*\]\([^)]*\)|<!--[\s\S]*?-->/g, "")
    .trim()
}

/**
 * The start of a unit body up to its first section: the title and the
 * description of an issue, a pull request or a thread.
 */
function unitLead(content: string): string {
  const lead: string[] = []
  for (const line of content.replace(/<!--[\s\S]*?-->/g, "").split("\n")) {
    if (/^## /.test(line) && lead.length > 0) break
    if (line.trim()) lead.push(line.trim())
  }
  return lead.join("\n")
}

/**
 * A snippet whose chunk has almost no words (a short comment such as a
 * claim, a "Done", or a bare screenshot) does not tell the agent what the
 * unit is about. Such a snippet gets the start of the unit after it, in the
 * same 600 characters. A failed read keeps the snippet as it is.
 */
async function withUnitLeads<
  T extends { workspace: string; ref: string; snippet: string },
>(org: Parameters<typeof readFileByRef>[0], hits: T[]): Promise<T[]> {
  return Promise.all(
    hits.map(async (hit) => {
      if (chunkWords(hit.snippet).length >= 80) return hit
      try {
        const read = await readFileByRef(org, {
          workspace: hit.workspace,
          ref: hit.ref,
        })
        const lead = unitLead(read.content)
        // A chunk at the start of the unit holds the lead already.
        const flat = (text: string) => text.replace(/\s+/g, " ")
        if (!lead || flat(hit.snippet).includes(flat(lead).slice(0, 200)))
          return hit
        return {
          ...hit,
          snippet: truncateText(
            `${hit.snippet.trimEnd()}\n\nStart of the unit:\n${lead}`,
            600,
          ),
        }
      } catch {
        return hit
      }
    }),
  )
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
      .describe("Hits in one page. Default 8, at most 20."),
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
          })
    // The query matches units, but the kinds or sources filter removed each
    // of them: say which values the units have.
    const unfiltered =
      hits.length === 0 &&
      workspaces.length > 0 &&
      partialReason === undefined &&
      !input.cursor &&
      (input.kinds !== undefined || input.sources !== undefined)
        ? await reader
            .search({
              orgId: org.id,
              workspaceIds: workspaces.map((w) => w.id),
              query: input.query,
              pathPrefix: input.pathPrefix,
              updatedAfter: input.updatedAfter
                ? new Date(input.updatedAfter)
                : undefined,
              limit: 50,
            })
            .then(({ hits: found }) =>
              found.length === 0
                ? undefined
                : {
                    kinds: [
                      ...new Set(found.flatMap((hit) => hit.kind ?? [])),
                    ].sort(),
                    sources: [
                      ...new Set(found.map((hit) => hit.source)),
                    ].sort(),
                  },
            )
        : undefined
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
              pathPrefix: input.pathPrefix !== undefined,
              unfiltered,
            })
          : undefined,
      offset,
      limit: input.limit,
    })
    // The cursor comes before `truncated`, as in each page of the tool.
    const { truncated, ...fields } = page
    return {
      ...fields,
      hits: await withUnitLeads(org, fields.hits),
      ...(nextOffset === null
        ? {}
        : { cursor: encodeCursor({ ...binding, offset: nextOffset }) }),
      ...(truncated ? { truncated } : {}),
    }
  },
})
