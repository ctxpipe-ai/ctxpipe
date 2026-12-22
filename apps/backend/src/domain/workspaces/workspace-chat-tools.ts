import type { ToolExecutionContext } from "@tanstack/ai"
import { z } from "zod"

import { withOrgDbContext } from "../../db/client.js"
import {
  firstServedKnowledgeBranch,
  type GraphExpandParams,
  type GraphExpansion,
  isKnowledgeNotReady,
} from "../../knowledge-reader/knowledge-reader.js"
import { planeKnowledgeReader } from "../../knowledge-reader/plane-reader.js"
import { toToon } from "../../lib/agentToolRuntime.js"
import { runBridgeToolCall } from "../../mcp/correlation.js"
import { getConversationSession } from "../../models/conversations.js"
import {
  getWorkspaceProjectionSnapshot,
  type WorkspaceProjectionSnapshot,
} from "../../models/workspaces.js"
import { codeSearch } from "../../retrieval/services/codeSearch.js"
import { listRepositoriesTool } from "../../tools/listRepositories.js"
import { conversationSessionBranch } from "./chat-lifecycle.js"
import { decayWorkspaceSignal } from "./claim-confidence.js"
import {
  CODE_TOOLS,
  type ExplorerTool,
  explorerToolDefinition,
  parseCodeToolArgs,
  repositoryIdFromToolArgs,
  runCodeTool,
  stringArg,
} from "./code-tools.js"
import { type PublishedProjection, publishedProjection } from "./revision.js"

export type WorkspaceChatTanstackTool = {
  name: string
  description: string
  inputSchema: {
    type: "object"
    properties?: Record<string, unknown>
  } & Record<string, unknown>
  execute: (
    args: unknown,
    context?: Pick<ToolExecutionContext, "context" | "abortSignal">,
  ) => Promise<unknown>
}

export function workspaceChatToolAllowed(input: {
  toolName: string
  args: unknown
  allowedRepositoryIds: ReadonlySet<string>
}): boolean {
  if (
    input.toolName === "hybrid_search" ||
    input.toolName === "list_repositories" ||
    input.toolName === "graph_lookup" ||
    input.toolName === "graph_neighbors"
  ) {
    return true
  }
  const repositoryId = repositoryIdFromToolArgs(input.args)
  if (!repositoryId) return false
  return input.allowedRepositoryIds.has(repositoryId)
}

/**
 * The knowledge reader of one tool call of a conversation (ADR-071): its
 * session branch when that has a knowledge projection, else its base
 * branch, else the default branch. Each call picks it again, as an MCP tool
 * call does, so a push of the session branch reaches the next call.
 */
async function selectChatKnowledgeReader(input: {
  orgId: string
  workspaceId: string
  conversationId?: string
}) {
  const conversation = input.conversationId
    ? await getConversationSession(input.orgId, input.conversationId)
    : null
  const branches =
    input.conversationId && conversation
      ? [
          conversationSessionBranch(
            input.conversationId,
            conversation.lastBranch,
          ),
          ...(conversation.baseBranch ? [conversation.baseBranch] : []),
        ]
      : []
  const { head, branch } = await firstServedKnowledgeBranch(
    input.orgId,
    input.workspaceId,
    branches,
  )
  return {
    reader: planeKnowledgeReader({
      heads: new Map([[input.workspaceId, head]]),
    }),
    sha: head.sha,
    branch,
  }
}

export async function workspaceChatTools(input: {
  orgId: string
  workspaceId: string
  conversationId?: string
  snapshot: WorkspaceProjectionSnapshot
}): Promise<WorkspaceChatTanstackTool[]> {
  const projection = publishedProjection(input.snapshot.projection)
  if (!projection) return []
  // A read that serves the default branch names it.
  const defaultBranch =
    projection.kind === "active"
      ? projection.revision.defaultBranch
      : "the default branch"
  const boundRepositories = input.snapshot.repositories
  const allowed = new Set(boundRepositories.map((repo) => repo.id))
  const expand = async (params: GraphExpandParams) => {
    const { reader, sha, branch } = await selectChatKnowledgeReader(input)
    return {
      graph: await reader.expand({
        orgId: input.orgId,
        workspaceId: input.workspaceId,
        params,
      }),
      sha,
      branch: branch ?? defaultBranch,
    }
  }
  const explorer = [
    listRepositoriesTool as unknown as ExplorerTool,
    ...CODE_TOOLS,
  ]
  const tools: WorkspaceChatTanstackTool[] = explorer.map((tool) =>
    wrapExplorerTool({
      tool,
      orgId: input.orgId,
      allowedRepositoryIds: allowed,
      boundRepositories,
      workspaceId: input.workspaceId,
      projection,
    }),
  )
  tools.unshift(
    hybridSearchTool({
      ...input,
      defaultBranch,
    }),
  )
  tools.push(graphLookupTool({ expand }), graphNeighborsTool({ expand }))
  return tools
}

/**
 * Each call runs in a span with the facts of an MCP tool span. A list of
 * tools gets this once, at the list that the chat engine receives, so a
 * failure before the tool runs is inside the span too.
 */
export function withToolCallSpan(
  tool: WorkspaceChatTanstackTool,
): WorkspaceChatTanstackTool {
  return {
    ...tool,
    execute: (args, execution) =>
      runBridgeToolCall(tool.name, () => tool.execute(args, execution)),
  }
}

function hybridSearchTool(input: {
  orgId: string
  workspaceId: string
  conversationId?: string
  defaultBranch: string
}): WorkspaceChatTanstackTool {
  return {
    ...HYBRID_SEARCH_DEFINITION,
    execute: async (args) => {
      const query =
        args &&
        typeof args === "object" &&
        typeof (args as { query?: unknown }).query === "string"
          ? (args as { query: string }).query
          : ""
      if (!query.trim()) return "No search query."
      const searched = await whenKnowledgeReady(async () => {
        const selection = await selectChatKnowledgeReader(input)
        const { hits } = await selection.reader.search({
          orgId: input.orgId,
          workspaceIds: [input.workspaceId],
          query,
          limit: 8,
        })
        return { ...selection, hits }
      })
      if (!("hits" in searched)) return searched.message
      const { sha, branch, hits } = searched
      if (hits.length === 0)
        return "No matching knowledge in the active projection."
      return [
        `Workspace projection context (${branch ?? input.defaultBranch} at ${sha}):`,
        ...hits.map((hit) => {
          const claims = hit.claims
            .map((claim) => `- ${claim.predicate ?? "related"} ${claim.to}`)
            .join("\n")
          const [best] = hit.passages
          // `Node` is the id that graph_lookup and graph_neighbors take.
          return `## ${hit.path} (lines ${best.startLine}-${best.endLine})\nNode: ${hit.unitId}\n${best.text.trim().slice(0, 1200)}${claims ? `\nClaims:\n${claims}` : ""}`
        }),
      ].join("\n\n")
    },
  }
}

function wrapExplorerTool(input: {
  tool: ExplorerTool
  orgId: string
  allowedRepositoryIds: ReadonlySet<string>
  boundRepositories: WorkspaceProjectionSnapshot["repositories"]
  workspaceId: string
  projection: PublishedProjection
}): WorkspaceChatTanstackTool {
  return {
    ...explorerToolDefinition(input.tool),
    execute: async (args) => {
      if (input.tool.name === "list_repositories") {
        return toToon({
          repositories: [...input.allowedRepositoryIds].map((id) => ({ id })),
        })
      }
      const parsed = parseCodeToolArgs(input.tool.name, args)
      if ("error" in parsed) return parsed.error
      if (
        !workspaceChatToolAllowed({
          toolName: input.tool.name,
          args,
          allowedRepositoryIds: input.allowedRepositoryIds,
        })
      ) {
        return toToon({
          error: "repository_not_in_workspace",
          repositoryId: repositoryIdFromToolArgs(args),
        })
      }
      const repositoryId = repositoryIdFromToolArgs(args)
      const repository = input.boundRepositories.find(
        (repo) => repo.id === repositoryId,
      )
      if (!repository)
        return toToon({ error: "repository_not_in_workspace", repositoryId })
      return runCodeTool({
        toolName: input.tool.name,
        args: parsed.args,
        orgId: input.orgId,
        checkout: {
          repositoryId: repository.id,
          workspace: { workspaceId: input.workspaceId },
        },
        search: async (query) => {
          const matches = await codeSearch(input.orgId, {
            workspaceId: input.workspaceId,
            repositoryIds: [repository.id],
            query,
            workspaceSnapshot: {
              projection: input.projection,
              repositories: input.boundRepositories,
            },
          })
          return matches[0]?.response ?? { Files: [] }
        },
      })
    },
  }
}

type ChatGraphTool = {
  /** The walk, and the branch and the SHA that the stack of the walk serves. */
  expand: (
    params: GraphExpandParams,
  ) => Promise<{ graph: GraphExpansion; sha: string; branch: string }>
}

function graphLookupTool(input: ChatGraphTool): WorkspaceChatTanstackTool {
  return {
    ...GRAPH_LOOKUP_DEFINITION,
    execute: async (args) => {
      const nodeId = stringArg(args, "nodeId")
      if (!nodeId) return toToon({ error: "nodeId_required" })
      const walked = await whenKnowledgeReady(() =>
        input.expand({ seeds: [nodeId], maxDepth: 0 }),
      )
      if (!("graph" in walked)) return toToon(walked)
      const node = walked.graph.nodes[0]
      return toToon({
        projectionBranch: walked.branch,
        projectionSha: walked.sha,
        node: node
          ? {
              id: node.id,
              kind: node.kind,
              name: node.name,
              summary: node.summary,
            }
          : null,
      })
    },
  }
}

function graphNeighborsTool(input: ChatGraphTool): WorkspaceChatTanstackTool {
  return {
    ...GRAPH_NEIGHBORS_DEFINITION,
    execute: async (args) => {
      const nodeId = stringArg(args, "nodeId")
      if (!nodeId) return toToon({ error: "nodeId_required" })
      const limitRaw =
        args && typeof args === "object"
          ? (args as { limit?: unknown }).limit
          : undefined
      const limit =
        typeof limitRaw === "number" && Number.isFinite(limitRaw)
          ? Math.min(50, Math.max(1, Math.floor(limitRaw)))
          : 20
      // The expansion keeps at most `limit` relations of the node, the most
      // confident first.
      const walked = await whenKnowledgeReady(() =>
        input.expand({ seeds: [nodeId], maxDepth: 1, maxFanOut: limit }),
      )
      if (!("graph" in walked)) return toToon(walked)
      const { graph } = walked
      const neighbors = graph.edges
        .map((edge) => ({
          edge,
          confidence: decayWorkspaceSignal({ ...edge }),
        }))
        .sort((a, b) => b.confidence - a.confidence)
        .map(({ edge, confidence }) => {
          const node = graph.nodes.find(
            (candidate) =>
              candidate.id ===
              (edge.sourceId === nodeId ? edge.targetId : edge.sourceId),
          )
          return {
            node: node && {
              id: node.id,
              kind: node.kind,
              name: node.name,
              summary: node.summary,
            },
            predicate: edge.predicate,
            confidence,
          }
        })
      return toToon({
        projectionBranch: walked.branch,
        projectionSha: walked.sha,
        neighbors,
      })
    },
  }
}

/**
 * Knowledge that the plane does not serve yet (`workspace_not_ready`) gives
 * the model a message, not an error. The message keeps the cause of the
 * error: a build that is still running, or model settings of the install
 * that cannot serve the plane.
 */
async function whenKnowledgeReady<T>(
  read: () => Promise<T>,
): Promise<T | { error: string; message: string }> {
  try {
    return await read()
  } catch (error) {
    if (!isKnowledgeNotReady(error) || !(error instanceof Error)) throw error
    return {
      error: "knowledge_not_ready",
      message: `${error.message} Use the other tools now.`,
    }
  }
}

const HYBRID_SEARCH_DEFINITION: Omit<WorkspaceChatTanstackTool, "execute"> = {
  name: "hybrid_search",
  description:
    "Search the knowledge of this Workspace's active projection (full text and meaning). Each hit is the best section of a file, with its line range. Input: { query }.",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string", minLength: 1 } },
    required: ["query"],
  },
}

const GRAPH_LOOKUP_DEFINITION: Omit<WorkspaceChatTanstackTool, "execute"> = {
  name: "graph_lookup",
  description:
    "Look up a node in this Workspace's published knowledge graph. Input: { nodeId }.",
  inputSchema: {
    type: "object",
    properties: { nodeId: { type: "string", minLength: 1 } },
    required: ["nodeId"],
  },
}

const GRAPH_NEIGHBORS_DEFINITION: Omit<WorkspaceChatTanstackTool, "execute"> = {
  name: "graph_neighbors",
  description:
    "Traverse neighbors in this Workspace's published knowledge graph. Input: { nodeId, limit? }.",
  inputSchema: {
    type: "object",
    properties: {
      nodeId: { type: "string", minLength: 1 },
      limit: { type: "integer", minimum: 1, maximum: 50 },
    },
    required: ["nodeId"],
  },
}

const chatToolScope = z.object({
  orgId: z.string().min(1),
  workspaceId: z.string().min(1),
  /** The graph reads use the branches of the conversation (ADR-071). */
  conversationId: z.string().min(1).optional(),
})

/** Static catalogue. Tenant-bound data is read only on an actual tool invocation. */
export const WORKSPACE_CHAT_TOOLS: WorkspaceChatTanstackTool[] = [
  HYBRID_SEARCH_DEFINITION,
  ...[listRepositoriesTool as unknown as ExplorerTool, ...CODE_TOOLS].map(
    (tool) => explorerToolDefinition(tool),
  ),
  GRAPH_LOOKUP_DEFINITION,
  GRAPH_NEIGHBORS_DEFINITION,
].map((definition) => ({
  ...definition,
  execute: async (args, execution) => {
    execution?.abortSignal?.throwIfAborted()
    const scope = chatToolScope.parse(execution?.context)
    const snapshot = await withOrgDbContext(scope.orgId, () =>
      getWorkspaceProjectionSnapshot(scope.workspaceId),
    )
    if (!publishedProjection(snapshot.projection))
      throw new Error("Workspace projection is unavailable")
    const tools = await workspaceChatTools({
      ...scope,
      snapshot,
    })
    const tool = tools.find((tool) => tool.name === definition.name)
    if (!tool)
      throw new Error(`Workspace tool ${definition.name} is unavailable`)
    execution?.abortSignal?.throwIfAborted()
    return tool.execute(args, execution)
  },
}))
