import { z } from "zod"

import { fetchCheckoutFileBytes } from "../../domain/codeIngestion/codesearchClient.js"
import type { HydrateClaim } from "../../domain/workspaces/hydrate.js"
import { servedKnowledgeHead } from "../../knowledge-reader/knowledge-reader.js"
import { readPlaneUnit } from "../../knowledge-reader/plane-files.js"
import type { KnowledgeHead } from "../../models/knowledge-state.js"
import { log } from "../../observability/logger.js"
import {
  fitPage,
  HARD_CAP_CHARS,
  measureResult,
  RESERVED_CHARS,
  RESERVED_TOKENS,
  truncateText,
} from "../framework/budget.js"
import {
  type CallWorkspace,
  capList,
  loadWorkspaceHandles,
  requireServed,
  resolveCallWorkspaceOrOnly,
} from "../framework/call-workspace.js"
import {
  type KnowledgeNotice,
  legacyKnowledgeNotices,
  withNotices,
} from "../framework/legacy-knowledge.js"
import {
  type CodeRepository,
  requireLinkedRepository,
} from "../framework/org-code.js"
import { formatRef, parseRef } from "../framework/refs.js"
import {
  documentTimesOutput,
  documentTimesShape,
  excludeRepositoriesSchema,
  servedSchema,
  branchArgument,
  workspaceArgument,
} from "../framework/schemas.js"
import { McpToolError } from "../framework/tool-errors.js"
import type { CallOrg } from "../framework/tool-org.js"
import { defineMcpReadTool } from "../framework/tool-registry.js"

/** Claims that the front matter of one read shows. */
const MAX_FRONT_MATTER_CLAIMS = 20

/** Characters of a front matter title, claim target, or source. */
const MAX_FRONT_MATTER_TEXT = 200

/** Tokens that the front matter may take; a larger one is left out. */
const MAX_FRONT_MATTER_TOKENS = 1_500

const frontMatterSchema = z
  .object({
    kind: z.string().optional(),
    title: z.string().optional(),
    source: z.string(),
    state: z
      .string()
      .optional()
      .describe(
        "The state of the unit in its source. A pull request is open, merged, or closed (closed without a merge).",
      ),
    ...documentTimesShape,
    claims: z
      .array(
        z.object({
          to: z.string(),
          predicate: z.string().optional(),
          confidence: z.number().optional(),
          validFrom: z.string().optional(),
          validTo: z.string().optional(),
          source: z.string().optional(),
        }),
      )
      .optional(),
    moreClaims: z.number().int().optional(),
  })
  .describe(
    "The front matter of a knowledge unit, as ctxpipe parsed it: kind, title, source, state, times, and claims. Only on the page that starts at the body.",
  )
type FrontMatter = z.infer<typeof frontMatterSchema>

/** The front matter of a unit, cut to the limits of one read. */
function frontMatterOf(unit: {
  kind: string | null
  title: string | null
  source: string | null
  state: string | null
  createdAt: Date | null
  updatedAt: Date | null
  expiresAt: Date | null
  claims: readonly HydrateClaim[]
}): FrontMatter {
  const claims: NonNullable<FrontMatter["claims"]> = unit.claims
    .slice(0, MAX_FRONT_MATTER_CLAIMS)
    .map((claim) => ({
      to: truncateText(claim.to, MAX_FRONT_MATTER_TEXT),
      ...(claim.predicate !== null ? { predicate: claim.predicate } : {}),
      ...(claim.confidence !== null ? { confidence: claim.confidence } : {}),
      ...(claim.validFrom !== null ? { validFrom: claim.validFrom } : {}),
      ...(claim.validTo !== null ? { validTo: claim.validTo } : {}),
      ...(claim.source !== null
        ? { source: truncateText(claim.source, MAX_FRONT_MATTER_TEXT) }
        : {}),
    }))
  return {
    ...(unit.kind ? { kind: unit.kind } : {}),
    ...(unit.title
      ? { title: truncateText(unit.title, MAX_FRONT_MATTER_TEXT) }
      : {}),
    source: truncateText(unit.source ?? "authored", MAX_FRONT_MATTER_TEXT),
    ...(unit.state
      ? { state: truncateText(unit.state, MAX_FRONT_MATTER_TEXT) }
      : {}),
    ...documentTimesOutput(unit),
    ...(claims.length ? { claims } : {}),
    ...(unit.claims.length > claims.length
      ? { moreClaims: unit.claims.length - claims.length }
      : {}),
  }
}

/** The linked items of a unit (ADR-051 section 12). */
const linkedSchema = z
  .array(
    z.object({
      ref: z.string(),
      title: z.string().nullable(),
      relation: z.string(),
    }),
  )
  .describe(
    "Items that the unit links to or that link to it: refs to open, at most 8. Only on the page that starts at the body.",
  )
type Linked = z.infer<typeof linkedSchema>

/** Linked items of one read unit. */
const READ_LINKED_ITEMS = 8

/**
 * A unit of the Workspace Git at the SHA that the knowledge plane serves.
 * The text is the body without front matter, and `lineOffset` is the
 * count of its lines of front matter. The `updatedAt` of the front matter
 * comes from the plane (`readPlaneUnit`).
 */
async function readPlaneUnitFile(
  org: CallOrg,
  workspace: CallWorkspace,
  head: KnowledgeHead,
  path: string,
): Promise<{
  text: string
  lineOffset: number
  sha: string
  frontMatter: FrontMatter
  linked: Linked
} | null> {
  const read = await readPlaneUnit({
    orgId: org.id,
    workspaceId: workspace.id,
    head,
    path,
  })
  if (!read) return null
  const { unit, times, sha } = read
  return {
    text: unit.body,
    lineOffset: (unit.bodyStartLine ?? 1) - 1,
    sha,
    frontMatter: frontMatterOf({
      kind: unit.kind ?? null,
      title: unit.title,
      source: unit.source,
      state: unit.state ?? null,
      ...times,
      claims: unit.claims,
    }),
    linked: read.linked.slice(0, READ_LINKED_ITEMS).map((item) => ({
      ref: item.path,
      title: item.title && truncateText(item.title, MAX_FRONT_MATTER_TEXT),
      relation: item.relation,
    })),
  }
}
/** The published checkout of the repository; codesearch keeps the read inside it. */
async function readRepositoryFile(
  org: CallOrg,
  repository: CodeRepository,
  path: string,
): Promise<string | null> {
  let bytes: Uint8Array | null
  try {
    bytes = await fetchCheckoutFileBytes({
      repositoryId: repository.repositoryId,
      orgId: org.id,
      sha: repository.sha,
      path,
    })
  } catch {
    log.warn({
      step: "mcp.read_file.codesearch_failed",
      repositoryId: repository.repositoryId,
    })
    throw new McpToolError(
      "internal",
      "Code search is not available at the moment. Try again.",
    )
  }
  if (bytes === null) return null
  if (bytes.subarray(0, 8_000).includes(0)) {
    throw new McpToolError(
      "invalid_argument",
      `"${path}" is a binary file. read_file reads only text.`,
    )
  }
  return Buffer.from(bytes).toString("utf-8")
}

/** The lines of a text; a final newline does not make an empty last line. */
function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/)
  if (lines.length > 1 && lines.at(-1) === "") lines.pop()
  return lines
}

const refArgument = z.string().min(1).max(1_024)

/** The arguments of one read of one ref, as the resource template sends them. */
export const readFileInputShape = {
  workspace: workspaceArgument
    .optional()
    .describe(
      "Workspace slug from list_workspaces. Omit it when the org has only one Workspace. A <handle>:<path> ref must name a repository that this Workspace links.",
    ),
  ref: refArgument.describe("Unit path or <handle>:<path>."),
  branch: branchArgument.describe(
    "For a unit path: a branch of the Workspace repository. Default: the default branch. A branch can be read after a commit on it is projected.",
  ),
  startLine: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("First line, 1-based. Default 1."),
  endLine: z.number().int().min(1).optional().describe("Last line, inclusive."),
  excludeRepositories: excludeRepositoriesSchema.optional(),
}

/** Refs that one `read_file` call reads (ADR-051 section 12). */
const MAX_READ_REFS = 8

/** The token budget of one `read_file` result (ADR-051 section 5). */
const READ_TOKENS = 6_000

const readFileOutputSchema = z.object({
  ref: z.string(),
  served: servedSchema,
  frontMatter: frontMatterSchema.optional(),
  frontMatterOmitted: z
    .boolean()
    .optional()
    .describe(
      "The front matter is too large to show here. Use get_related for the claims of this unit.",
    ),
  linked: linkedSchema.optional(),
  content: z.string(),
  startLine: z.number(),
  endLine: z.number(),
  totalLines: z.number(),
  nextStartLine: z
    .number()
    .nullable()
    .describe("Send as startLine to read on. Null at the end of the range."),
  truncated: z.boolean().describe("A line was cut at the size limit."),
})

type ReadFileInput = z.infer<z.ZodObject<typeof readFileInputShape>>
type ReadFileOutput = z.infer<typeof readFileOutputSchema>

/** The text of one ref, before a page of it is cut. */
type LoadedFile = {
  ref: string
  served: z.infer<typeof servedSchema>
  frontMatter?: FrontMatter
  linked?: Linked
  lines: string[]
  /** The lines of front matter before the first line of `lines`. */
  lineOffset: number
}

/**
 * The text of `ref` in `workspace`: a unit from the knowledge plane, or a
 * file of a linked repository from its published checkout.
 */
async function loadFile(
  org: CallOrg,
  workspace: CallWorkspace,
  { handles, linked }: Awaited<ReturnType<typeof loadWorkspaceHandles>>,
  input: Pick<ReadFileInput, "ref" | "branch" | "excludeRepositories">,
): Promise<LoadedFile> {
  const ref = parseRef(input.ref, handles, linked)
  // requireLinkedRepository checks the link too. This check comes first on
  // purpose: its error names the repositories that the Workspace links.
  if (ref.kind === "file" && !linked.has(ref.handle)) {
    const names = [...linked].sort()
    throw new McpToolError(
      "repository_not_found",
      `Workspace "${workspace.slug}" does not link "${ref.handle}". ${names.length > 0 ? `It links: ${capList(names, "call list_workspaces with the workspace")}.` : "It links no repository."}`,
    )
  }
  if (ref.kind === "unit") {
    const workspaceServed = requireServed(workspace)
    const head = await servedKnowledgeHead(org.id, workspace.id, input.branch)
    // The main-era knowledge that the plane does not serve (CTX-1715).
    const notices = legacyKnowledgeNotices([workspace])
    const unit = await readPlaneUnitFile(org, workspace, head, ref.path)
    if (!unit) throw unknownRef(input.ref, notices)
    return {
      ref: formatRef(ref),
      served: {
        branch: input.branch ?? workspaceServed.branch,
        sha: unit.sha,
      },
      frontMatter: unit.frontMatter,
      linked: unit.linked,
      lines: splitLines(unit.text),
      lineOffset: unit.lineOffset,
    }
  }
  const repository = await requireLinkedRepository(
    org,
    workspace,
    ref.handle,
    input.excludeRepositories ?? [],
  )
  const text = await readRepositoryFile(org, repository, ref.path)
  if (text === null) throw unknownRef(input.ref, [])
  return {
    ref: formatRef(ref),
    served: { branch: repository.branch, sha: repository.sha },
    lines: splitLines(text),
    lineOffset: 0,
  }
}

function unknownRef(ref: string, notices: KnowledgeNotice[]): McpToolError {
  return withNotices(
    new McpToolError(
      "unknown_ref",
      `No file "${ref.slice(0, 200)}". Use a ref from a result or from list_files.`,
    ),
    notices,
  )
}

/** A `startLine` and `endLine` that are not in order fail before any read. */
function checkRange(input: { startLine?: number; endLine?: number }): void {
  if (input.endLine !== undefined && input.endLine < (input.startLine ?? 1)) {
    throw new McpToolError(
      "invalid_argument",
      "endLine must not be before startLine.",
    )
  }
}

/**
 * One page of `file` in the line range of `input`, inside `budget`: the
 * token budget and the character cap of this file's part of the result.
 */
function pageOfFile(
  file: LoadedFile,
  input: { startLine?: number; endLine?: number },
  budget: { maxTokens: number; maxChars: number },
): ReadFileOutput {
  const { lines, lineOffset, frontMatter } = file
  const startLine = input.startLine ?? 1
  // File lines: the first line of the text is line `lineOffset + 1`. Lines
  // of front matter are not in a unit text, so a read starts at its body.
  const totalLines = lineOffset + lines.length
  const last = Math.min(input.endLine ?? totalLines, totalLines)
  if (input.endLine !== undefined && last <= lineOffset) {
    throw new McpToolError(
      "invalid_argument",
      `Lines 1 to ${lineOffset} of this unit are front matter. Read from line ${lineOffset + 1}.`,
    )
  }
  if (startLine > totalLines && lines.length > 0) {
    throw new McpToolError(
      "invalid_argument",
      `startLine ${startLine} is after the last line (${totalLines}).`,
    )
  }
  const first = Math.max(startLine, lineOffset + 1)
  // The front matter and the linked items come once: with the page that
  // starts at the body.
  const atBody = first === lineOffset + 1
  const fitsBudget =
    frontMatter !== undefined &&
    measureResult({ frontMatter }).tokens <=
      Math.min(MAX_FRONT_MATTER_TOKENS, budget.maxTokens / 4)
  const header = {
    ...(!atBody || !frontMatter
      ? {}
      : fitsBudget
        ? { frontMatter }
        : { frontMatterOmitted: true }),
    ...(atBody && file.linked?.length ? { linked: file.linked } : {}),
  }
  const page = fitPage(lines, {
    offset: first - lineOffset - 1,
    limit: Math.max(0, last - first + 1),
    ...budget,
    result: (fitted) => {
      const end = first + fitted.length - 1
      return {
        ref: file.ref,
        served: file.served,
        ...header,
        content: fitted.join("\n"),
        startLine: first,
        endLine: end,
        totalLines,
        nextStartLine: end < last ? end + 1 : null,
        truncated: false,
      }
    },
  })
  const end = first + page.page.length - 1
  // The next line follows the lines that the page took or left out, so the
  // cursor always moves forward.
  const nextLine =
    page.nextOffset === null ? null : page.nextOffset + lineOffset + 1
  return {
    ref: file.ref,
    served: file.served,
    ...header,
    content: page.page.join("\n"),
    startLine: first,
    endLine: end,
    totalLines,
    nextStartLine: nextLine !== null && nextLine <= last ? nextLine : null,
    truncated: page.cut,
  }
}

/**
 * The read of `read_file` for one ref, for a call that has resolved `org`.
 * The `ctxpipe://` resource template reads through this too, so a ref has
 * one resolution and one authorization.
 */
export async function readFileByRef(
  org: CallOrg,
  input: ReadFileInput,
): Promise<ReadFileOutput> {
  checkRange(input)
  // Each read has a Workspace. With no workspace, it is the only Workspace
  // of the org.
  const workspace = await resolveCallWorkspaceOrOnly(org, input.workspace)
  const handles = await loadWorkspaceHandles(org, workspace.id)
  return pageOfFile(await loadFile(org, workspace, handles, input), input, {
    maxTokens: READ_TOKENS,
    maxChars: HARD_CAP_CHARS,
  })
}

/**
 * The share of the result for each of `needs` (characters): a part that
 * needs less than an equal share takes what it needs, and the parts that
 * are left share the rest equally.
 */
function shareBudget(needs: readonly number[], total: number): number[] {
  const shares = needs.map(() => 0)
  let left = total
  const order = needs
    .map((need, index) => ({ need, index }))
    .sort((a, b) => a.need - b.need)
  order.forEach(({ need, index }, position) => {
    const share = Math.min(need, left / (order.length - position))
    shares[index] = share
    left -= share
  })
  return shares
}

const fileErrorSchema = z.object({
  ref: z.string(),
  error: z.object({
    code: z.string(),
    message: z.string(),
    retryable: z.boolean(),
  }),
})
type FileError = z.infer<typeof fileErrorSchema>

export const readFileTool = defineMcpReadTool({
  name: "read_file",
  title: "Read file",
  description: [
    "Open knowledge units or linked repository files by ref: pass up to 8 refs in refs, in one call.",
    "Each read needs workspace when the org has more than one Workspace. A unit ref is its path (knowledge/services/api.md). A repository file ref is <handle>:<path> (example/api:src/index.ts) of a repository that the Workspace links.",
    "Use refs from search_knowledge, search_code, find_symbol, get_related, list_files, or the linked items of a result.",
    "Line numbers are file lines. A unit gives its front matter (kind, title, state, claims) in frontMatter, not in content: a pull request is open, merged, or closed (closed without a merge). A unit also lists its linked items: open them the same way. A long file comes in pages: send nextStartLine as startLine, with that one ref, for the next page.",
    "Do not read the repository you have open locally: pass it in excludeRepositories.",
  ].join(" "),
  org: "required",
  inputShape: {
    ...readFileInputShape,
    refs: z
      .array(refArgument)
      .min(1)
      .max(MAX_READ_REFS)
      .optional()
      .describe(
        "Up to 8 unit paths or <handle>:<path> refs of the Workspace, read in one call.",
      ),
    ref: refArgument.optional().describe("One unit path or <handle>:<path>."),
    path: refArgument.optional().describe("The same as ref."),
    startLine: readFileInputShape.startLine.describe(
      "First line, 1-based. Default 1. Only with one ref.",
    ),
    endLine: readFileInputShape.endLine.describe(
      "Last line, inclusive. Only with one ref.",
    ),
  },
  outputSchema: z.object({
    files: z
      .array(z.union([readFileOutputSchema, fileErrorSchema]))
      .describe(
        "One entry for each ref, in the order of the call. A ref that cannot be read gives its error, and the other refs still come.",
      ),
  }),
  describeResult: ({ files }) => ({
    count: files.filter((file) => !("error" in file)).length,
  }),
  async run(input, { org }) {
    const refs = [
      ...new Set(
        [...(input.refs ?? []), input.ref, input.path].filter(
          (ref): ref is string => ref !== undefined,
        ),
      ),
    ]
    if (refs.length === 0)
      throw new McpToolError("invalid_argument", "Give refs, or ref.")
    if (refs.length > MAX_READ_REFS)
      throw new McpToolError(
        "invalid_argument",
        `A call reads at most ${MAX_READ_REFS} refs.`,
      )
    if (
      refs.length > 1 &&
      (input.startLine !== undefined || input.endLine !== undefined)
    )
      throw new McpToolError(
        "invalid_argument",
        "startLine and endLine apply to a call with one ref.",
      )
    checkRange(input)
    const workspace = await resolveCallWorkspaceOrOnly(org, input.workspace)
    const handles = await loadWorkspaceHandles(org, workspace.id)
    const loaded = await Promise.allSettled(
      refs.map((ref) => loadFile(org, workspace, handles, { ...input, ref })),
    )
    // A failure that is not a tool error fails the call.
    for (const result of loaded)
      if (
        result.status === "rejected" &&
        !(result.reason instanceof McpToolError)
      )
        throw result.reason
    // When each ref fails, the call fails with the error of the first one.
    const [first] = loaded
    if (
      first?.status === "rejected" &&
      loaded.every((r) => r.status === "rejected")
    )
      throw first.reason
    const errorOf = (ref: string, error: McpToolError): FileError => ({
      ref,
      error: {
        code: error.code,
        message: error.message,
        retryable: error.retryable,
      },
    })
    const full = { maxTokens: READ_TOKENS, maxChars: HARD_CAP_CHARS }
    // The page or the error of each ref. A line range comes only with one
    // ref, so its error fails the call.
    const entry = (
      index: number,
      budget: typeof full,
    ): ReadFileOutput | FileError => {
      const result = loaded[index]
      if (!result || result.status === "rejected")
        return errorOf(refs[index] ?? "", result?.reason as McpToolError)
      return pageOfFile(result.value, input, budget)
    }
    if (refs.length === 1) return { files: [entry(0, full)] }
    // The parts share the cap, less the room of the reserve of one page.
    const total = HARD_CAP_CHARS - RESERVED_CHARS
    const needs = refs.map(
      (_, index) => measureResult({ files: [entry(index, full)] }).chars,
    )
    const shares = shareBudget(needs, total)
    return {
      files: refs.map((_, index) => {
        const share = Math.floor(shares[index] ?? 0)
        // `fitPage` keeps its reserve free in each part.
        return entry(index, {
          maxChars: share + RESERVED_CHARS,
          maxTokens:
            Math.floor((READ_TOKENS * share) / total) + RESERVED_TOKENS,
        })
      }),
    }
  },
})
