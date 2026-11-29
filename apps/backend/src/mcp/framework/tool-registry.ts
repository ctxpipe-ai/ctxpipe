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
 * The input schema that the SDK lists and checks. It lists the JSON Schema
 * of `canonical` (its arguments, defaults and `required` keys), but the SDK
 * check accepts each object. Thus each call reaches `canonicalInput`, also a
 * call that a client sends before it loads the schema (CTX-1732), and an
 * error can state the corrected call.
 */
function forgivingInputSchema(canonical: z.ZodObject) {
  const listed = z.toJSONSchema(canonical, { io: "input" })
  // The metadata replaces these keys of the generated JSON Schema.
  return z.object({}).loose().meta({
    properties: listed.properties,
    required: listed.required,
    additionalProperties: listed.additionalProperties,
  })
}

/**
 * The call as `tool {json}`, with the arguments of `input` in schema order.
 * A schema default is left out. Each key of `wrong` gets a `<key>`
 * placeholder.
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
 * with the problems and the corrected call, so that one retry succeeds.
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
  // An alias names the argument only when the call does not name it too.
  for (const [alias, argument] of Object.entries(definition.aliases ?? {})) {
    if (input[alias] === undefined) continue
    input[argument] ??= input[alias]
    delete input[alias]
  }
  let orgs: string[] = []
  if (input.org === undefined && definition.org === "required") {
    orgs = (await listToolOrgs()).map((org) => org.slug)
    if (!orgs.length) throw orgRequired()
    if (orgs.length === 1) {
      input.org = orgs[0]
      orgs = []
    }
  }
  // With several orgs, any org shows the other problems of the call.
  const parsed = canonical.safeParse(
    orgs.length ? { ...input, org: orgs[0] } : input,
  )
  if (parsed.success && !orgs.length) return parsed.data
  const issues = parsed.success ? [] : parsed.error.issues
  const wrong = new Set(issues.map((issue) => String(issue.path[0])))
  const problems = issues.map((issue) => {
    const key = issue.path.join(".")
    return input[String(issue.path[0])] === undefined
      ? `${key} is missing.`
      : `${key}: ${issue.message}.`
  })
  if (orgs.length) {
    wrong.add("org")
    problems.unshift(
      `org is missing: this connection reaches ${orgs.join(", ")}. Name the org of the question.`,
    )
  }
  const message = `${problems.join(" ")} Send: ${correctedCall(definition.name, canonical, input, wrong)}`
  throw orgs.length
    ? orgRequired(message)
    : new McpToolError("invalid_argument", message)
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
    // Retrieval facts for the tool span (CTX-1137): the names of the
    // arguments and the length of the query, never their values. After the
    // parse a schema default counts as set; a call that does not parse gives
    // the argument and alias names that it sent. Other keys are free text
    // of the client, so the span does not get them.
    const describeArgs = (named: Record<string, unknown>) =>
      span?.setAttributes({
        "ctxpipe.mcp.args": Object.keys(named)
          .filter(
            (key) =>
              key !== "org" &&
              named[key] !== undefined &&
              (key in canonical.shape || key in (definition.aliases ?? {})),
          )
          .sort()
          .join(","),
        ...(typeof named.query === "string"
          ? { "ctxpipe.mcp.query.length": named.query.length }
          : {}),
      })
    try {
      const input = await canonicalInput(definition, canonical, args).catch(
        (error: unknown) => {
          describeArgs(args)
          throw error
        },
      )
      describeArgs(input)
      const slug = typeof input.org === "string" ? input.org : undefined
      const output = await withCallOrg(slug, async (org) => {
        const context = { org } as ToolContext<Mode>
        return definition.run(input as ToolInput<Shape, Mode>, context)
      }).catch((error: unknown) => {
        // A check of the tool itself (two arguments that do not agree) also
        // gives the corrected call, so that one retry succeeds. Only an error
        // that names the arguments to change gets it: else the call would
        // be the same call.
        if (
          !(error instanceof McpToolError) ||
          error.code !== "invalid_argument" ||
          error.arguments.length === 0 ||
          error.message.includes(" Send: ")
        )
          throw error
        throw new McpToolError(
          "invalid_argument",
          `${error.message} Send: ${correctedCall(definition.name, canonical, input, new Set(error.arguments))}`,
          { cause: error },
        )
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
