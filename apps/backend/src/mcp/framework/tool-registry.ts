import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type {
  CallToolResult,
  ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js"
import { trace } from "@opentelemetry/api"
import { z } from "zod"

import { currentMcpActor } from "../../auth/context.js"
import { withOrgIdContext } from "../../auth/withAuth.js"
import { applyAttribution } from "../../observability/attribution.js"
import { getLogger } from "../../observability/logger.js"
import { runMcpToolCall, setMcpOrgSlugHash } from "../correlation.js"
import { withInFlightLimit } from "./in-flight.js"
import { McpToolError, orgRequired } from "./tool-errors.js"
import { type CallOrg, listToolOrgs, requireToolOrg } from "./tool-org.js"
import { toolFailure, toolSuccess } from "./tool-result.js"

/** Every read tool has these annotations (ADR-051 §2). */
export const READ_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const satisfies ToolAnnotations

export const orgArgument = z
  .string()
  .min(1)
  .max(64)
  .describe(
    "Org slug from the server instructions or list_workspaces. One org for each call.",
  )

type OrgMode = "required" | "optional"

type ToolInput<Shape extends z.ZodRawShape, Mode extends OrgMode> = z.infer<
  z.ZodObject<Shape>
> &
  (Mode extends "required" ? { org: string } : { org?: string })

type ToolContext<Mode extends OrgMode> = {
  /** The resolved org; null only when `org` is optional and omitted. */
  org: Mode extends "required" ? CallOrg : CallOrg | null
}

type McpReadToolDefinition<
  Shape extends z.ZodRawShape,
  Output extends z.ZodObject,
  Mode extends OrgMode,
> = {
  name: string
  title: string
  /** Under 1,000 characters, rule first. */
  description: string
  /** `required` on every tool except `list_workspaces`. */
  org: Mode
  /** Arguments other than `org`; the registry adds `org` first. */
  inputShape: Shape
  outputSchema: Output
  /**
   * Other names that a call can give an argument, as `{ alias: argument }`.
   * A client that calls before it loads the schema guesses names (CTX-1732).
   */
  aliases?: Readonly<Record<string, keyof Shape & string>>
  /** `_meta["anthropic/alwaysLoad"]`: the client loads the schema at once. */
  alwaysLoad?: boolean
  run(
    input: ToolInput<Shape, Mode>,
    context: ToolContext<Mode>,
  ): Promise<z.infer<Output>>
  /**
   * The retrieval result of an output, for the tool span: the count of hits,
   * files, symbols, or entries, and the best score when the hits have one.
   */
  describeResult?(output: z.infer<Output>): {
    count: number
    topScore?: number
  }
}

/** The count and the best score of scored hits, for `describeResult`. */
export function scoredResult(items: readonly { score: number }[]): {
  count: number
  topScore?: number
} {
  return {
    count: items.length,
    ...(items.length
      ? { topScore: Math.max(...items.map((item) => item.score)) }
      : {}),
  }
}

export type McpReadTool = {
  name: string
  register(server: McpServer): void
}

function principalKey(): string {
  const actor = currentMcpActor()
  return actor.type === "user"
    ? `user:${actor.userId}`
    : `org-service:${actor.orgId}`
}

/**
 * The steps that every read call shares: the in-flight limit of the
 * principal, then the org that `slug` names (null when there is no `slug`),
 * with its attribution. `fn` runs in the RLS context of the resolved org.
 * A read tool and a resource read both use it, so both enforce the same org
 * isolation.
 */
export function withCallOrg<T>(
  slug: string,
  fn: (org: CallOrg) => Promise<T>,
): Promise<T>
export function withCallOrg<T>(
  slug: undefined,
  fn: (org: null) => Promise<T>,
): Promise<T>
export function withCallOrg<T>(
  slug: string | undefined,
  fn: (org: CallOrg | null) => Promise<T>,
): Promise<T>
export function withCallOrg<T>(
  slug: string | undefined,
  fn: (org: never) => Promise<T>,
): Promise<T> {
  const run = fn as (org: CallOrg | null) => Promise<T>
  return withInFlightLimit(principalKey(), async () => {
    const org = slug === undefined ? null : await requireToolOrg(slug)
    // The org of this call, not the URL default (ADR-051 §9).
    if (org) {
      applyAttribution({
        "ctxpipe.org.id": org.id,
        "ctxpipe.org.slug": org.slug,
      })
      setMcpOrgSlugHash(org.slug)
    }
    return org ? withOrgIdContext(org, () => run(org)) : run(org)
  })
}

/**
 * The input schema that the SDK lists and checks. It lists the arguments and
 * the `required` keys of `canonical`, but each argument can be absent and
 * other keys pass. Thus a call that a client sends before it loads the
 * schema (CTX-1732) reaches `canonicalInput`, which fills the org and the
 * aliases and else states the corrected call. A value of the wrong type
 * still gets the validation error of the SDK.
 */
function forgivingInputSchema(canonical: z.ZodObject) {
  const entries = Object.entries(canonical.shape)
  const required = entries
    .filter(([, arg]) => !arg.safeParse(undefined).success)
    .map(([key]) => key)
  return z
    .object(
      Object.fromEntries(entries.map(([key, arg]) => [key, arg.optional()])),
    )
    .loose()
    .meta(required.length ? { required } : {})
}

/**
 * The call as `tool {json}`, with the arguments of `input` that `canonical`
 * accepts, in schema order. A schema default is left out. Each key of
 * `wrong` gets a `<key>` placeholder.
 */
function correctedCall(
  name: string,
  canonical: z.ZodObject,
  input: Record<string, unknown>,
  wrong: ReadonlySet<string>,
): string {
  const args: Record<string, unknown> = {}
  for (const [key, arg] of Object.entries(canonical.shape)) {
    if (wrong.has(key)) {
      args[key] = `<${key}>`
      continue
    }
    if (input[key] === undefined) continue
    const fallback = arg.safeParse(undefined)
    if (
      fallback.success &&
      JSON.stringify(fallback.data) === JSON.stringify(input[key])
    )
      continue
    args[key] = input[key]
  }
  return `${name} ${JSON.stringify(args)}`
}

/**
 * The input of `run`: the arguments with each alias renamed, `org` filled
 * when the connection reaches exactly one org, and parsed by `canonical`. A
 * call that still does not parse gets `invalid_argument` (or `org_required`)
 * with the corrected call, so that one retry succeeds.
 */
async function canonicalInput(
  definition: Pick<
    McpReadToolDefinition<z.ZodRawShape, z.ZodObject, OrgMode>,
    "name" | "org" | "aliases"
  >,
  canonical: z.ZodObject,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const input: Record<string, unknown> = { ...args }
  // An alias replaces the argument: the SDK has already set its default.
  for (const [alias, argument] of Object.entries(definition.aliases ?? {})) {
    if (input[alias] === undefined) continue
    input[argument] = input[alias]
    delete input[alias]
  }
  if (input.org === undefined && definition.org === "required") {
    const slugs = (await listToolOrgs()).map((org) => org.slug)
    const [only, ...more] = slugs
    if (only === undefined) throw orgRequired()
    if (more.length) {
      const call = correctedCall(
        definition.name,
        canonical,
        { ...input, org: only },
        new Set(),
      )
      throw orgRequired(
        `This call needs an org. This connection reaches ${slugs.join(", ")}. Send the call with the org of the question, for example: ${call}`,
      )
    }
    input.org = only
  }
  const parsed = canonical.safeParse(input)
  if (parsed.success) return parsed.data
  const wrong = new Set(
    parsed.error.issues.map((issue) => String(issue.path[0])),
  )
  const problems = parsed.error.issues.map((issue) => {
    const key = issue.path.join(".")
    return input[String(issue.path[0])] === undefined
      ? `${key} is missing.`
      : `${key}: ${issue.message}.`
  })
  throw new McpToolError(
    "invalid_argument",
    `${problems.join(" ")} Send: ${correctedCall(definition.name, canonical, input, wrong)}`,
  )
}

/**
 * One read tool. The registry adds correlation (`runMcpToolCall`: span,
 * attributes, `_meta["ai.ctxpipe/callId"]`), checks the in-flight limit, resolves `org`,
 * runs the tool in the RLS context of that org, and maps errors to
 * `{ code, message, retryable }` results.
 */
export function defineMcpReadTool<
  Shape extends z.ZodRawShape,
  Output extends z.ZodObject,
  Mode extends OrgMode,
>(definition: McpReadToolDefinition<Shape, Output, Mode>): McpReadTool {
  const canonical = z.object({
    org: definition.org === "required" ? orgArgument : orgArgument.optional(),
    ...definition.inputShape,
  })
  const inputSchema = forgivingInputSchema(canonical)
  const call = async (
    args: Record<string, unknown>,
  ): Promise<CallToolResult> => {
    const span = trace.getActiveSpan()
    try {
      const input = await canonicalInput(definition, canonical, args)
      // Retrieval facts for the tool span (CTX-1137): the names of the
      // arguments and the length of the query, never their values. A schema
      // default counts as set.
      span?.setAttributes({
        "ctxpipe.mcp.args": Object.keys(input)
          .filter((key) => key !== "org" && input[key] !== undefined)
          .sort()
          .join(","),
        ...(typeof input.query === "string"
          ? { "ctxpipe.mcp.query.length": input.query.length }
          : {}),
      })
      const slug = typeof input.org === "string" ? input.org : undefined
      const output = await withCallOrg(slug, async (org) => {
        const context = { org } as ToolContext<Mode>
        return definition.run(input as ToolInput<Shape, Mode>, context)
      })
      const result = definition.describeResult?.(output)
      if (result)
        span?.setAttributes({
          "ctxpipe.mcp.result.count": result.count,
          ...(result.topScore === undefined
            ? {}
            : { "ctxpipe.mcp.result.top_score": result.topScore }),
        })
      return toolSuccess(output as Record<string, unknown>)
    } catch (error) {
      if (error instanceof McpToolError) return toolFailure(error)
      getLogger().error(
        error instanceof Error ? error : new Error(String(error)),
        { step: "mcp.tool", mcp: { tool: definition.name } },
      )
      return toolFailure(
        new McpToolError(
          "internal",
          "ctxpipe could not complete the call. Try again.",
        ),
      )
    }
  }
  return {
    name: definition.name,
    register(server) {
      server.registerTool(
        definition.name,
        {
          title: definition.title,
          description: definition.description,
          inputSchema,
          outputSchema: definition.outputSchema,
          annotations: READ_TOOL_ANNOTATIONS,
          ...(definition.alwaysLoad
            ? { _meta: { "anthropic/alwaysLoad": true } }
            : {}),
        },
        (args: Record<string, unknown>, extra) =>
          runMcpToolCall({ toolName: definition.name, extra }, () =>
            call(args),
          ),
      )
    },
  }
}

/** Register the tools in list order, so `tools/list` order is stable. */
export function registerMcpReadTools(
  server: McpServer,
  tools: readonly McpReadTool[],
): void {
  const names = new Set<string>()
  for (const tool of tools) {
    if (names.has(tool.name)) {
      throw new Error(`MCP tool ${tool.name} is registered twice`)
    }
    names.add(tool.name)
    tool.register(server)
  }
}
