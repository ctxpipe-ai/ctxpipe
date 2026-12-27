import { z } from "zod"

import { fetchCheckoutFileBytes } from "../../domain/codeIngestion/codesearchClient.js"
import type { HydrateClaim } from "../../domain/workspaces/hydrate.js"
import { servedKnowledgeHead } from "../../knowledge-reader/knowledge-reader.js"
import {
  type LinkingUnit,
  withReasons,
} from "../../knowledge-reader/link-reasons.js"
import {
  type PlaneUnit,
  readPlaneUnits,
} from "../../knowledge-reader/plane-files.js"
import type { KnowledgeReadScope } from "../../knowledge-store/knowledge-store.js"
import { getLogger, log } from "../../observability/logger.js"
import {
  estimateTokens,
  fitPage,
  HARD_CAP_CHARS,
  measureResult,
  type PartBudget,
  splitBudget,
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
  keepReasons,
  linkedOutput,
  linkedSchema,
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

/**
 * The text of a unit of the Workspace Git at the SHA that the knowledge
 * plane serves: the body without front matter, with `lineOffset` the count
 * of its lines of front matter. The `updatedAt` of the front matter comes
 * from the plane (`readPlaneUnits`).
 */
function unitFile(
  ref: string,
  branch: string,
  scope: KnowledgeReadScope,
  { unit, times, sha, linking }: PlaneUnit,
): LoadedFile {
  return {
    ref,
    served: { branch, sha },
    frontMatter: frontMatterOf({
      kind: unit.kind ?? null,
      title: unit.title,
      source: unit.source,
      state: unit.state ?? null,
      ...times,
      claims: unit.claims,
    }),
    linking: { scope, unit: linking },
    lines: splitLines(unit.body),
    lineOffset: (unit.bodyStartLine ?? 1) - 1,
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

/**
 * The time of the reads of one `read_file` call. A client or a proxy can
 * close a connection that sends nothing for about 10 s, so the call answers
 * before that, with an error for each ref that it did not read (CTX-1907).
 */
const READ_DEADLINE_MS = 8_000

/** Refs that one `read_file` call reads (ADR-051 section 12). */
const MAX_READ_REFS = 8

/**
 * The budget of one `read_file` result: 6,000 tokens (ADR-051 section 5),
 * and the character cap of each tool result.
 */
const READ_BUDGET: PartBudget = { maxTokens: 6_000, maxChars: HARD_CAP_CHARS }

const readFileOutputSchema = z.object({
  ref: z.string(),
  served: servedSchema,
  frontMatter: frontMatterSchema.optional(),
  frontMatterOmitted: z
    .boolean()
    .optional()
    .describe(
      "The front matter is too large to show here, or this file's share of a read of several refs has no room for it. Read only this ref, or use follow_links for the claims of this unit.",
    ),
  linked: linkedSchema
    .optional()
    .describe(
      "Items that the unit links to or that link to it: refs to open, at most 8. Only on the page that starts at the body.",
    ),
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
  /** A knowledge unit with its linked items. */
  linking?: { scope: KnowledgeReadScope; unit: LinkingUnit }
  lines: string[]
  /** The lines of front matter before the first line of `lines`. */
  lineOffset: number
}

/**
 * The texts of `input.refs` in `workspace`, in the order of the refs: a unit
 * from the knowledge plane, or a file of a linked repository from its
 * published checkout. All the units share one read (`readPlaneUnits`), and
 * the repository files are read in parallel. A ref that is not read when
 * `deadlineMs` (from the start of the call) ends gives a retryable error,
 * so that the call answers before a client closes the connection
 * (CTX-1907). When the deadline ends before the refs are known, the call
 * fails with that error.
 */
async function loadFiles(
  org: CallOrg,
  workspace: CallWorkspace,
  input: Pick<ReadFileInput, "branch" | "excludeRepositories"> & {
    refs: readonly string[]
  },
  deadlineMs: number,
): Promise<PromiseSettledResult<LoadedFile>[]> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new McpToolError(
            "internal",
            `The read of this ref did not end in ${deadlineMs / 1_000} s. Read it again.`,
          ),
        ),
      deadlineMs,
    )
  })
  // The rejection goes to each ref, also when the call has ended.
  late.catch(() => undefined)
  try {
    return await Promise.allSettled(
      (await Promise.race([readRefs(org, workspace, input), late])).map(
        (task) => Promise.race([task, late]),
      ),
    )
  } finally {
    clearTimeout(timer)
  }
}

/** One read for each of `input.refs`, as `loadFiles` gives them. */
async function readRefs(
  org: CallOrg,
  workspace: CallWorkspace,
  input: Pick<ReadFileInput, "branch" | "excludeRepositories"> & {
    refs: readonly string[]
  },
): Promise<Promise<LoadedFile>[]> {
  const { handles, linked } = await loadWorkspaceHandles(org, workspace.id)
  const parsed = input.refs.map((asked) => {
    try {
      return { asked, ref: parseRef(asked, handles, linked) }
    } catch (error) {
      return { asked, error }
    }
  })
  const unitPaths = [
    ...new Set(
      parsed.flatMap(({ ref }) => (ref?.kind === "unit" ? [ref.path] : [])),
    ),
  ]
  // One read for all the unit refs, started by the first of them.
  let units: ReturnType<typeof readUnits> | undefined
  const tasks = parsed.map(async ({ asked, ref, error }) => {
    if (!ref) throw error
    if (ref.kind === "unit") {
      units ??= readUnits(org, workspace, input, unitPaths)
      const { files, notices } = await units
      const file = await files.get(ref.path)
      if (!file) throw unknownRef(asked, notices)
      return file
    }
    // requireLinkedRepository checks the link too. This check comes first on
    // purpose: its error names the repositories that the Workspace links.
    if (!linked.has(ref.handle)) {
      const names = [...linked].sort()
      throw new McpToolError(
        "repository_not_found",
        `Workspace "${workspace.slug}" does not link "${ref.handle}". ${names.length > 0 ? `It links: ${capList(names, "call list_workspaces with the workspace")}.` : "It links no repository."}`,
      )
    }
    const repository = await requireLinkedRepository(
      org,
      workspace,
      ref.handle,
      input.excludeRepositories ?? [],
    )
    const text = await readRepositoryFile(org, repository, ref.path)
    if (text === null) throw unknownRef(asked, [])
    return {
      ref: formatRef(ref),
      served: { branch: repository.branch, sha: repository.sha },
      lines: splitLines(text),
      lineOffset: 0,
    }
  })
  // A rejection after the deadline goes to no ref.
  for (const task of tasks) task.catch(() => undefined)
  return tasks
}

/**
 * The units at `paths` in the view that the plane serves, by path, as
 * files with the served branch and SHA. Each path has its own promise, so
 * a slow or failed Git tip holds only its own paths.
 */
async function readUnits(
  org: CallOrg,
  workspace: CallWorkspace,
  input: Pick<ReadFileInput, "branch">,
  paths: readonly string[],
): Promise<{
  files: Map<string, Promise<LoadedFile | null>>
  notices: KnowledgeNotice[]
}> {
  const served = requireServed(workspace)
  const head = await servedKnowledgeHead(org.id, workspace.id, input.branch)
  // The main-era knowledge that the plane does not serve (CTX-1715).
  const notices = legacyKnowledgeNotices([workspace])
  const scope = {
    orgId: org.id,
    heads: [{ workspaceId: workspace.id, ...head }],
  }
  const read = await readPlaneUnits({
    orgId: org.id,
    workspaceId: workspace.id,
    head,
    paths,
  })
  const files = new Map<string, Promise<LoadedFile | null>>()
  read.forEach((unit, index) => {
    const path = paths[index]
    if (path !== undefined)
      files.set(
        path,
        unit.then((found) =>
          found
            ? unitFile(
                formatRef({ kind: "unit", path }),
                input.branch ?? served.branch,
                scope,
                found,
              )
            : null,
        ),
      )
  })
  return { files, notices }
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

/**
 * `files` with the reasons of the linked items of each unit that is read
 * from its body: a later page shows no linked items. All units share one
 * read. A linked item that is one of `files` also has its exact state.
 */
async function withLinkReasons(
  files: readonly LoadedFile[],
  startLine = 1,
): Promise<LoadedFile[]> {
  const shown = files.flatMap((file) =>
    file.linking && startLine <= file.lineOffset + 1 ? [file.linking] : [],
  )
  const [one] = shown
  if (!one) return [...files]
  const known = z.enum(["merged", "open", "closed"])
  const stateOf = new Map(
    files.map((file) => [
      file.linking?.unit.docKey,
      known.safeParse(file.frontMatter?.state).data,
    ]),
  )
  const linked = await withReasons(
    one.scope,
    shown.map(({ unit }) => ({
      ...unit,
      linked: unit.linked.map((item) => ({
        ...item,
        state: stateOf.get(item.docKey) ?? item.state,
      })),
    })),
  )
  return files.map((file) => {
    const items = file.linking && linked[shown.indexOf(file.linking)]
    return file.linking && items
      ? {
          ...file,
          linking: {
            ...file.linking,
            unit: { ...file.linking.unit, linked: items },
          },
        }
      : file
  })
}

/**
 * One page of `file` in the line range of `input`, inside `budget`: the
 * token budget and the character cap of this file's part of the result.
 */
function pageOfFile(
  file: LoadedFile,
  input: { startLine?: number; endLine?: number },
  budget: PartBudget,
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
  // starts at the body. When they leave no room for a line in the budget,
  // the front matter goes first, then the linked items.
  const atBody = first === lineOffset + 1
  const withoutFrontMatter =
    frontMatter && atBody ? { frontMatterOmitted: true } : {}
  // The reasons take at most a tenth of the budget from the text.
  let room = budget.maxTokens / 10
  const items = file.linking?.unit.linked
  const linked =
    atBody && items?.length
      ? {
          linked: keepReasons(
            linkedOutput(items),
            (reason) => (room -= estimateTokens(reason)) >= 0,
          ),
        }
      : {}
  const withFrontMatter =
    frontMatter &&
    atBody &&
    measureResult({ frontMatter }).tokens <= MAX_FRONT_MATTER_TOKENS
      ? [{ frontMatter, ...linked }]
      : []
  // The headers to try, the largest first.
  const headers = [
    ...withFrontMatter,
    { ...withoutFrontMatter, ...linked },
    ...(linked.linked ? [withoutFrontMatter] : []),
  ]
  const pageWith = (header: (typeof headers)[number]) =>
    fitPage(lines, {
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
  // A header fits when its page drops no line of the range: the page then
  // starts at the first line, and the cursor leaves out no line.
  let header = headers[0] ?? {}
  let page = pageWith(header)
  for (const smaller of headers.slice(1)) {
    if (page.dropped.length === 0 && (page.page.length > 0 || last < first))
      break
    header = smaller
    page = pageWith(header)
  }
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
 * one resolution and one authorization. Only a result that shows the linked
 * items needs their `reasons`.
 */
export async function readFileByRef(
  org: CallOrg,
  input: ReadFileInput,
  { reasons = false } = {},
): Promise<ReadFileOutput> {
  // A `startLine` and `endLine` that are not in order fail before any read.
  if (input.endLine !== undefined && input.endLine < (input.startLine ?? 1)) {
    throw new McpToolError(
      "invalid_argument",
      "endLine must not be before startLine.",
    )
  }
  // Each read has a Workspace. With no workspace, it is the only Workspace
  // of the org.
  const workspace = await resolveCallWorkspaceOrOnly(org, input.workspace)
  const [loaded] = await loadFiles(
    org,
    workspace,
    { ...input, refs: [input.ref] },
    READ_DEADLINE_MS,
  )
  if (loaded?.status !== "fulfilled") throw loaded?.reason
  let file = loaded.value
  if (reasons) {
    const [withReason] = await withLinkReasons([file], input.startLine)
    if (withReason) file = withReason
  }
  return pageOfFile(file, input, READ_BUDGET)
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

/**
 * The entry of a ref that failed. An error that is not a tool error is
 * logged and shows as `internal`.
 */
function fileError(ref: string, error: unknown): FileError {
  const known =
    error instanceof McpToolError
      ? error
      : new McpToolError(
          "internal",
          "ctxpipe could not read this ref. Try again.",
        )
  if (!(error instanceof McpToolError))
    getLogger().error(
      error instanceof Error ? error : new Error(String(error)),
      {
        step: "mcp.read_file.ref_failed",
      },
    )
  // Short, so that 8 failed refs stay far under the cap of one result.
  return {
    ref,
    error: {
      code: known.code,
      message: truncateText(known.message, 400),
      retryable: known.retryable,
    },
  }
}

/**
 * The read of `read_file` for more than one ref: one entry for each ref, in
 * the order of `input.refs`, in the budget of one read. `deadlineMs` is
 * the time of the reads (a test gives a short one).
 */
export async function readFilesByRefs(
  org: CallOrg,
  input: Pick<ReadFileInput, "workspace" | "branch" | "excludeRepositories"> & {
    refs: readonly string[]
  },
  deadlineMs = READ_DEADLINE_MS,
): Promise<{ files: (ReadFileOutput | FileError)[] }> {
  const { refs } = input
  // An error entry cannot be cut. Thus, before any read, the refs must fit
  // the result as error entries, with room for a page of a file.
  const asErrors = measureResult({
    files: refs.map((ref) => ({
      ref,
      error: {
        code: "repository_not_found",
        message: `${ref.slice(0, 200)}${"x".repeat(200)}`,
        retryable: false,
      },
    })),
  })
  if (
    asErrors.tokens > READ_BUDGET.maxTokens - 1_000 ||
    asErrors.chars > READ_BUDGET.maxChars - 4_000
  )
    throw new McpToolError(
      "invalid_argument",
      "The refs of this call are too long together. Read fewer refs in one call.",
    )
  const workspace = await resolveCallWorkspaceOrOnly(org, input.workspace)
  const loaded = await loadFiles(org, workspace, input, deadlineMs)
  // When each ref fails, the call fails with the error of the first one.
  const [first] = loaded
  if (
    first?.status === "rejected" &&
    loaded.every((result) => result.status === "rejected")
  )
    throw first.reason
  // Else a ref that fails gives its error in its own entry.
  const parts = loaded.map((result, index): LoadedFile | FileError =>
    result.status === "fulfilled"
      ? result.value
      : fileError(refs[index] ?? "", result.reason),
  )
  // The error entries take their full size. Each file gets its share of
  // the rest of the budget of one read. A call with more than one ref has
  // no line range, so a page never fails.
  const errors = parts.filter((part) => "error" in part)
  const fixed = errors.length
    ? measureResult({ files: errors })
    : { tokens: 0, chars: 0 }
  const files = await withLinkReasons(
    parts.filter((part): part is LoadedFile => !("error" in part)),
  )
  const budgets = splitBudget(
    files.map((file) => measureResult(pageOfFile(file, {}, READ_BUDGET))),
    {
      maxTokens: READ_BUDGET.maxTokens - fixed.tokens,
      maxChars: READ_BUDGET.maxChars - fixed.chars,
    },
  )
  let next = 0
  return {
    files: parts.map((part) => {
      if ("error" in part) return part
      const index = next++
      return pageOfFile(files[index] ?? part, {}, budgets[index] ?? READ_BUDGET)
    }),
  }
}

export const readFileTool = defineMcpReadTool({
  name: "read_file",
  title: "Read file",
  description: [
    "Open issues, pull requests, chat threads, docs or code files by ref: the rest of a unit that a search found, or a linked item. It returns the full text and, for each knowledge unit, its linked items with the reason of each link.",
    "Pass up to 8 refs in refs, in one call: refs from search_knowledge, search_code, follow_links, list_files, or the linked items of a result. A unit ref is its path; a repository file ref is <handle>:<path> of a repository that the Workspace links.",
    "A unit gives its front matter (kind, state, claims) in frontMatter: a pull request is open, merged, or closed (closed without a merge).",
    "A long file comes in pages. startLine and endLine apply only to a call with one ref: send nextStartLine as startLine, with that ref, for the next page.",
    "Each read needs workspace when the org has more than one Workspace. Read the code of the repository that you have open with your own tools.",
  ].join(" "),
  alwaysLoad: true,
  workspaceContent: true,
  org: "one",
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
    // `path` is another name for `ref`: a call that gives both with two
    // values names two refs.
    if (
      input.ref !== undefined &&
      input.path !== undefined &&
      input.ref !== input.path
    )
      throw new McpToolError(
        "invalid_argument",
        "path is another name for ref: give one of them.",
      )
    // One entry for each ref, also for a ref that the call gives twice.
    const refs = [...(input.refs ?? []), input.ref ?? input.path].filter(
      (ref): ref is string => ref !== undefined,
    )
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
    if (refs.length === 1)
      return {
        files: [
          await readFileByRef(
            org,
            { ...input, ref: refs[0] ?? "" },
            { reasons: true },
          ),
        ],
      }
    return readFilesByRefs(org, { ...input, refs })
  },
})
