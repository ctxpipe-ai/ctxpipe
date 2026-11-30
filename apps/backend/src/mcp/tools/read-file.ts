import { and, eq, type SQL, sql } from "drizzle-orm"
import { z } from "zod"

import { withOrgDbContext } from "../../db/client.js"
import {
  workspaceKnowledgeChunks,
  workspaceKnowledgeUnits,
  workspaces,
} from "../../db/schema/workspaces.js"
import { fetchCheckoutFileBytes } from "../../domain/codeIngestion/codesearchClient.js"
import {
  foldedPathSql,
  foldPath,
} from "../../domain/workspaces/case-duplicates.js"
import type { HydrateClaim } from "../../domain/workspaces/hydrate.js"
import { chunkKnowledgeBody } from "../../domain/workspaces/knowledge-chunks.js"
import { selectKnowledgeReader } from "../../knowledge-reader/knowledge-reader.js"
import {
  readPlaneUnit,
  readPlaneUnitLinks,
  type UnitLink,
} from "../../knowledge-reader/plane-files.js"
import type { KnowledgeHead } from "../../models/knowledge-state.js"
import { activeProjectionSha } from "../../models/workspaces.js"
import { log } from "../../observability/logger.js"
import { fitPage, measureResult, truncateText } from "../framework/budget.js"
import {
  type CallWorkspace,
  loadOrgRepositoryHandles,
  loadWorkspaceHandles,
  requireServed,
  resolveCallWorkspace,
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
  state?: string | null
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
 * A unit and the file line before its first body line: the lines of front
 * matter. The chunk rows hold file lines, and the first chunk starts at its
 * body line, so the difference is the offset (ADR-051 §6). Without chunk
 * rows the offset is 0.
 */
async function readUnit(
  org: CallOrg,
  workspace: CallWorkspace,
  path: string,
): Promise<{
  text: string
  lineOffset: number
  sha: string
  frontMatter: FrontMatter
} | null> {
  return withOrgDbContext(org.id, async (db) => {
    const unitAt = (match: SQL) =>
      db
        .select({
          servingId: workspaceKnowledgeUnits.servingId,
          body: workspaceKnowledgeUnits.body,
          // The unit row belongs to the active projection. Its own
          // `projection_sha` can be older after a partial hydrate.
          sha: activeProjectionSha(),
          kind: workspaceKnowledgeUnits.kind,
          title: workspaceKnowledgeUnits.title,
          source: workspaceKnowledgeUnits.source,
          updatedAt: workspaceKnowledgeUnits.updatedAt,
          claims: workspaceKnowledgeUnits.claims,
        })
        .from(workspaceKnowledgeUnits)
        .innerJoin(
          workspaces,
          eq(workspaces.id, workspaceKnowledgeUnits.workspaceId),
        )
        .where(
          and(
            eq(workspaceKnowledgeUnits.orgId, org.id),
            eq(workspaceKnowledgeUnits.workspaceId, workspace.id),
            match,
          ),
        )
        .limit(1)
    // A path that differs from a unit only in case reads that unit: the
    // hydrate keeps one unit for each folded path (CTX-1697).
    const exact = await unitAt(eq(workspaceKnowledgeUnits.path, path))
    const [row] = exact.length
      ? exact
      : await unitAt(
          sql`${foldedPathSql(workspaceKnowledgeUnits.path)} = ${foldPath(path)}`,
        )
    if (!row) return null
    const [first] = await db
      .select({ startLine: workspaceKnowledgeChunks.startLine })
      .from(workspaceKnowledgeChunks)
      .where(
        and(
          eq(workspaceKnowledgeChunks.orgId, org.id),
          eq(workspaceKnowledgeChunks.workspaceId, workspace.id),
          eq(workspaceKnowledgeChunks.unitId, row.servingId),
          eq(workspaceKnowledgeChunks.ordinal, 0),
        ),
      )
      .limit(1)
    const bodyStart = chunkKnowledgeBody(row.body)[0]?.startLine
    const lineOffset =
      first && bodyStart !== undefined
        ? Math.max(0, first.startLine - bodyStart)
        : 0
    return {
      text: row.body,
      lineOffset,
      sha: row.sha,
      // The old stack gives no createdAt and no expiresAt.
      frontMatter: frontMatterOf({ ...row, createdAt: null, expiresAt: null }),
    }
  })
}

/**
 * A unit of the Workspace Git at the SHA that the knowledge plane serves.
 * The text is the body without front matter, as on the old stack. The
 * times of the front matter come from the plane (`readPlaneUnit`).
 */
async function readPlaneUnitFile(
  org: CallOrg,
  workspace: CallWorkspace,
  head: KnowledgeHead,
  path: string,
): Promise<Awaited<ReturnType<typeof readUnit>>> {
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
      state: unit.state,
      ...times,
      claims: unit.claims,
    }),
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

export const readFileInputShape = {
  workspace: workspaceArgument
    .optional()
    .describe(
      "Workspace slug from list_workspaces. Needed for a unit path when the org has more than one Workspace. Not needed for <handle>:<path>.",
    ),
  ref: z.string().min(1).max(1_024).describe("Unit path or <handle>:<path>."),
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

const unitLinkSchema = z.object({
  ref: z.string(),
  predicate: z.string(),
  kind: z.string().nullable(),
  title: z.string().nullable(),
})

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
  content: z.string(),
  startLine: z.number(),
  endLine: z.number(),
  totalLines: z.number(),
  nextStartLine: z
    .number()
    .nullable()
    .describe("Send as startLine to read on. Null at the end of the range."),
  truncated: z.boolean().describe("A line was cut at the size limit."),
  linksTo: z
    .array(unitLinkSchema)
    .optional()
    .describe(
      "Units that this unit links to, newest first. Only on the page that starts at the body.",
    ),
  linkedFrom: z
    .array(unitLinkSchema)
    .optional()
    .describe(
      "Units that link to this unit, such as later issues and pull requests that name it, newest first. Read them for follow-ups and later decisions. Only on the page that starts at the body.",
    ),
})

/** Units that `linksTo` and `linkedFrom` each show at most. */
const MAX_LINKS = 10

/**
 * The links of the unit at `path` on the knowledge plane, cut to the limits
 * of one read. A failed read of the links gives no links and does not fail
 * the read of the file.
 */
async function linksOf(
  org: CallOrg,
  workspace: CallWorkspace,
  head: KnowledgeHead,
  path: string,
): Promise<{ out: UnitLink[]; in: UnitLink[] } | undefined> {
  try {
    const links = await readPlaneUnitLinks({
      orgId: org.id,
      workspaceId: workspace.id,
      head,
      path,
      limit: MAX_LINKS,
    })
    const cut = (link: UnitLink) => ({
      ...link,
      title: link.title && truncateText(link.title, MAX_FRONT_MATTER_TEXT),
    })
    return { out: links.out.map(cut), in: links.in.map(cut) }
  } catch (error) {
    log.warn({
      step: "mcp.read_file.links_failed",
      workspaceId: workspace.id,
      error: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}

type ReadFileInput = z.infer<z.ZodObject<typeof readFileInputShape>>
type ReadFileOutput = z.infer<typeof readFileOutputSchema>

/**
 * The read of `read_file`, for a call that has resolved `org`. The
 * `ctxpipe://` resource template reads through this too, so a ref has one
 * resolution and one authorization.
 */
export async function readFileByRef(
  org: CallOrg,
  input: ReadFileInput,
): Promise<ReadFileOutput> {
  const startLine = input.startLine ?? 1
  if (input.endLine !== undefined && input.endLine < startLine) {
    throw new McpToolError(
      "invalid_argument",
      "endLine must not be before startLine.",
    )
  }
  // A <handle>:<path> ref names its repository, so the read does not need
  // workspace. When workspace is given and does not link that repository,
  // the ref settles the repository: the read is at org level.
  let workspace = input.workspace
    ? await resolveCallWorkspace(org, input.workspace)
    : undefined
  const { handles, linked } = workspace
    ? await loadWorkspaceHandles(org, workspace.id)
    : { handles: await loadOrgRepositoryHandles(org), linked: undefined }
  const ref = parseRef(input.ref, handles)
  if (ref.kind === "file" && linked && !linked.has(ref.handle)) {
    workspace = undefined
  }
  // A unit ref with no workspace reads the only Workspace of the org.
  if (ref.kind === "unit" && !workspace) {
    workspace = await resolveCallWorkspaceOrOnly(org, undefined)
  }
  let text: string | null
  let frontMatter: FrontMatter | undefined
  let lineOffset = 0
  let served: z.infer<typeof servedSchema>
  // The main-era knowledge that the plane does not serve (CTX-1715).
  let notices: KnowledgeNotice[] = []
  // The links of a unit on the plane come with the page that starts at the
  // body.
  let links: Promise<{ out: UnitLink[]; in: UnitLink[] } | undefined> =
    Promise.resolve(undefined)
  if (ref.kind === "unit") {
    if (!workspace) throw new Error("A unit ref has a Workspace")
    const workspaceServed = requireServed(workspace)
    const { planeHeads } = await selectKnowledgeReader(
      org.id,
      [workspace.id],
      input.branch,
    )
    const planeHead = planeHeads.get(workspace.id)
    notices = legacyKnowledgeNotices([workspace], planeHeads)
    // A read from line 1 is a first page, so its links are read with the
    // file.
    if (planeHead && startLine === 1)
      links = linksOf(org, workspace, planeHead, ref.path)
    const unit = planeHead
      ? await readPlaneUnitFile(org, workspace, planeHead, ref.path)
      : await readUnit(org, workspace, ref.path)
    if (planeHead && unit && startLine > 1 && startLine <= unit.lineOffset + 1)
      links = linksOf(org, workspace, planeHead, ref.path)
    text = unit?.text ?? null
    frontMatter = unit?.frontMatter
    lineOffset = unit?.lineOffset ?? 0
    served = {
      branch: input.branch ?? workspaceServed.branch,
      sha: unit?.sha ?? workspaceServed.sha,
    }
  } else {
    const repository = await requireLinkedRepository(
      org,
      workspace,
      ref.handle,
      input.excludeRepositories ?? [],
    )
    text = await readRepositoryFile(org, repository, ref.path)
    served = { branch: repository.branch, sha: repository.sha }
  }
  if (text === null) {
    throw withNotices(
      new McpToolError(
        "unknown_ref",
        `No file "${input.ref.slice(0, 200)}". Use a ref from a result or from list_files.`,
      ),
      notices,
    )
  }
  // File lines: the first line of the text is line `lineOffset + 1`. Lines
  // of front matter are not in a unit text, so a read starts at its body.
  const lines = splitLines(text)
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
  // The front matter comes once: with the page that starts at the body.
  const wantsFrontMatter = frontMatter && first === lineOffset + 1
  const fitsBudget =
    frontMatter !== undefined &&
    measureResult({ frontMatter }).tokens <= MAX_FRONT_MATTER_TOKENS
  const header = !wantsFrontMatter
    ? {}
    : fitsBudget
      ? { frontMatter }
      : { frontMatterOmitted: true }
  const page = fitPage(lines, {
    offset: first - lineOffset - 1,
    limit: Math.max(0, last - first + 1),
    maxTokens: 6_000,
    result: (fitted) => {
      const end = first + fitted.length - 1
      return {
        ref: formatRef(ref),
        served,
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
  const result: ReadFileOutput = {
    ref: formatRef(ref),
    served,
    ...header,
    content: page.page.join("\n"),
    startLine: first,
    endLine: end,
    totalLines,
    nextStartLine: nextLine !== null && nextLine <= last ? nextLine : null,
    truncated: page.cut,
  }
  return withLinks(result, await links)
}

/**
 * `result` with the links that fit in the budget that its lines leave: the
 * page keeps its lines. The links alternate, a unit that links here first,
 * so a cut keeps the newest of both directions.
 */
function withLinks(
  result: ReadFileOutput,
  links: { out: UnitLink[]; in: UnitLink[] } | undefined,
): ReadFileOutput {
  if (!links) return result
  const items = Array.from(
    { length: Math.max(links.in.length, links.out.length) },
    (_, index) =>
      [
        links.in[index] && { direction: "in" as const, link: links.in[index] },
        links.out[index] && {
          direction: "out" as const,
          link: links.out[index],
        },
      ].filter((item) => item !== undefined),
  ).flat()
  const build = (page: typeof items) => {
    const of = (direction: "in" | "out") =>
      page.flatMap((item) => (item.direction === direction ? [item.link] : []))
    const [linksTo, linkedFrom] = [of("out"), of("in")]
    return {
      ...result,
      ...(linksTo.length ? { linksTo } : {}),
      ...(linkedFrom.length ? { linkedFrom } : {}),
    }
  }
  const { page } = fitPage(items, {
    limit: items.length,
    maxTokens: 6_000,
    result: build,
    shrink: () => null,
  })
  return build(page)
}

export const readFileTool = defineMcpReadTool({
  name: "read_file",
  title: "Read file",
  description: [
    "Read a knowledge unit or a linked repository file by ref, with a line range.",
    "A unit ref is its path (knowledge/services/api.md) and needs workspace when the org has more than one Workspace. A repository file ref is <handle>:<path> (example/api:src/index.ts); workspace is optional for it.",
    "Use refs from search_knowledge, search_code, find_symbol, get_related, or list_files.",
    "Line numbers are file lines. A unit gives its front matter (kind, title, state, claims) in frontMatter, not in content: a pull request is open, merged, or closed (closed without a merge). The first page of a unit also gives linksTo and linkedFrom: the units that it links to and the units that link to it, such as a later issue or pull request that names it. A long file comes in pages: send nextStartLine as startLine for the next page.",
    "Do not read the repository you have open locally: pass it in excludeRepositories.",
  ].join(" "),
  org: "required",
  inputShape: readFileInputShape,
  outputSchema: readFileOutputSchema,
  // One file for each call; `ctxpipe.mcp.result.bytes` gives its size.
  describeResult: () => ({ count: 1 }),
  run: (input, { org }) => readFileByRef(org, input),
})
